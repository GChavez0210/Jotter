use std::cmp::Ordering;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use crate::fs_atomic::atomic_write_str;
use crate::index::system_time_to_ms;
use crate::types::{
    NoteDocument, RecentVault, RenameEntryResult, VaultNode, VaultNodeKind, VaultSnapshot,
};

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
    "COM8", "COM9", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

const WINDOWS_INVALID_CHARS: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];

/// Validates a single path segment (file or folder name) against Windows naming rules:
/// - Non-empty
/// - No leading dot (`.obsidian`, `.git`, `.hidden`)
/// - No trailing space or trailing period (checked both on the full segment and on the stem before `.md`)
/// - No invalid filename characters (`< > : " / \ | ? *` or control characters)
/// - Not a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0-9`, `LPT0-9`, with or without extension)
pub fn validate_entry_name(raw_segment: &str) -> Result<(), String> {
    if raw_segment.is_empty() || raw_segment.trim().is_empty() {
        return Err("Name cannot be empty.".to_string());
    }

    if raw_segment.ends_with(' ') || raw_segment.ends_with('.') {
        return Err("Names cannot end with a space or a period.".to_string());
    }

    // If the segment has an extension (e.g. `foo .md` or `foo..md`), also check the stem before `.md`
    if let Some(stem) = raw_segment
        .strip_suffix(".md")
        .or_else(|| raw_segment.strip_suffix(".MD"))
    {
        if stem.is_empty() || stem.trim().is_empty() {
            return Err("Note name cannot be empty.".to_string());
        }
        if stem.ends_with(' ') || stem.ends_with('.') {
            return Err("Names cannot end with a space or a period.".to_string());
        }
    }

    let trimmed = raw_segment.trim();
    if trimmed.starts_with('.') {
        return Err(format!(
            "Names starting with a dot (such as '{trimmed}') are reserved."
        ));
    }

    for ch in raw_segment.chars() {
        if WINDOWS_INVALID_CHARS.contains(&ch) || ch.is_control() {
            return Err(format!(
                "Name contains invalid filename character '{ch}'. Avoid < > : \" / \\ | ? *"
            ));
        }
    }

    // Check reserved device names (both full segment and stem before first '.')
    let stem_before_dot = trimmed.split('.').next().unwrap_or(trimmed).trim();
    let upper = stem_before_dot.to_ascii_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&upper.as_str()) {
        return Err(format!(
            "'{stem_before_dot}' is a reserved filename on a supported platform."
        ));
    }

    Ok(())
}

/// Normalizes a relative vault path to forward slashes (`/`) without leading or trailing slashes.
/// Preserves any trailing spaces/dots on individual path segments so `validate_entry_name` can catch them.
pub fn normalize_rel_path(rel_path: &str) -> String {
    rel_path
        .replace('\\', "/")
        .trim_start_matches('/')
        .trim_end_matches('/')
        .to_string()
}

/// Validates and resolves a relative path inside `vault_root`.
/// Rejects path traversal (`..`), absolute paths, `.obsidian` or dot-prefixed segments,
/// and invalid Windows entry names.
pub fn resolve_safe_vault_path(
    vault_root: &Path,
    rel_path: &str,
) -> Result<(PathBuf, String), String> {
    let normalized = normalize_rel_path(rel_path);
    if normalized.trim().is_empty() {
        return Err("Relative path cannot be empty.".to_string());
    }

    // Validate each slash-separated segment before Path::components (since Path on Windows can strip trailing dots)
    let raw_parts: Vec<&str> = normalized.split('/').collect();
    let mut clean_parts = Vec::with_capacity(raw_parts.len());

    for raw_part in raw_parts {
        if raw_part == "." || raw_part == ".." {
            return Err(format!(
                "Path traversal or non-relative path segment is not allowed: {rel_path}"
            ));
        }
        validate_entry_name(raw_part)?;
        let trimmed_start = raw_part.trim_start();
        clean_parts.push(trimmed_start.to_string());
    }

    let rel = Path::new(&normalized);
    for comp in rel.components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(format!(
                "Path traversal or non-relative path segment is not allowed: {rel_path}"
            ));
        }
    }

    let mut full_path = vault_root.to_path_buf();
    for part in &clean_parts {
        full_path.push(part);
    }

    ensure_vault_containment(vault_root, &full_path)?;
    Ok((full_path, clean_parts.join("/")))
}

/// Reject links below the chosen root, including junctions and broken links.
/// Existing parents are checked before creating a file or directory.
pub fn ensure_vault_containment(root: &Path, path: &Path) -> Result<(), String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "Path is outside the vault.".to_string())?;
    let canonical_root =
        fs::canonicalize(root).map_err(|e| format!("Cannot resolve vault: {e}"))?;
    let mut current = root.to_path_buf();
    for part in relative.components() {
        if !matches!(part, Component::Normal(_)) {
            return Err("Path is outside the vault.".to_string());
        }
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if is_link_metadata(&metadata) {
                    return Err(format!(
                        "Links and junctions inside the vault are not supported: {}",
                        current.display()
                    ));
                }
                let resolved =
                    fs::canonicalize(&current).map_err(|e| format!("Cannot resolve path: {e}"))?;
                if !resolved.starts_with(&canonical_root) {
                    return Err("Path resolves outside the vault.".to_string());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(format!("Cannot inspect vault path: {e}")),
        }
    }
    Ok(())
}

pub fn is_link_metadata(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

/// Ensures a relative note path ends with `.md` (case-insensitive), validating raw segments first
/// so trailing dots/spaces before `.md` are caught.
pub fn ensure_md_extension(rel_path: &str) -> String {
    let norm = normalize_rel_path(rel_path);
    if norm
        .get(norm.len().saturating_sub(3)..)
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(".md"))
    {
        norm
    } else {
        format!("{norm}.md")
    }
}

/// Scans `vault_root` and builds a `VaultSnapshot` containing the recursive folder/note tree.
/// Strictly ignores `.obsidian` and any dot-prefixed files or folders.
pub fn scan_vault_snapshot(vault_root: &Path) -> Result<VaultSnapshot, String> {
    if !vault_root.exists() || !vault_root.is_dir() {
        return Err(format!(
            "Vault directory does not exist: {}",
            vault_root.display()
        ));
    }

    let mut note_count = 0;
    let tree = scan_dir_nodes(vault_root, vault_root, &mut note_count)?;
    let name = vault_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Vault")
        .to_string();

    Ok(VaultSnapshot {
        generation: None,
        root_path: vault_root.to_string_lossy().into_owned(),
        name,
        tree,
        note_count,
    })
}

fn scan_dir_nodes(
    vault_root: &Path,
    dir: &Path,
    note_count: &mut usize,
) -> Result<Vec<VaultNode>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory {}: {e}", dir.display()))?;

    let mut nodes = Vec::new();

    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let file_name = entry.file_name();
        let name_str = file_name.to_string_lossy().into_owned();

        // Ignore .obsidian, .git, and atomic write temporary files (.note.md.*.tmp)
        if name_str.starts_with('.') {
            continue;
        }

        let path = entry.path();
        let metadata = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if is_link_metadata(&metadata) {
            continue;
        }

        let modified_ms = metadata.modified().map(system_time_to_ms).unwrap_or(0);
        let created_ms = metadata
            .created()
            .map(system_time_to_ms)
            .unwrap_or(modified_ms);

        let rel = path
            .strip_prefix(vault_root)
            .map_err(|e| format!("Failed to compute relative path: {e}"))?;
        let rel_path = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");

        if metadata.is_dir() {
            // A folder Jotter cannot read, such as one without permission, stays out of the tree
            // instead of making the whole vault unopenable.
            let children = scan_dir_nodes(vault_root, &path, note_count).unwrap_or_else(|err| {
                eprintln!("Skipping unreadable folder: {err}");
                Vec::new()
            });
            nodes.push(VaultNode {
                name: name_str,
                rel_path,
                kind: VaultNodeKind::Folder,
                modified_ms,
                created_ms,
                children,
            });
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            *note_count += 1;
            nodes.push(VaultNode {
                name: name_str,
                rel_path,
                kind: VaultNodeKind::File,
                modified_ms,
                created_ms,
                children: Vec::new(),
            });
        }
    }

    // Sort folders first, then case-insensitive alphabetical by name
    nodes.sort_by(|a, b| match (a.kind, b.kind) {
        (VaultNodeKind::Folder, VaultNodeKind::File) => Ordering::Less,
        (VaultNodeKind::File, VaultNodeKind::Folder) => Ordering::Greater,
        _ => a
            .name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name)),
    });

    Ok(nodes)
}

/// Reads a `.md` note from `vault_root` without modifying it on disk.
pub fn read_vault_note(vault_root: &Path, rel_path: &str) -> Result<NoteDocument, String> {
    let (abs_path, clean_rel) = resolve_safe_vault_path(vault_root, rel_path)?;
    let metadata = fs::metadata(&abs_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("Note does not exist: {clean_rel}")
        } else {
            format!("Failed to read metadata for {clean_rel}: {e}")
        }
    })?;
    if !metadata.is_file() {
        return Err(format!("Not a note file: {clean_rel}"));
    }

    let content = fs::read_to_string(&abs_path)
        .map_err(|e| format!("Failed to read note {clean_rel}: {e}"))?;
    let metadata = fs::metadata(&abs_path)
        .map_err(|e| format!("Failed to read metadata for {clean_rel}: {e}"))?;

    let modified_ms = metadata.modified().map(system_time_to_ms).unwrap_or(0);
    let created_ms = metadata
        .created()
        .map(system_time_to_ms)
        .unwrap_or(modified_ms);
    let title = abs_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();

    Ok(NoteDocument {
        rel_path: clean_rel,
        title,
        content,
        modified_ms,
        created_ms,
    })
}

/// Creates a new `.md` note atomically inside `vault_root`. Fails if the note already exists.
pub fn create_vault_note(
    vault_root: &Path,
    rel_path: &str,
    initial_content: &str,
) -> Result<(VaultSnapshot, NoteDocument), String> {
    let md_rel = ensure_md_extension(rel_path);
    let (abs_path, clean_rel) = resolve_safe_vault_path(vault_root, &md_rel)?;

    if abs_path.exists() {
        return Err(format!("A note or folder already exists at '{clean_rel}'"));
    }

    atomic_write_str(&abs_path, initial_content)?;
    let doc = read_vault_note(vault_root, &clean_rel)?;
    let snapshot = scan_vault_snapshot(vault_root)?;
    Ok((snapshot, doc))
}

/// Imports a Markdown file at the vault root without replacing an existing entry.
pub fn import_markdown_note(
    vault_root: &Path,
    file_name: &str,
    content: &str,
) -> Result<(VaultSnapshot, NoteDocument), String> {
    validate_entry_name(file_name)?;
    if file_name.contains(['/', '\\']) || !file_name.to_ascii_lowercase().ends_with(".md") {
        return Err("Choose a Markdown (.md) file.".into());
    }
    let stem = &file_name[..file_name.len() - 3];
    for suffix in 0..10_000 {
        let name = if suffix == 0 { file_name.to_string() } else { format!("{stem} ({suffix}).md") };
        let (path, clean) = resolve_safe_vault_path(vault_root, &name)?;
        if path.exists() {
            continue;
        }
        // create_new also protects against another application creating the same name.
        use std::io::Write;
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                if let Err(error) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err(format!("Cannot import '{name}': {error}"));
                }
                let doc = read_vault_note(vault_root, &clean)?;
                return Ok((scan_vault_snapshot(vault_root)?, doc));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Cannot import '{name}': {error}")),
        }
    }
    Err("Too many files with the same name.".into())
}

/// Saves user edits to an existing or new `.md` note atomically.
/// Returns `(NoteDocument, bool)` where the boolean indicates whether disk bytes actually changed.
/// If the file on disk already has identical bytes, the file is NOT touched.
pub fn save_vault_note(
    vault_root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<(NoteDocument, bool), String> {
    let md_rel = ensure_md_extension(rel_path);
    let (abs_path, clean_rel) = resolve_safe_vault_path(vault_root, &md_rel)?;

    if abs_path.exists() {
        if let Ok(existing) = fs::read_to_string(&abs_path) {
            if existing == content {
                let doc = read_vault_note(vault_root, &clean_rel)?;
                return Ok((doc, false));
            }
        }
    }

    atomic_write_str(&abs_path, content)?;
    let doc = read_vault_note(vault_root, &clean_rel)?;
    Ok((doc, true))
}

/// Saves the desktop editor's text, preserving a conflicting disk copy in history first.
pub fn save_local_vault_note(
    vault_root: &Path, rel_path: &str, content: &str, baseline: Option<&str>, history: Option<&Path>,
) -> Result<(NoteDocument, bool), String> {
    let (path, clean) = resolve_safe_vault_path(vault_root, &ensure_md_extension(rel_path))?;
    let previous = match fs::read_to_string(&path) {
        Ok(text) => Some(text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("Cannot read the previous note before saving: {error}")),
    };
    if previous.as_deref() != Some(content) {
        if let Some(dir) = history {
            let now = system_time_to_ms(SystemTime::now());
            if let Some(baseline) = baseline {
                let _ = crate::versions::snapshot(dir, &clean, baseline, now, crate::versions::SNAPSHOT_INTERVAL_MS);
            }
            if let Some(previous) = previous.as_deref() {
                if Some(previous) != baseline {
                    let _ = crate::versions::snapshot(dir, &clean, previous, now, 0);
                }
            }
        }
    }
    save_vault_note(vault_root, &clean, content)
}

/// Saves an editor revision only if the bytes on disk match the editor's baseline.
/// A missing baseline means the editor explicitly expects the note to be absent.
pub fn save_vault_note_if_current(
    vault_root: &Path,
    rel_path: &str,
    expected: Option<&str>,
    content: &str,
) -> Result<Option<(NoteDocument, bool)>, String> {
    let (path, clean) = resolve_safe_vault_path(vault_root, &ensure_md_extension(rel_path))?;
    let read_current = || match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Failed to read note {clean}: {err}")),
    };
    let current = read_current()?;
    if current.as_deref() == Some(content) {
        return read_vault_note(vault_root, &clean).map(|doc| Some((doc, false)));
    }
    if current.as_deref() != expected {
        return Ok(None);
    }
    let changed = crate::fs_atomic::atomic_write_if(&path, content.as_bytes(), || {
        ensure_vault_containment(vault_root, &path)?;
        Ok(read_current()?.as_deref() == expected)
    })?;
    if !changed {
        return Ok(None);
    }
    read_vault_note(vault_root, &clean).map(|doc| Some((doc, true)))
}

#[cfg(test)]
#[test]
fn conditional_save_preserves_external_edits_and_deletions() {
    let vault = tempfile::tempdir().unwrap();
    let path = vault.path().join("Note.md");
    fs::write(&path, "disk edit").unwrap();
    let save = |expected| save_vault_note_if_current(vault.path(), "Note.md", expected, "local edit");
    assert!(save(Some("old text")).unwrap().is_none());
    assert_eq!(fs::read_to_string(&path).unwrap(), "disk edit");
    assert!(save(Some("disk edit")).unwrap().unwrap().1);
    fs::remove_file(&path).unwrap();
    assert!(save(Some("local edit")).unwrap().is_none());
    assert!(!path.exists());
    assert!(save(None).unwrap().unwrap().1);
}

/// Creates a new folder inside `vault_root`.
pub fn create_vault_folder(vault_root: &Path, rel_path: &str) -> Result<VaultSnapshot, String> {
    let (abs_path, clean_rel) = resolve_safe_vault_path(vault_root, rel_path)?;
    if abs_path.exists() {
        return Err(format!("'{clean_rel}' already exists"));
    }
    fs::create_dir_all(&abs_path)
        .map_err(|e| format!("Failed to create folder '{clean_rel}': {e}"))?;
    scan_vault_snapshot(vault_root)
}

/// Renames a note or folder inside `vault_root`.
pub fn rename_vault_entry(
    vault_root: &Path,
    old_rel_path: &str,
    new_rel_path: &str,
) -> Result<RenameEntryResult, String> {
    let (old_abs, clean_old) = resolve_safe_vault_path(vault_root, old_rel_path)?;
    if !old_abs.exists() {
        return Err(format!("Entry to rename does not exist: '{clean_old}'"));
    }

    let adjusted_new = if old_abs.is_file() {
        ensure_md_extension(new_rel_path)
    } else {
        normalize_rel_path(new_rel_path)
    };
    let (new_abs, clean_new) = resolve_safe_vault_path(vault_root, &adjusted_new)?;

    if clean_old == clean_new {
        let snapshot = scan_vault_snapshot(vault_root)?;
        return Ok(RenameEntryResult {
            snapshot,
            old_rel_path: clean_old,
            new_rel_path: clean_new,
        });
    }

    // Prevent overwriting a different file (allow case-only renames of the same file on Windows)
    if new_abs.exists() && fs::canonicalize(&old_abs).ok() != fs::canonicalize(&new_abs).ok() {
        return Err(format!("Target path '{clean_new}' already exists"));
    }

    if let Some(parent) = new_abs.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent directory: {e}"))?;
        }
    }

    fs::rename(&old_abs, &new_abs)
        .map_err(|e| format!("Failed to rename '{clean_old}' to '{clean_new}': {e}"))?;

    let snapshot = scan_vault_snapshot(vault_root)?;
    Ok(RenameEntryResult {
        snapshot,
        old_rel_path: clean_old,
        new_rel_path: clean_new,
    })
}

/// Renames a vault entry and moves what follows it: the version history and the AI note
/// selection. Returns the rename result and the AI selection after the move.
///
/// The files have moved once the rename succeeds, so a failure in what follows is logged and
/// does not fail the rename. The desktop and the CLI both rely on that, which is why they
/// share this operation.
pub fn rename_with_history(
    vault_root: &Path,
    versions_dir: &Path,
    app_data_dir: &Path,
    history_root: &Path,
    old_rel_path: &str,
    new_rel_path: &str,
) -> Result<(RenameEntryResult, crate::ai_access::AccessRules), String> {
    let renamed = rename_vault_entry(vault_root, old_rel_path, new_rel_path)?;
    if let Err(error) =
        crate::versions::rename(versions_dir, &renamed.old_rel_path, &renamed.new_rel_path)
    {
        eprintln!("Cannot move version history after rename: {error}");
    }
    let rules = crate::ai_access::AccessRules::update(app_data_dir, history_root, |rules| {
        rules.rename(&renamed.old_rel_path, &renamed.new_rel_path)
    })
    .unwrap_or_else(|error| {
        eprintln!("Cannot move the AI note selection: {error}");
        crate::ai_access::AccessRules::default()
    });
    Ok((renamed, rules))
}

/// Checks a note immediately before trashing it. The caller holds the vault write lock
/// through both this check and the deletion, so another Jotter writer cannot replace it.
pub fn require_unchanged_note(vault_root: &Path, rel_path: &str, expected: &str) -> Result<(), String> {
    let (path, clean) = resolve_safe_vault_path(vault_root, rel_path)?;
    let current = fs::read_to_string(path)
        .map_err(|error| format!("Cannot verify '{clean}' before deleting: {error}"))?;
    if current.replace("\r\n", "\n") != expected.replace("\r\n", "\n") {
        return Err(format!("Cannot delete '{clean}': the note changed since it was created."));
    }
    Ok(())
}

/// Sends a note or folder inside `vault_root` to the system trash via the `trash` crate.
pub fn delete_vault_entry(vault_root: &Path, rel_path: &str) -> Result<VaultSnapshot, String> {
    let (abs_path, clean_rel) = resolve_safe_vault_path(vault_root, rel_path)?;
    if !abs_path.exists() {
        return Err(format!("Entry to delete does not exist: '{clean_rel}'"));
    }

    crate::os_trash::move_to_trash(&abs_path).map_err(|e| match e {
        crate::os_trash::TrashError::NotRecyclable => format!(
            "Cannot move '{clean_rel}' to the Recycle Bin: Windows would delete it permanently. Jotter left it in place."
        ),
        crate::os_trash::TrashError::Failed(e) => {
            format!("Failed to move '{clean_rel}' to Recycle Bin: {e}")
        }
    })?;

    scan_vault_snapshot(vault_root)
}

/// Loads the persisted list of recent vaults from `storage_file`, pruning non-existent directories.
pub fn load_recent_vaults(storage_file: &Path) -> Vec<RecentVault> {
    let Ok(raw) = fs::read_to_string(storage_file) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Vec<RecentVault>>(&raw) else {
        return Vec::new();
    };
    parsed
        .into_iter()
        .filter(|v| Path::new(&v.path).is_dir())
        .collect()
}

/// Records `vault_root` at the top of the recent vaults list (up to 10 entries) and persists atomically.
pub fn record_recent_vault(storage_file: &Path, vault_root: &Path) -> Vec<RecentVault> {
    let canonical_str = vault_root.to_string_lossy().into_owned();
    let name = vault_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Vault")
        .to_string();
    let now_ms = system_time_to_ms(SystemTime::now());

    let mut list = load_recent_vaults(storage_file);
    list.retain(|v| !v.path.eq_ignore_ascii_case(&canonical_str));
    list.insert(
        0,
        RecentVault {
            path: canonical_str,
            name,
            last_opened_ms: now_ms,
        },
    );
    list.truncate(10);

    if let Ok(json) = serde_json::to_string_pretty(&list) {
        let _ = atomic_write_str(storage_file, &json);
    }

    list
}

/// Removes a vault path from the recent vaults list and persists atomically.
pub fn remove_recent_vault(storage_file: &Path, path_to_remove: &str) -> Vec<RecentVault> {
    let mut list = load_recent_vaults(storage_file);
    list.retain(|v| !v.path.eq_ignore_ascii_case(path_to_remove));
    if let Ok(json) = serde_json::to_string_pretty(&list) {
        let _ = atomic_write_str(storage_file, &json);
    }
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trash_precondition_refuses_changed_missing_and_outside_notes() {
        let vault = tempfile::tempdir().unwrap();
        let path = vault.path().join("Extracted.md");
        fs::write(&path, "original\r\ntext").unwrap();
        require_unchanged_note(vault.path(), "Extracted.md", "original\ntext").unwrap();
        fs::write(&path, "later CLI edit").unwrap();
        assert!(require_unchanged_note(vault.path(), "Extracted.md", "original\ntext").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "later CLI edit");
        fs::remove_file(&path).unwrap();
        assert!(require_unchanged_note(vault.path(), "Extracted.md", "original").is_err());
        assert!(require_unchanged_note(vault.path(), "../Outside.md", "original").is_err());
    }

    /// Removes a fixture this test sent to the real trash, so test runs do not pile up there.
    /// macOS cannot list its trash, so the fixture stays there.
    fn purge_test_entry_from_trash(root: &Path, name: &str) {
        #[cfg(any(
            windows,
            all(
                unix,
                not(target_os = "macos"),
                not(target_os = "ios"),
                not(target_os = "android")
            )
        ))]
        {
            let parent = fs::canonicalize(root).unwrap();
            let items: Vec<_> = trash::os_limited::list()
                .unwrap()
                .into_iter()
                .filter(|item| {
                    item.name.to_string_lossy() == name
                        && fs::canonicalize(&item.original_parent).ok().as_deref()
                            == Some(parent.as_path())
                })
                .collect();
            if !items.is_empty() {
                trash::os_limited::purge_all(items).unwrap();
            }
        }
        #[cfg(not(any(
            windows,
            all(
                unix,
                not(target_os = "macos"),
                not(target_os = "ios"),
                not(target_os = "android")
            )
        )))]
        let _ = (root, name);
    }

    #[test]
    fn local_save_wins_and_preserves_conflicting_disk_text_in_history() {
        let vault = tempfile::tempdir().unwrap();
        let history = tempfile::tempdir().unwrap();
        fs::write(vault.path().join("Note.md"), "cloud replay").unwrap();
        let (doc, changed) = save_local_vault_note(vault.path(), "Note.md", "local edit", Some("previous local"), Some(history.path())).unwrap();
        assert!(changed);
        assert_eq!(doc.content, "local edit");
        let versions: Vec<_> = crate::versions::list(history.path(), "Note.md").iter()
            .map(|v| crate::versions::read(history.path(), "Note.md", &v.id).unwrap()).collect();
        assert!(versions.contains(&"cloud replay".to_string()));
        assert!(versions.contains(&"previous local".to_string()));
        fs::write(vault.path().join("Note.md"), "older cloud replay").unwrap();
        save_local_vault_note(vault.path(), "Note.md", "local edit", Some("local edit"), Some(history.path())).unwrap();
        assert_eq!(fs::read_to_string(vault.path().join("Note.md")).unwrap(), "local edit");
        fs::remove_file(vault.path().join("Note.md")).unwrap();
        save_local_vault_note(vault.path(), "Note.md", "keep after cloud deletion", Some("local edit"), None).unwrap();
        assert_eq!(fs::read_to_string(vault.path().join("Note.md")).unwrap(), "keep after cloud deletion");
    }

    #[test]
    fn markdown_import_preserves_contents_and_never_overwrites() {
        let temp = tempfile::tempdir().unwrap();
        let text = "\u{feff}---\r\ntags: [test]\r\n---\r\n# 日本語\r\n";
        let (_, first) = import_markdown_note(temp.path(), "日本語.MD", text).unwrap();
        let (_, second) = import_markdown_note(temp.path(), "日本語.MD", "second").unwrap();
        assert_eq!(first.rel_path, "日本語.MD");
        assert_eq!(second.rel_path, "日本語 (1).md");
        assert_eq!(fs::read_to_string(temp.path().join(&first.rel_path)).unwrap(), text);
        assert_eq!(fs::read_to_string(temp.path().join(&second.rel_path)).unwrap(), "second");
        fs::create_dir(temp.path().join("Folder.md")).unwrap();
        let (_, folder_collision) = import_markdown_note(temp.path(), "Folder.md", "third").unwrap();
        assert_eq!(folder_collision.rel_path, "Folder (1).md");
    }

    #[test]
    fn markdown_import_rejects_paths_and_other_file_types() {
        let temp = tempfile::tempdir().unwrap();
        for name in ["../outside.md", "folder/note.md", "C:\\note.md", "image.png", ".md", ".hidden.md"] {
            assert!(import_markdown_note(temp.path(), name, "text").is_err(), "{name}");
        }
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[test]
    fn rename_never_overwrites_a_distinct_case_variant() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("note.md"), "lower").unwrap();
        // Case-insensitive filesystems cannot hold two such notes.
        if temp.path().join("NOTE.md").exists() { return; }
        fs::write(temp.path().join("NOTE.md"), "upper").unwrap();
        assert!(rename_vault_entry(temp.path(), "note.md", "NOTE.md").is_err());
        assert_eq!(fs::read_to_string(temp.path().join("NOTE.md")).unwrap(), "upper");
        assert_eq!(fs::read_to_string(temp.path().join("note.md")).unwrap(), "lower");
    }

    #[test]
    fn rejects_path_traversal_and_dot_obsidian_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        assert!(resolve_safe_vault_path(root, "../outside.md").is_err());
        assert!(resolve_safe_vault_path(root, ".obsidian/app.json").is_err());
        assert!(resolve_safe_vault_path(root, "folder/.hidden.md").is_err());

        let (_, clean) = resolve_safe_vault_path(root, "Projects\\Jotter\\Roadmap.md").unwrap();
        assert_eq!(clean, "Projects/Jotter/Roadmap.md");
    }

    #[test]
    fn rejects_windows_reserved_names_invalid_chars_and_trailing_dots_or_spaces() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        // Reserved device names (case-insensitive, with or without extension)
        for reserved in [
            "CON",
            "prn",
            "Aux.md",
            "NUL",
            "COM1.md",
            "lpt9",
            "Folder/CON.md",
        ] {
            assert!(
                resolve_safe_vault_path(root, reserved).is_err(),
                "Expected reserved name '{reserved}' to be rejected"
            );
        }

        // Invalid characters
        for invalid in [
            "Note?.md",
            "A:B.md",
            "Star*.md",
            "Pipe|.md",
            "Quote\".md",
            "Angle<>.md",
        ] {
            assert!(
                resolve_safe_vault_path(root, invalid).is_err(),
                "Expected invalid chars in '{invalid}' to be rejected"
            );
        }

        // Trailing spaces or dots (both on folder/note name and before .md)
        for trailing in [
            "TrailingDot.",
            "TrailingSpace ",
            "Note..md",
            "Note .md",
            "Folder./Note.md",
        ] {
            assert!(
                resolve_safe_vault_path(root, trailing).is_err(),
                "Expected trailing space/dot in '{trailing}' to be rejected"
            );
        }

        // Valid names pass
        assert!(resolve_safe_vault_path(root, "Meeting Notes (2026-10-19).md").is_ok());
    }

    #[test]
    fn vault_crud_and_noop_save_preserve_files_and_ignore_obsidian() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        // Create .obsidian folder that must be ignored
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        fs::write(root.join(".obsidian/config.md"), "ignored").unwrap();

        // Create folder and notes
        let snap1 = create_vault_folder(root, "Daily").unwrap();
        assert_eq!(snap1.tree.len(), 1);
        assert_eq!(snap1.tree[0].name, "Daily");

        let (snap2, doc) =
            create_vault_note(root, "Daily/2026-10-18", "# Standup\nAll good").unwrap();
        assert_eq!(snap2.note_count, 1);
        assert_eq!(doc.rel_path, "Daily/2026-10-18.md");
        assert_eq!(doc.title, "2026-10-18");

        // Saving identical content must not modify the file (changed == false)
        let (_, changed_same) =
            save_vault_note(root, "Daily/2026-10-18.md", "# Standup\nAll good").unwrap();
        assert!(!changed_same);

        // Saving modified content writes atomically and reports changed == true
        let (updated_doc, changed_mod) =
            save_vault_note(root, "Daily/2026-10-18.md", "# Standup\nUpdated item").unwrap();
        assert!(changed_mod);
        assert_eq!(updated_doc.content, "# Standup\nUpdated item");

        // Rename note
        let renamed = rename_vault_entry(root, "Daily/2026-10-18.md", "Daily/2026-10-19").unwrap();
        assert_eq!(renamed.new_rel_path, "Daily/2026-10-19.md");
        assert!(!root.join("Daily/2026-10-18.md").exists());
        assert!(root.join("Daily/2026-10-19.md").exists());

        // Delete folder. A Windows process that cannot recycle, such as one at low integrity,
        // must refuse and keep the folder instead of deleting it permanently.
        match delete_vault_entry(root, "Daily") {
            Ok(snap_after_del) => {
                assert_eq!(snap_after_del.note_count, 0);
                assert!(snap_after_del.tree.is_empty());
                purge_test_entry_from_trash(root, "Daily");
            }
            Err(e) => {
                assert!(
                    cfg!(windows) && e.contains("would delete it permanently"),
                    "{e}"
                );
                assert!(root.join("Daily/2026-10-19.md").exists());
            }
        }
        // .obsidian was never touched
        assert!(root.join(".obsidian/config.md").exists());
    }

    #[test]
    fn note_moves_between_folders_and_root_preserve_contents_and_reject_overwrites() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        create_vault_folder(root, "Folder/Nested").unwrap();
        create_vault_note(root, "Note.md", "# Original\n\nUnsaved edits now saved.").unwrap();
        let moved = rename_vault_entry(root, "Note.md", "Folder/Nested/Note.md").unwrap();
        assert_eq!(moved.new_rel_path, "Folder/Nested/Note.md");
        assert!(!root.join("Note.md").exists());
        assert_eq!(fs::read_to_string(root.join("Folder/Nested/Note.md")).unwrap(), "# Original\n\nUnsaved edits now saved.");
        create_vault_note(root, "Note.md", "Existing destination").unwrap();
        assert!(rename_vault_entry(root, "Folder/Nested/Note.md", "Note.md").is_err());
        assert_eq!(fs::read_to_string(root.join("Note.md")).unwrap(), "Existing destination");
        assert!(root.join("Folder/Nested/Note.md").exists());
        fs::remove_file(root.join("Note.md")).unwrap();
        rename_vault_entry(root, "Folder/Nested/Note.md", "Note.md").unwrap();
        assert!(!root.join("Folder/Nested/Note.md").exists());
        assert_eq!(fs::read_to_string(root.join("Note.md")).unwrap(), "# Original\n\nUnsaved edits now saved.");
    }

    #[test]
    fn recent_vaults_records_deduplicates_and_removes() {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().join("recent_vaults.json");
        let v1 = temp.path().join("VaultOne");
        let v2 = temp.path().join("VaultTwo");
        fs::create_dir_all(&v1).unwrap();
        fs::create_dir_all(&v2).unwrap();

        let list1 = record_recent_vault(&storage, &v1);
        assert_eq!(list1.len(), 1);

        let list2 = record_recent_vault(&storage, &v2);
        assert_eq!(list2.len(), 2);
        assert_eq!(list2[0].name, "VaultTwo");

        // Re-opening VaultOne moves it to index 0 without duplicating
        let list3 = record_recent_vault(&storage, &v1);
        assert_eq!(list3.len(), 2);
        assert_eq!(list3[0].name, "VaultOne");

        let list4 = remove_recent_vault(&storage, &v1.to_string_lossy());
        assert_eq!(list4.len(), 1);
        assert_eq!(list4[0].name, "VaultTwo");
    }
}

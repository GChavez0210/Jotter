//! Files explicitly opened through the OS or the file picker, outside a vault.
use crate::LockRecover;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
pub struct LooseFiles {
    pending: Mutex<Vec<PathBuf>>,
    allowed: Mutex<HashMap<String, PathBuf>>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedMarkdown {
    pub path: String,
    pub name: String,
    pub content: String,
    pub vault_root: Option<String>,
    pub rel_path: Option<String>,
}

impl LooseFiles {
    pub fn queue(&self, args: impl IntoIterator<Item = PathBuf>, cwd: &Path) {
        let mut pending = self.pending.lock_recover();
        for path in args {
            if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
            {
                let path = if path.is_absolute() {
                    path
                } else {
                    cwd.join(path)
                };
                if !pending.contains(&path) {
                    pending.push(path);
                }
            }
        }
    }

    fn open(
        &self,
        path: &Path,
        recent: &[crate::types::RecentVault],
    ) -> Result<OpenedMarkdown, String> {
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            return Err("Choose a Markdown (.md) file.".into());
        }
        let path = path
            .canonicalize()
            .map_err(|e| format!("Cannot open {}: {e}", path.display()))?;
        if !path.is_file() {
            return Err("Choose a Markdown file, not a folder.".into());
        }
        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("Cannot read {} as UTF-8: {e}", path.display()))?;
        let key = path
            .to_str()
            .ok_or("This file path cannot be displayed.")?
            .to_owned();
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("This file name cannot be displayed.")?
            .to_owned();
        // A plain Markdown folder becomes a known vault only when the user opens it as one.
        let owner = recent
            .iter()
            .filter_map(|v| Path::new(&v.path).canonicalize().ok())
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.components().count());
        let rel_path = owner
            .as_ref()
            .and_then(|root| path.strip_prefix(root).ok())
            .map(|rel| rel.to_string_lossy().replace('\\', "/"));
        self.allowed.lock_recover().insert(key.clone(), path);
        Ok(OpenedMarkdown {
            path: key,
            name,
            content,
            vault_root: owner.map(|p| p.to_string_lossy().into_owned()),
            rel_path,
        })
    }
}

pub fn drain(app: &AppHandle) -> Result<Vec<OpenedMarkdown>, String> {
    let files = app.state::<LooseFiles>();
    let paths = std::mem::take(&mut *files.pending.lock_recover());
    let recent =
        crate::vault::load_recent_vaults(&app.state::<crate::AppState>().recent_vaults_file);
    paths.iter().map(|path| files.open(path, &recent)).collect()
}

pub async fn pick(app: AppHandle, title: String) -> Result<Vec<OpenedMarkdown>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(paths) = app
            .dialog()
            .file()
            .set_title(title)
            .add_filter("Markdown", &["md", "MD"])
            .blocking_pick_files()
        else {
            return Ok(vec![]);
        };
        let recent =
            crate::vault::load_recent_vaults(&app.state::<crate::AppState>().recent_vaults_file);
        let files = app.state::<LooseFiles>();
        paths
            .into_iter()
            .map(|p| files.open(&p.into_path().map_err(|e| e.to_string())?, &recent))
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

impl LooseFiles {
    fn save(
        &self,
        key: &str,
        content: &str,
        expected: Option<&str>,
        app_data: &Path,
        keep_history: bool,
    ) -> Result<(), String> {
        let allowed = self.allowed.lock_recover();
        let path = allowed
            .get(key)
            .ok_or("Open this file through the file picker before saving it.")?;
        // The grant applies to this file, not a later symlink at the same location.
        let parent = path.parent().ok_or("The file has no parent folder.")?;
        if parent.canonicalize().map_err(|e| e.to_string())? != parent {
            return Err("The file's folder changed. Open the file again before saving.".into());
        }
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.file_type().is_symlink()
                || path.canonicalize().map_err(|e| e.to_string())? != *path
            {
                return Err("The file changed location. Open it again before saving.".into());
            }
        }
        let history = keep_history
            .then(|| crate::versions::versions_dir(&app_data.join("standalone"), parent));
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("Invalid file name.")?;
        let now = crate::index::system_time_to_ms(std::time::SystemTime::now());
        // Same discipline as a vault save: the text the editor believed was on disk and the text
        // the disk actually held both reach history before a different disk copy is replaced.
        let previous = match std::fs::read_to_string(path) {
            Ok(text) => Some(text),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("Cannot read the previous note before saving: {error}")),
        };
        if previous.as_deref() != Some(content) {
            if let Some(dir) = &history {
                if let Some(baseline) = expected {
                    let _ =
                        crate::versions::snapshot(dir, name, baseline, now, crate::versions::SNAPSHOT_INTERVAL_MS);
                }
                if let Some(previous) = previous.as_deref() {
                    if Some(previous) != expected {
                        let _ = crate::versions::snapshot(dir, name, previous, now, 0);
                    }
                }
            }
        }
        crate::fs_atomic::atomic_write_str(path, content)
    }
}

pub fn save(app: &AppHandle, key: &str, content: &str, expected: Option<&str>) -> Result<(), String> {
    let data = crate::platform::app_data_dir()?;
    let keep_history = app
        .state::<crate::AppState>()
        .version_history
        .load(std::sync::atomic::Ordering::Relaxed);
    app.state::<LooseFiles>()
        .save(key, content, expected, &data, keep_history)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_stale_baseline_preserves_the_conflicting_disk_copy_in_history() {
        let dir = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let file = dir.path().join("Stray.md");
        std::fs::write(&file, "original").unwrap();
        let state = LooseFiles::default();
        let opened = state.open(&file, &[]).unwrap();
        // The editor's baseline matches the disk, so only the replaced text is kept.
        state
            .save(&opened.path, "saved edit", Some("original"), data.path(), true)
            .unwrap();
        // Another program replaces the file after the save. The editor does not know yet.
        std::fs::write(&file, "disk edit").unwrap();
        state
            .save(&opened.path, "local edits", Some("saved edit"), data.path(), true)
            .unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "local edits");
        let texts = standalone_snapshot_texts(data.path());
        assert!(texts.contains(&"original".to_string()), "the pre-edit text reached history");
        assert!(
            texts.contains(&"disk edit".to_string()),
            "the disk copy the editor did not expect reached history"
        );
        assert!(!texts.contains(&"local edits".to_string()), "the text that replaced them is not a version");
    }

    fn standalone_snapshot_texts(app_data: &Path) -> Vec<String> {
        let mut texts = Vec::new();
        let Ok(vaults) = std::fs::read_dir(app_data.join("standalone").join("vaults")) else {
            return texts;
        };
        for vault in vaults.flatten() {
            let Ok(notes) = std::fs::read_dir(vault.path()) else { continue };
            for note in notes.flatten() {
                let Ok(versions) = std::fs::read_dir(note.path()) else { continue };
                for version in versions.flatten() {
                    let is_md = version
                        .path()
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
                    if is_md {
                        if let Ok(text) = std::fs::read_to_string(version.path()) {
                            texts.push(text);
                        }
                    }
                }
            }
        }
        texts
    }

    #[test]
    fn audit_a_missing_disk_copy_still_preserves_the_editor_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let file = dir.path().join("Stray.md");
        std::fs::write(&file, "original").unwrap();
        let state = LooseFiles::default();
        let opened = state.open(&file, &[]).unwrap();
        std::fs::remove_file(&file).unwrap();
        state.save(&opened.path, "local", Some("original"), data.path(), true).unwrap();
        assert_eq!(std::fs::read_to_string(file).unwrap(), "local");
        assert!(standalone_snapshot_texts(data.path()).contains(&"original".to_string()));
    }

    #[test]
    fn unreadable_previous_text_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let file = dir.path().join("Stray.md");
        std::fs::write(&file, "original").unwrap();
        let state = LooseFiles::default();
        let opened = state.open(&file, &[]).unwrap();
        std::fs::write(&file, [0xff]).unwrap();
        assert!(state.save(&opened.path, "local", Some("original"), data.path(), true).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), [0xff]);
    }

    #[test]
    fn only_explicitly_opened_files_can_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let file = dir.path().join("Stray.md");
        let other = dir.path().join("Other.md");
        std::fs::write(&file, "original").unwrap();
        std::fs::write(&other, "untouched").unwrap();
        let state = LooseFiles::default();
        assert!(state
            .save(file.to_str().unwrap(), "not allowed", None, data.path(), true)
            .is_err());
        let opened = state.open(&file, &[]).unwrap();
        state
            .save(&opened.path, "local edits", None, data.path(), true)
            .unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "local edits");
        assert!(standalone_snapshot_texts(data.path()).contains(&"original".to_string()));
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "untouched");
        assert!(state
            .save(other.to_str().unwrap(), "not allowed", None, data.path(), true)
            .is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn opening_a_stray_file_does_not_create_a_vault_or_modify_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("stray.MD");
        std::fs::write(&file, "# Original\r\n").unwrap();
        let state = LooseFiles::default();
        let opened = state.open(&file, &[]).unwrap();
        assert!(opened.vault_root.is_none());
        assert_eq!(opened.content, "# Original\r\n");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(state.allowed.lock_recover().contains_key(&opened.path));
    }
    #[test]
    fn known_vault_members_are_identified_and_other_extensions_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Note.md");
        std::fs::write(&file, "text").unwrap();
        let recent = [crate::types::RecentVault {
            path: dir.path().to_string_lossy().into_owned(),
            name: "Vault".into(),
            last_opened_ms: 0,
        }];
        let opened = LooseFiles::default().open(&file, &recent).unwrap();
        assert!(opened.vault_root.is_some());
        assert_eq!(opened.rel_path.as_deref(), Some("Note.md"));
        assert!(LooseFiles::default()
            .open(&dir.path().join("bad.txt"), &[])
            .is_err());
    }
    #[test]
    fn launch_arguments_queue_only_markdown_files() {
        let state = LooseFiles::default();
        state.queue(
            [
                PathBuf::from("--help"),
                PathBuf::from("Note.md"),
                PathBuf::from("Note.md"),
            ],
            Path::new("/notes"),
        );
        assert_eq!(
            *state.pending.lock_recover(),
            vec![Path::new("/notes").join("Note.md")]
        );
    }
}

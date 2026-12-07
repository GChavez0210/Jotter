//! Recovery records for multi-file agent operations.
//!
//! The CLI rewrites links across notes during a rename. A record on disk lets the desktop app
//! report what was left behind when the process died midway. Records live next to the vault's
//! index cache in app data, keyed the same way, so one vault reached through several spellings
//! shares one record.

use crate::fs_atomic::atomic_write_str;
use crate::platform::vault_key;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use crate::vault_lock::VaultWriteLock;

const STALE_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameRecord {
    #[serde(flatten)]
    rename: PendingRename,
    #[serde(default)]
    started_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRename {
    pub from: String,
    pub to: String,
}

fn file_path(app_data_dir: &Path, vault_root: &Path) -> PathBuf {
    // Match VaultWriteLock even when a caller supplies a Windows short name or macOS /var alias.
    // Cleanup locks by this filename's key without reopening the vault.
    let root = fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
    app_data_dir
        .join("vaults")
        .join(format!("{}.pending-rename.json", vault_key(&root)))
}

/// The caller holds the vault write lock. A failed journal write stops the rename before it
/// changes any notes.
pub fn record_rename(app_data_dir: &Path, vault_root: &Path, from: &str, to: &str) -> Result<(), String> {
    let record = RenameRecord {
        rename: PendingRename { from: from.to_string(), to: to.to_string() },
        started_ms: Some(crate::index::system_time_to_ms(std::time::SystemTime::now())),
    };
    let json = serde_json::to_string(&record).map_err(|error| error.to_string())?;
    atomic_write_str(&file_path(app_data_dir, vault_root), &json)
}

/// The caller still holds the vault write lock. A failed removal leaves a conservative warning.
pub fn clear_rename(app_data_dir: &Path, vault_root: &Path) {
    let _ = fs::remove_file(file_path(app_data_dir, vault_root));
}

/// Waits for a writer to finish before consuming its record. The same OS lock serializes
/// readers, so a live operation is never reported and two readers cannot report it twice.
pub fn take_rename(app_data_dir: &Path, vault_root: &Path) -> Result<Option<PendingRename>, String> {
    let _write_lock = VaultWriteLock::acquire(app_data_dir, vault_root)?;
    let path = file_path(app_data_dir, vault_root);
    let json = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Cannot read the pending rename: {error}")),
    };
    let modified_ms = fs::metadata(&path).ok().and_then(|meta| meta.modified().ok())
        .map(crate::index::system_time_to_ms);
    // Do not report unless consumption succeeded. Unreadable JSON is still consumed.
    fs::remove_file(&path).map_err(|error| format!("Cannot remove the pending rename: {error}"))?;
    let Ok(record) = serde_json::from_slice::<RenameRecord>(&json) else { return Ok(None) };
    let now = crate::index::system_time_to_ms(std::time::SystemTime::now());
    if record.started_ms.or(modified_ms).is_some_and(|started| now.saturating_sub(started) >= STALE_MS) {
        return Ok(None);
    }
    Ok(Some(record.rename))
}

/// Removes expired records at desktop startup, even for vaults that are never reopened.
/// A live writer's lock prevents cleanup from discarding its in-progress record.
pub fn prune_stale_renames(app_data_dir: &Path) {
    let Ok(entries) = fs::read_dir(app_data_dir.join("vaults")) else { return };
    let now = crate::index::system_time_to_ms(std::time::SystemTime::now());
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(key) = name.to_str().and_then(|name| name.strip_suffix(".pending-rename.json")) else { continue };
        let Ok(Some(_lock)) = VaultWriteLock::try_acquire_key(app_data_dir, key) else { continue };
        let path = entry.path();
        let Ok(json) = fs::read(&path) else { continue };
        let started = serde_json::from_slice::<RenameRecord>(&json).ok().and_then(|record| record.started_ms)
            .or_else(|| entry.metadata().ok()?.modified().ok().map(crate::index::system_time_to_ms));
        if started.is_some_and(|started| now.saturating_sub(started) >= STALE_MS) {
            if let Err(error) = fs::remove_file(path) {
                eprintln!("Cannot remove an expired pending rename: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_survives_until_it_is_taken_and_then_goes() {
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
        record_rename(data.path(), vault.path(), "Old.md", "New.md").unwrap();
        assert_eq!(
            take_rename(data.path(), vault.path()).unwrap(),
            Some(PendingRename { from: "Old.md".into(), to: "New.md".into() })
        );
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
        clear_rename(data.path(), vault.path());
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
    }

    #[test]
    fn audit_records_survive_each_interruption_point_without_claiming_a_stage() {
        for completed_notes in [None, Some(0), Some(1)] {
            let data = tempfile::tempdir().unwrap();
            let vault = tempfile::tempdir().unwrap();
            fs::write(vault.path().join("Old.md"), "source").unwrap();
            fs::write(vault.path().join("A.md"), "[[Old]]").unwrap();
            fs::write(vault.path().join("B.md"), "[[Old]]").unwrap();
            record_rename(data.path(), vault.path(), "Old.md", "New.md").unwrap();
            if let Some(count) = completed_notes {
                fs::rename(vault.path().join("Old.md"), vault.path().join("New.md")).unwrap();
                if count == 1 {
                    fs::write(vault.path().join("A.md"), "[[New]]").unwrap();
                }
            }
            // The same record represents all three stages; callers cannot infer a completed rename.
            assert_eq!(take_rename(data.path(), vault.path()).unwrap(), Some(PendingRename {
                from: "Old.md".into(), to: "New.md".into(),
            }));
            assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
        }
    }

    #[test]
    #[cfg(windows)]
    fn audit_short_and_long_vault_paths_share_the_recovery_and_index_key() {
        use std::os::windows::ffi::OsStrExt;
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::Builder::new().prefix("jotter long vault name ").tempdir().unwrap();
        let wide: Vec<u16> = vault.path().as_os_str().encode_wide().chain(Some(0)).collect();
        let mut short = vec![0u16; 32768];
        let length = unsafe {
            windows::Win32::Storage::FileSystem::GetShortPathNameW(
                windows_core::PCWSTR(wide.as_ptr()), Some(&mut short),
            )
        };
        assert!(length > 0 && (length as usize) < short.len());
        let short = PathBuf::from(String::from_utf16(&short[..length as usize]).unwrap());
        let agent_root = short.canonicalize().unwrap();
        let desktop_root = vault.path().canonicalize().unwrap();
        assert_eq!(agent_root, desktop_root);
        assert_eq!(vault_key(&agent_root), vault_key(&desktop_root));
        assert_eq!(file_path(data.path(), &short), file_path(data.path(), &desktop_root));
        record_rename(data.path(), &short, "Old.md", "New.md").unwrap();
        assert!(take_rename(data.path(), &desktop_root).unwrap().is_some());
        record_rename(data.path(), &short, "Old.md", "New.md").unwrap();
        let record = file_path(data.path(), &short);
        let old = crate::index::system_time_to_ms(std::time::SystemTime::now()) - STALE_MS;
        fs::write(&record, format!(r#"{{"from":"Old.md","to":"New.md","startedMs":{old}}}"#)).unwrap();
        let writer = VaultWriteLock::acquire(data.path(), &desktop_root).unwrap();
        prune_stale_renames(data.path());
        assert!(record.exists(), "cleanup must respect the writer reached through another spelling");
        drop(writer);
        prune_stale_renames(data.path());
        assert!(!record.exists());
        // Filesystems with 8.3 names disabled return the original spelling.
        eprintln!("short spelling differs: {}", short != vault.path());
    }

    #[test]
    fn a_live_writer_keeps_its_record_and_a_successful_writer_is_not_reported() {
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let writer = VaultWriteLock::acquire(data.path(), vault.path()).unwrap();
        record_rename(data.path(), vault.path(), "Old.md", "New.md").unwrap();
        assert!(take_rename(data.path(), vault.path()).is_err());
        assert!(file_path(data.path(), vault.path()).exists());
        clear_rename(data.path(), vault.path());
        drop(writer);
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
    }

    #[test]
    fn concurrent_consumers_report_a_record_only_once() {
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        record_rename(data.path(), vault.path(), "Old.md", "New.md").unwrap();
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let read = || {
                barrier.wait();
                take_rename(data.path(), vault.path()).unwrap()
            };
            let first = scope.spawn(read);
            let second = scope.spawn(read);
            [first.join().unwrap(), second.join().unwrap()]
        });
        assert_eq!(results.iter().filter(|result| result.is_some()).count(), 1);
    }

    #[test]
    fn expired_records_and_invalid_utf8_are_consumed_without_reporting() {
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        record_rename(data.path(), vault.path(), "Old.md", "New.md").unwrap();
        let path = file_path(data.path(), vault.path());
        let old = crate::index::system_time_to_ms(std::time::SystemTime::now()) - STALE_MS;
        fs::write(&path, format!(r#"{{"from":"Old.md","to":"New.md","startedMs":{old}}}"#)).unwrap();
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
        assert!(!path.exists());
        fs::write(&path, [0xff]).unwrap();
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
        assert!(!path.exists());
    }

    #[test]
    fn startup_cleanup_expires_unopened_vaults_but_leaves_live_writers_and_fresh_records() {
        let data = tempfile::tempdir().unwrap();
        let unopened = tempfile::tempdir().unwrap();
        let live = tempfile::tempdir().unwrap();
        let fresh = tempfile::tempdir().unwrap();
        let old = crate::index::system_time_to_ms(std::time::SystemTime::now()) - STALE_MS;
        for vault in [&unopened, &live, &fresh] {
            record_rename(data.path(), vault.path(), "Old.md", "New.md").unwrap();
        }
        for vault in [&unopened, &live] {
            fs::write(file_path(data.path(), vault.path()), format!(
                r#"{{"from":"Old.md","to":"New.md","startedMs":{old}}}"#
            )).unwrap();
        }
        let writer = VaultWriteLock::acquire(data.path(), live.path()).unwrap();
        prune_stale_renames(data.path());
        assert!(!file_path(data.path(), unopened.path()).exists());
        assert!(file_path(data.path(), live.path()).exists());
        assert!(file_path(data.path(), fresh.path()).exists());
        drop(writer);
        prune_stale_renames(data.path());
        assert!(!file_path(data.path(), live.path()).exists());
    }

    #[test]
    fn a_damaged_or_foreign_record_is_dropped() {
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let path = file_path(data.path(), vault.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "nope").unwrap();
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
        assert!(!path.exists(), "the damaged record does not come back");
        fs::write(&path, r#"{"from":1,"to":"New.md"}"#).unwrap();
        assert!(take_rename(data.path(), vault.path()).unwrap().is_none());
    }
}

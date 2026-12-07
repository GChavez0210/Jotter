//! Coordinates vault mutations between Desktop and the CLI/MCP server.
use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::Path;
use std::time::{Duration, Instant};

/// An OS lock for one vault, shared by Jotter processes using the same app data directory.
/// The OS releases it when the file handle closes, including on process exit.
pub struct VaultWriteLock {
    _file: File,
}

impl VaultWriteLock {
    pub fn acquire(app_data_dir: &Path, vault_root: &Path) -> Result<Self, String> {
        let root = fs::canonicalize(vault_root).map_err(|err| format!("Cannot resolve vault: {err}"))?;
        let file = Self::open_file(app_data_dir, &crate::platform::vault_key(&root))?;

        // Keep the file in place after release. Unlinking it would let another process
        // create and lock a different file while a waiter still holds the original handle.
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { _file: file }),
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(TryLockError::WouldBlock) => {
                    return Err("Another Jotter process is writing to this vault. Try again shortly.".into());
                }
                Err(TryLockError::Error(err)) => return Err(format!("Cannot lock the vault: {err}")),
            }
        }
    }

    /// Lets recovery cleanup inspect an unopened or deleted vault without waiting for a writer.
    pub(crate) fn try_acquire_key(app_data_dir: &Path, key: &str) -> Result<Option<Self>, String> {
        let file = Self::open_file(app_data_dir, key)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(err)) => Err(format!("Cannot lock the vault: {err}")),
        }
    }

    fn open_file(app_data_dir: &Path, key: &str) -> Result<File, String> {
        if key.len() != 16 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid vault lock key.".into());
        }
        let folder = app_data_dir.join("vault-locks");
        fs::create_dir_all(&folder).map_err(|err| format!("Cannot create the vault lock folder: {err}"))?;
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(folder.join(format!("{key}.lock")))
            .map_err(|err| format!("Cannot open the vault write lock: {err}"))
    }
}

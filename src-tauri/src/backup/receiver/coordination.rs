//! Keeps receipts and a later cleanup of one backup folder apart, across processes.
//!
//! Every receipt holds a shared OS lock on one file in the folder while it has staging there.
//! Cleanup needs the exclusive lock. Neither side waits. The OS releases a lock when its process
//! ends, however it ends.
//!
//! The lock file is never written and never removed: a new file under the same name would be a
//! second, independent lock. A cleanup must leave it in place. The folder must be on a local
//! filesystem, private to this app, as for receipts.

use super::checked_destination;
use jotter_core::vault::is_link_metadata;
use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};

const LOCK_NAME: &str = ".receive.lock";

/// A held lock on one backup folder. Dropping it releases the lock.
pub(super) struct FolderLock(File);

impl Drop for FolderLock {
    fn drop(&mut self) {
        // Closing alone is not enough while a process that is just starting still has a copy of
        // the handle. If unlocking fails, closing still releases the lock.
        let _ = self.0.unlock();
    }
}

/// Exclusive use of one backup folder. While held, no transfer is staging or publishing there.
/// Abandoned staging from earlier transfers may still exist.
pub struct CleanupGuard {
    directory: PathBuf,
    _lock: FolderLock,
}

impl CleanupGuard {
    /// The resolved folder that the guard covers. Act on this path, not on the one passed in.
    pub fn directory(&self) -> &Path {
        &self.directory
    }
}

/// Claim a backup folder for cleanup. Fails at once if a transfer or another cleanup holds it,
/// or if the folder cannot be locked. The folder rules of `receive_backup` apply.
pub fn lock_for_cleanup(
    destination: &Path,
    active_vaults: &[PathBuf],
) -> Result<CleanupGuard, String> {
    let directory = checked_destination(destination, active_vaults)?;
    let file = open_lock_file(&directory)?;
    file.try_lock().map_err(|error| {
        lock_refusal(
            error,
            "A backup transfer or cleanup is still active in this folder.",
        )
    })?;
    Ok(CleanupGuard {
        directory,
        _lock: FolderLock(file),
    })
}

/// Claim a resolved backup folder for one transfer. Transfers share it with each other.
pub(super) fn lock_for_transfer(directory: &Path) -> Result<FolderLock, String> {
    let file = open_lock_file(directory)?;
    file.try_lock_shared().map_err(|error| {
        lock_refusal(
            error,
            "A backup cleanup is running in this folder. Try again shortly.",
        )
    })?;
    Ok(FolderLock(file))
}

fn open_lock_file(directory: &Path) -> Result<File, String> {
    let unusable = "Cannot use the backup folder lock.";
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open a link itself instead of its target. The check below then refuses it.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(directory.join(LOCK_NAME))
        .map_err(|_| unusable)?;
    let opened = file.metadata().map_err(|_| unusable)?;
    if !opened.is_file() || is_link_metadata(&opened) {
        return Err(unusable.into());
    }
    Ok(file)
}

/// Only a lock that is held elsewhere is `busy`. Every other failure grants nothing either.
fn lock_refusal(error: TryLockError, busy: &str) -> String {
    match error {
        TryLockError::WouldBlock => busy,
        TryLockError::Error(error) if error.kind() == io::ErrorKind::Unsupported => {
            "This backup folder does not support file locks."
        }
        TryLockError::Error(_) => "Cannot lock the backup folder.",
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unsupported_or_failing_lock_is_reported_and_not_called_busy() {
        let refusal = |kind| lock_refusal(TryLockError::Error(io::Error::from(kind)), "busy");
        assert!(refusal(io::ErrorKind::Unsupported).contains("does not support"));
        assert!(refusal(io::ErrorKind::PermissionDenied).contains("Cannot lock"));
        assert_eq!(lock_refusal(TryLockError::WouldBlock, "busy"), "busy");
    }
}

//! Staging of one receipt, with proof of who made it, and offline recovery of what a stopped
//! process left behind.
//!
//! Each attempt draws a fresh marker. The receiver binds it to the `.receive-*.part` file itself,
//! as an extended attribute set through the open handle, and keeps independent evidence in a
//! `.receive-*.owner` record next to it, which carries the marker too. Both are durable and read
//! back before the first byte of the upload, so a folder that cannot hold them receives nothing.
//! An attempt that cannot complete its proof removes nothing: what it created may stay.
//! Recovery removes only what a marker and its record both prove. File identities only
//! corroborate that: the system reuses them, so they never prove anything alone. A published ZIP
//! keeps its bytes, and the marker, which proves nothing without a record.
//!
//! The folder must be private to this app. Recovery also needs the exclusive guard: it checks a
//! name and then removes it.

use super::{open_inspected, sync_directory, CleanupGuard};
use jotter_core::vault::is_link_metadata;
use sha2::{Digest, Sha256};
use std::collections::hash_map::RandomState;
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::hash::BuildHasher;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

const PREFIX: &str = ".receive-";
const PART: &str = ".part";
const OWNER: &str = ".owner";
const VERSION: &str = "jotter-staging-v2";
/// Well above the longest marker or record this version writes.
const MAX_PROOF_BYTES: u64 = 512;
const UNPROVABLE: &str = "Cannot prove ownership of new backup staging in this folder. \
    Choose a folder with free space on a local drive that supports file attributes.";

/// Points between the steps of a proof, where tests fail or stop the receiver.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Point {
    PartCreated,
    PartMarked,
    RecordCreated,
    RecordWritten,
    /// The proof read back once, and has not been returned.
    Verified,
}

#[cfg(test)]
pub(super) type Hook = fn(Point, &Path) -> io::Result<()>;
#[cfg(test)]
type Reported = fn() -> io::Result<(String, u64)>;

#[cfg(test)]
thread_local! {
    pub(super) static HOOK: std::cell::Cell<Option<Hook>> = const { std::cell::Cell::new(None) };
    /// Replaces what the system reports about any file, to force colliding identities.
    pub(super) static IDENTITY: std::cell::Cell<Option<Reported>> = const { std::cell::Cell::new(None) };
}

macro_rules! checkpoint {
    ($point:ident, $part:expr) => {
        #[cfg(test)]
        if let Some(hook) = HOOK.get() {
            hook(Point::$point, $part)?;
        }
    };
}

/// The staging of one receipt. The fields drop in this order, so the file is closed first.
pub(super) struct Staging {
    /// Never removes itself: `Cleanup` decides from the evidence.
    pub(super) part: NamedTempFile,
    pub(super) _cleanup: Cleanup,
}

/// The evidence of one attempt. Dropping it removes what a proven attempt leaves behind, and only
/// while that is still what this attempt created. An unproven attempt removes nothing.
pub(super) struct Cleanup {
    directory: PathBuf,
    stem: String,
    marker: String,
    /// Open handles keep the identities of the created files from being reused.
    part: Option<File>,
    record: Option<File>,
    proven: bool,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        if !self.proven || !matches!(self.confirms(true), Ok(true)) {
            return;
        }
        // Windows may keep a removed name until its handles close.
        self.part = None;
        self.record = None;
        // Whatever fails the evidence now stays.
        let _ = recover(&self.directory, &self.stem, Some(&self.marker));
    }
}

impl Cleanup {
    /// Whether the two names still hold what this attempt created, with its marker. A published
    /// staging file has left its name.
    fn confirms(&self, may_be_published: bool) -> io::Result<bool> {
        let (Some(part), Some(record)) = (&self.part, &self.record) else {
            return Ok(false);
        };
        let Some(proof) = proof(&self.directory, &self.stem)? else {
            return Ok(false);
        };
        if proof.marker != self.marker || proof.record_identity != identity(record)?.0 {
            return Ok(false);
        }
        match inspect(&self.directory.join(format!("{}{PART}", self.stem)))? {
            Entry::Missing => Ok(may_be_published),
            Entry::File(named) => {
                Ok(proof.covers(&named)? && identity(&named)?.0 == identity(part)?.0)
            }
            Entry::Other => Ok(false),
        }
    }
}

#[cfg(test)]
impl Staging {
    /// Leave the staging as a stopped process would.
    pub(super) fn abandon(mut self) {
        self._cleanup.proven = false;
    }
}

/// Create a new file. A link already under the name is refused, not followed.
pub(super) fn create_new(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

/// Create empty staging in a resolved folder, with a durable proof that it is the receiver's.
/// Nothing may be written to it before this returns.
pub(super) fn create(directory: &Path) -> Result<Staging, String> {
    let mut part = tempfile::Builder::new()
        .prefix(PREFIX)
        .suffix(PART)
        .make_in(directory, create_new)
        .map_err(|_| "Cannot create private backup staging.")?;
    part.disable_cleanup(true);
    let stem = part
        .path()
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or(UNPROVABLE)?
        .to_owned();
    let mut cleanup = Cleanup {
        marker: marker_text(&fresh_nonce(), &format!("{stem}{PART}"), directory),
        directory: directory.into(),
        stem,
        part: Some(part.as_file().try_clone().map_err(|_| UNPROVABLE)?),
        record: None,
        proven: false,
    };
    prove(&mut cleanup, part.as_file()).map_err(|_| UNPROVABLE)?;
    Ok(Staging {
        part,
        _cleanup: cleanup,
    })
}

fn prove(attempt: &mut Cleanup, part: &File) -> io::Result<()> {
    #[cfg(test)]
    let part_path = attempt.directory.join(format!("{}{PART}", attempt.stem));

    checkpoint!(PartCreated, &part_path);
    set_marker(part, &attempt.marker)?;
    part.sync_all()?;
    checkpoint!(PartMarked, &part_path);

    let path = attempt.directory.join(format!("{}{OWNER}", attempt.stem));
    let record = attempt.record.insert(create_new(&path)?);
    checkpoint!(RecordCreated, &part_path);
    set_marker(record, &attempt.marker)?;
    let (part_identity, _) = identity(part)?;
    let (own_identity, _) = identity(record)?;
    let text = format!("{}{part_identity}\n{own_identity}\n", attempt.marker);
    record.write_all(text.as_bytes())?;
    record.sync_all()?;
    sync_directory(&attempt.directory).map_err(io::Error::other)?;
    checkpoint!(RecordWritten, &part_path);

    // Read everything back the way recovery will, and once more before trusting it.
    let changed = || io::Error::other("the proof did not read back");
    if !attempt.confirms(false)? {
        return Err(changed());
    }
    checkpoint!(Verified, &part_path);
    if !attempt.confirms(false)? {
        return Err(changed());
    }
    attempt.proven = true;
    Ok(())
}

/// Unique to one attempt. The hasher keys come from the system's randomness.
fn fresh_nonce() -> String {
    let random = || RandomState::new().hash_one(std::process::id());
    format!("{:016x}{:016x}", random(), random())
}

/// What binds one attempt to one name in one folder.
fn marker_text(nonce: &str, part_name: &str, directory: &Path) -> String {
    let folder: String = Sha256::digest(directory.as_os_str().as_encoded_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("{VERSION}\n{nonce}\n{part_name}\n{folder}\n")
}

/// What one recovery did. The counts are of staged transfers, without names or paths.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Recovery {
    /// Abandoned staging files that were removed.
    pub removed: usize,
    /// Staging names that were left, because nothing proves that the receiver made them.
    pub kept: usize,
    /// Staging that could not be inspected or removed. Recovery can run again.
    pub failed: usize,
}

/// Remove the abandoned staging that the guarded folder's ownership records prove to be the
/// receiver's. The guard excludes every active transfer. Only direct entries named like staging
/// are looked at, no link is followed, and published backups and the lock file are never touched.
pub fn recover_staging(guard: &CleanupGuard) -> Result<Recovery, String> {
    let directory = guard.directory();
    let unreadable = "Cannot list the backup folder.";
    let mut stems = BTreeSet::new();
    for entry in fs::read_dir(directory).map_err(|_| unreadable)? {
        let name = entry.map_err(|_| unreadable)?.file_name();
        // The receiver writes only text names.
        let Some(name) = name.to_str() else {
            continue;
        };
        let stem = name.strip_suffix(PART).or_else(|| name.strip_suffix(OWNER));
        if let Some(stem) = stem.filter(|stem| stem.starts_with(PREFIX)) {
            stems.insert(stem.to_owned());
        }
    }
    let mut recovery = Recovery::default();
    for stem in stems {
        match recover(directory, &stem, None) {
            Ok(Outcome::Removed) => recovery.removed += 1,
            Ok(Outcome::RecordCleared) => {}
            Ok(Outcome::Kept) => recovery.kept += 1,
            Err(_) => recovery.failed += 1,
        }
    }
    Ok(recovery)
}

enum Outcome {
    /// The staging file and its record are gone.
    Removed,
    /// Only a record was left, for staging that was published or already removed.
    RecordCleared,
    Kept,
}

/// `attempt` limits the removal to the marker of one attempt.
fn recover(directory: &Path, stem: &str, attempt: Option<&str>) -> Result<Outcome, String> {
    let failed = |_: io::Error| "Cannot recover backup staging.".to_string();
    let part = directory.join(format!("{stem}{PART}"));
    let record = directory.join(format!("{stem}{OWNER}"));
    let Some(proof) = proof(directory, stem).map_err(failed)? else {
        return Ok(Outcome::Kept);
    };
    if attempt.is_some_and(|marker| marker != proof.marker) {
        return Ok(Outcome::Kept);
    }
    let outcome = match inspect(&part).map_err(failed)? {
        Entry::Missing => Outcome::RecordCleared,
        Entry::File(file) => {
            let covered = proof.covers(&file).map_err(failed)?;
            drop(file);
            if !covered {
                return Ok(Outcome::Kept);
            }
            fs::remove_file(&part).map_err(failed)?;
            // The record must outlast the file, also through a power loss.
            sync_directory(directory)?;
            Outcome::Removed
        }
        Entry::Other => return Ok(Outcome::Kept),
    };
    fs::remove_file(&record).map_err(failed)?;
    sync_directory(directory)?;
    Ok(outcome)
}

/// What a valid record says about its staging file.
struct Proof {
    marker: String,
    part_identity: String,
    record_identity: String,
}

impl Proof {
    /// Whether an open file is the staging that was recorded.
    fn covers(&self, file: &File) -> io::Result<bool> {
        if read_marker(file)?.as_deref() != Some(self.marker.as_str()) {
            return Ok(false);
        }
        // A second link means that something else also names these bytes.
        let (identity, links) = identity(file)?;
        Ok(links == 1 && identity == self.part_identity)
    }
}

/// The proof in the record for this stem, if that file is still the record the receiver wrote.
fn proof(directory: &Path, stem: &str) -> io::Result<Option<Proof>> {
    let path = directory.join(format!("{stem}{OWNER}"));
    let Entry::File(file) = inspect(&path)? else {
        return Ok(None);
    };
    let (own, links) = identity(&file)?;
    let carried = read_marker(&file)?;
    let Some(text) = bounded_text(file)? else {
        return Ok(None);
    };
    let fields: Vec<&str> = text.split('\n').collect();
    let [_, nonce, _, _, part_identity, own_identity, ""] = fields[..] else {
        return Ok(None);
    };
    let marker = marker_text(nonce, &format!("{stem}{PART}"), directory);
    let valid = links == 1
        && own_identity == own
        && text.starts_with(&marker)
        && carried.as_deref() == Some(marker.as_str());
    Ok(valid.then(|| Proof {
        part_identity: part_identity.to_owned(),
        record_identity: own,
        marker,
    }))
}

fn bounded_text(source: impl Read) -> io::Result<Option<String>> {
    let mut bytes = Vec::new();
    source.take(MAX_PROOF_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_PROOF_BYTES {
        return Ok(None);
    }
    Ok(String::from_utf8(bytes).ok())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
const ATTRIBUTE: &std::ffi::CStr = c"user.jotter.staging";

/// Bind a marker to the object that is open, whatever its name holds by now.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn set_marker(file: &File, marker: &str) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let (value, size) = (marker.as_ptr().cast(), marker.len());
    // The descriptor is open, the name is NUL-terminated and the value has `size` bytes.
    #[cfg(target_os = "linux")]
    let result = unsafe { libc::fsetxattr(file.as_raw_fd(), ATTRIBUTE.as_ptr(), value, size, 0) };
    #[cfg(target_os = "macos")]
    let result =
        unsafe { libc::fsetxattr(file.as_raw_fd(), ATTRIBUTE.as_ptr(), value, size, 0, 0) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// The marker bound to an open file, or `None` if it carries none.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn read_marker(file: &File) -> io::Result<Option<String>> {
    use std::os::fd::AsRawFd;
    let mut buffer = [0u8; MAX_PROOF_BYTES as usize];
    let (value, size) = (buffer.as_mut_ptr().cast(), buffer.len());
    // The descriptor is open, the name is NUL-terminated and the buffer has `size` bytes.
    #[cfg(target_os = "linux")]
    let read = unsafe { libc::fgetxattr(file.as_raw_fd(), ATTRIBUTE.as_ptr(), value, size) };
    #[cfg(target_os = "macos")]
    let read = unsafe { libc::fgetxattr(file.as_raw_fd(), ATTRIBUTE.as_ptr(), value, size, 0, 0) };
    if read < 0 {
        let error = io::Error::last_os_error();
        #[cfg(target_os = "linux")]
        let absent = libc::ENODATA;
        #[cfg(target_os = "macos")]
        let absent = libc::ENOATTR;
        return match error.raw_os_error() {
            // No marker, one too long to be ours, or a filesystem without attributes.
            Some(code) if code == absent || code == libc::ERANGE || code == libc::ENOTSUP => {
                Ok(None)
            }
            _ => Err(error),
        };
    }
    Ok(std::str::from_utf8(&buffer[..read as usize])
        .ok()
        .map(str::to_owned))
}

/// NTFS and ReFS extended attributes, set and read through the open handle, so no name is opened
/// again and no reparse point can redirect them.
/// https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-zwseteafile
/// https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-zwqueryeafile
/// https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/wdm/ns-wdm-_file_full_ea_information
#[cfg(windows)]
mod attribute {
    use super::MAX_PROOF_BYTES;
    use std::ffi::c_void;
    use std::fs::File;
    use std::io;
    use std::os::windows::io::{AsRawHandle, RawHandle};

    /// The filesystem keeps attribute names in upper case.
    const NAME: &[u8] = b"JOTTER.STAGING";
    /// The fixed part of `FILE_FULL_EA_INFORMATION`, before the name.
    const HEADER: usize = 8;
    const SIZE: usize = HEADER + NAME.len() + 1 + MAX_PROOF_BYTES as usize;

    #[repr(C, align(4))]
    struct Buffer([u8; SIZE]);

    #[allow(dead_code)] // Only the system writes it.
    #[repr(C)]
    struct IoStatusBlock {
        status: *mut c_void,
        information: usize,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtSetEaFile(
            file: RawHandle,
            status: *mut IoStatusBlock,
            buffer: *const c_void,
            length: u32,
        ) -> i32;
        fn NtQueryEaFile(
            file: RawHandle,
            status: *mut IoStatusBlock,
            buffer: *mut c_void,
            length: u32,
            single: u8,
            list: *const c_void,
            list_length: u32,
            index: *const u32,
            restart: u8,
        ) -> i32;
    }

    fn status_block() -> IoStatusBlock {
        IoStatusBlock {
            status: std::ptr::null_mut(),
            information: 0,
        }
    }

    fn failure(status: i32) -> io::Error {
        io::Error::other(format!("extended attribute status {status:#010x}"))
    }

    pub(super) fn set(file: &File, value: &[u8]) -> io::Result<()> {
        if value.len() > MAX_PROOF_BYTES as usize {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut buffer = Buffer([0; SIZE]);
        let start = HEADER + NAME.len() + 1;
        buffer.0[5] = NAME.len() as u8;
        buffer.0[6..8].copy_from_slice(&(value.len() as u16).to_le_bytes());
        buffer.0[HEADER..HEADER + NAME.len()].copy_from_slice(NAME);
        buffer.0[start..start + value.len()].copy_from_slice(value);
        let mut status = status_block();
        // The handle is synchronous and open, and the buffer holds one complete entry.
        let result = unsafe {
            NtSetEaFile(
                file.as_raw_handle(),
                &mut status,
                buffer.0.as_ptr().cast(),
                (start + value.len()) as u32,
            )
        };
        if result < 0 {
            return Err(failure(result));
        }
        Ok(())
    }

    pub(super) fn get(file: &File) -> io::Result<Option<Vec<u8>>> {
        // `FILE_GET_EA_INFORMATION` naming the one attribute.
        let mut list = Buffer([0; SIZE]);
        list.0[4] = NAME.len() as u8;
        list.0[5..5 + NAME.len()].copy_from_slice(NAME);
        let mut buffer = Buffer([0; SIZE]);
        let mut status = status_block();
        // The handle is synchronous and open, and both buffers have the stated lengths.
        let result = unsafe {
            NtQueryEaFile(
                file.as_raw_handle(),
                &mut status,
                buffer.0.as_mut_ptr().cast(),
                SIZE as u32,
                1,
                list.0.as_ptr().cast(),
                (5 + NAME.len() + 1) as u32,
                std::ptr::null(),
                1,
            )
        };
        // Not supported, no such entry, none at all, or one too long to be ours.
        if matches!(
            result as u32,
            0xC000_004F | 0xC000_0051 | 0xC000_0052 | 0x8000_0005 | 0xC000_0023
        ) {
            return Ok(None);
        }
        if result < 0 {
            return Err(failure(result));
        }
        let length = usize::from(u16::from_le_bytes([buffer.0[6], buffer.0[7]]));
        let start = HEADER + usize::from(buffer.0[5]) + 1;
        // An absent name comes back with an empty value.
        Ok(buffer
            .0
            .get(start..start + length)
            .filter(|value| !value.is_empty())
            .map(<[u8]>::to_vec))
    }
}

#[cfg(windows)]
pub(super) fn set_marker(file: &File, marker: &str) -> io::Result<()> {
    attribute::set(file, marker.as_bytes())
}

#[cfg(windows)]
pub(super) fn read_marker(file: &File) -> io::Result<Option<String>> {
    Ok(attribute::get(file)?.and_then(|value| String::from_utf8(value).ok()))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(super) fn set_marker(_file: &File, _marker: &str) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(super) fn read_marker(_file: &File) -> io::Result<Option<String>> {
    Ok(None)
}

enum Entry {
    Missing,
    /// A regular file, opened without following a link.
    File(File),
    /// A link, directory or special file.
    Other,
}

fn inspect(path: &Path) -> io::Result<Entry> {
    let named = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Entry::Missing),
        result => result?,
    };
    if !named.is_file() || is_link_metadata(&named) {
        return Ok(Entry::Other);
    }
    open_inspected(path, &named).map(Entry::File)
}

/// The identity of an open file and its number of links. Systems reuse identities, so this only
/// corroborates a marker, except to compare files that are held open.
pub(super) fn identity(file: &File) -> io::Result<(String, u64)> {
    #[cfg(test)]
    if let Some(forced) = IDENTITY.get() {
        return forced();
    }
    native_identity(file)
}

/// A filesystem without file IDs reports zero, which would make every file look the same.
pub(super) fn identity_text(volume: u64, id: u128) -> io::Result<String> {
    if id == 0 {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(format!("{volume}:{id}"))
}

#[cfg(unix)]
fn native_identity(file: &File) -> io::Result<(String, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    let created = metadata
        .created()
        .ok()
        .and_then(|created| created.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |created| created.as_nanos());
    let identity = identity_text(metadata.dev(), metadata.ino().into())?;
    Ok((format!("{identity}:{created}"), metadata.nlink()))
}

/// The volume and the 128-bit file ID. Not the creation time: Windows can hand it on to a new
/// file under the same name.
/// https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info
#[cfg(windows)]
fn native_identity(file: &File) -> io::Result<(String, u64)> {
    use std::ffi::c_void;
    use std::os::windows::io::{AsRawHandle, RawHandle};

    #[allow(dead_code)] // Only the system writes some fields.
    #[repr(C)]
    #[derive(Default)]
    struct FileIdInfo {
        volume: u64,
        id: [u8; 16],
    }

    #[allow(dead_code)]
    #[repr(C)]
    #[derive(Default)]
    struct FileStandardInfo {
        allocation_size: i64,
        end_of_file: i64,
        links: u32,
        delete_pending: u8,
        directory: u8,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            file: RawHandle,
            class: i32,
            information: *mut c_void,
            size: u32,
        ) -> i32;
    }

    fn query<T: Default>(file: &File, class: i32) -> io::Result<T> {
        let mut information = T::default();
        let size = std::mem::size_of::<T>() as u32;
        // The handle is open, and the structure has the documented layout of this class.
        let result = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                class,
                std::ptr::from_mut(&mut information).cast(),
                size,
            )
        };
        if result == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(information)
    }

    // `FileStandardInfo` and `FileIdInfo` in `FILE_INFO_BY_HANDLE_CLASS`.
    let standard: FileStandardInfo = query(file, 1)?;
    let id: FileIdInfo = query(file, 18)?;
    let identity = identity_text(id.volume, u128::from_le_bytes(id.id))?;
    Ok((identity, u64::from(standard.links)))
}

#[cfg(not(any(unix, windows)))]
fn native_identity(_file: &File) -> io::Result<(String, u64)> {
    Err(io::ErrorKind::Unsupported.into())
}

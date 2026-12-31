//! Local receipt of a mobile backup. The receiver consumes a trusted expected manifest
//! supplied by its caller and does not open the archive's paths on disk. Every receipt needs a
//! current pairing authorization.

mod coordination;
mod staging;

pub use coordination::{lock_for_cleanup, CleanupGuard};
pub use staging::{recover_staging, Recovery};

use super::pairing::{
    Authorization, BindingStore, DesktopId, DestinationId, NotebookId, Pairing, PairingError,
    PhoneId,
};
use caseless::Caseless;
use jotter_core::vault::{is_link_metadata, validate_entry_name};
use sha2::{Digest, Sha256};
use std::collections::{hash_map::Entry, HashMap};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use unicode_normalization::UnicodeNormalization;

// The entry and uncompressed limits match the mobile importer. The archive budget also
// allows for ZIP headers and deflate overhead, and bounds disk use before parsing begins.
const MAX_ENTRIES: usize = 50_000;
const MAX_UNCOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 2 * MAX_UNCOMPRESSED_BYTES;
const MAX_ZIP_INDEX_BYTES: u64 = 32 * 1024 * 1024;
// Extra fields and comments can expand when decoded, unlike raw filename bytes.
const MAX_ZIP_OPTIONAL_BYTES: u64 = 256 * 1024;
const ZIP_END_BYTES: usize = 22;
const ZIP_ENTRY_BYTES: usize = 46;
const MAX_PATH_BYTES: usize = 4096;
const MAX_SEGMENTS: usize = 64;

pub struct ManifestFile {
    pub path: String,
    pub uncompressed_bytes: u64,
    pub sha256: [u8; 32],
}

pub struct TransferManifest {
    pub archive_bytes: u64,
    pub archive_sha256: [u8; 32],
    pub files: Vec<ManifestFile>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Receipt {
    pub transfer_id: String,
    pub path: PathBuf,
    pub archive_sha256: [u8; 32],
    pub files: usize,
    pub uncompressed_bytes: u64,
}

/// One upload. The identities and notebook come from the authenticated session that carries it,
/// not from the authorization, so an authorization cannot be used by another session's peer.
pub struct Upload<'a> {
    pub authorization: &'a Authorization,
    pub phone: PhoneId,
    pub desktop: DesktopId,
    pub notebook: NotebookId,
    /// 32 lowercase hexadecimal digits, unique within one phone and notebook.
    pub transfer_id: &'a str,
    pub manifest: &'a TransferManifest,
}

/// Asks what became of one earlier upload whose answer was lost. The identities and notebook come
/// from the authenticated session that carries it, as for an `Upload`.
pub struct ReceiptQuery<'a> {
    pub authorization: &'a Authorization,
    pub phone: PhoneId,
    pub desktop: DesktopId,
    pub notebook: NotebookId,
    pub transfer_id: &'a str,
    pub archive_bytes: u64,
    pub archive_sha256: [u8; 32],
}

/// What the backup folder holds for one transfer ID. A folder or file that cannot be checked is
/// an error instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReceiptStatus {
    /// The published ZIP has exactly the expected bytes.
    Match,
    /// Nothing was published under this ID.
    Missing,
    /// The ID is taken by something other than the expected ZIP.
    Conflict,
}

/// Points where a revocation or a file change can compete with a receipt. Tests act on them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    /// The ZIP is staged and checked. The pairing lock is free.
    Staged,
    /// Authorization is confirmed for publication. The pairing lock is held.
    Permitted,
    /// The ZIP is published. The pairing lock is still held.
    Published,
    /// The query resolved the authorized directory. The pairing lock is free.
    Located,
    /// A stored ZIP was inspected by name and is about to be opened. The pairing lock is free.
    Inspected,
    /// A stored ZIP was compared for a replay or a query. The pairing lock is free.
    Compared,
}

/// Receive a ZIP into an existing receiver-owned directory. The receipt holds the folder's
/// transfer lock from before staging until it returns, so it fails while a cleanup holds the
/// folder or if the folder cannot be locked. The caller supplies every active
/// vault root and keeps the destination and vault selection fixed during receipt. Keep the
/// destination private to this app, and authenticate the expected manifest before using a
/// network transport.
///
/// `pairing` is the one shared authority that issued the authorization. Its lock is held only
/// for short checks and for the publication itself, never while reading or hashing, so a slow
/// upload cannot delay a revocation. The upload is not read further once a change to the
/// pairing is seen between reads. A revocation that takes the lock first prevents the
/// publication. One that takes it later leaves the finished ZIP in place.
///
/// The stored pairing record is also checked at admission and again, under the lock, before
/// publishing or answering. A missing, changed or unreadable record refuses. Checks around reads
/// use memory only.
pub fn receive_backup<S: BindingStore>(
    pairing: &Mutex<Pairing<S>>,
    destination: &Path,
    active_vaults: &[PathBuf],
    upload: &Upload<'_>,
    source: impl Read,
) -> Result<Receipt, String> {
    receive(pairing, destination, active_vaults, upload, source, |_| {})
}

fn receive<S: BindingStore>(
    pairing: &Mutex<Pairing<S>>,
    destination: &Path,
    active_vaults: &[PathBuf],
    upload: &Upload<'_>,
    source: impl Read,
    step: impl Fn(Step),
) -> Result<Receipt, String> {
    let Upload {
        authorization,
        transfer_id,
        manifest,
        ..
    } = *upload;
    let (destination, target) = locate(
        pairing,
        authorization,
        (upload.phone, upload.desktop, upload.notebook),
        transfer_id,
        destination,
        active_vaults,
    )?;
    let (expected, uncompressed_bytes) = check_manifest(manifest)?;
    // Declared before the staging, so the staging is gone before the folder is released.
    let _transfer = coordination::lock_for_transfer(&destination)?;
    let mut staging = staging::create(&destination)?;
    let part = &mut staging.part;

    let source = Authorized {
        pairing,
        authorization,
        source,
    };
    let digest = stream_digest(source, manifest.archive_bytes, part.as_file_mut());
    // Once the authorization is stale, the only answer is the refusal.
    drop(lock_stored(pairing, authorization)?);
    let digest = digest?;
    if digest != manifest.archive_sha256 {
        return Err("Backup archive does not match the expected digest.".into());
    }
    let file = part.as_file_mut();
    check_zip(file, expected)?;
    file.sync_all()
        .map_err(|_| "Cannot make the staged backup durable.")?;
    step(Step::Staged);

    let published = {
        let _current = lock_stored(pairing, authorization)?;
        step(Step::Permitted);
        match staging.part.persist_noclobber(&target) {
            Ok(_) => {
                step(Step::Published);
                true
            }
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => false,
            Err(_) => return Err("Cannot publish the staged backup.".into()),
        }
    };
    if published {
        sync_directory(&destination)?;
    } else {
        // The published ZIP itself is the durable receipt record. A crash after publish
        // requires no sidecar repair. Never replace a prior ZIP, even on simultaneous retries.
        let replay = match compare_stored(&target, manifest.archive_bytes, digest, &step) {
            Ok(ReceiptStatus::Match) => sync_directory(&destination),
            _ => Err("This backup ID already belongs to a different receipt.".into()),
        };
        step(Step::Compared);
        // Hashing the prior ZIP took time without the lock. Say nothing about it, not even
        // that the ID conflicts, unless the phone is still paired.
        drop(lock_stored(pairing, authorization)?);
        replay?;
    }
    Ok(Receipt {
        transfer_id: transfer_id.into(),
        path: target,
        archive_sha256: digest,
        files: manifest.files.len(),
        uncompressed_bytes,
    })
}

/// Report what an earlier upload left in the backup folder, without another upload. The folder
/// rules of `receive_backup` apply. Nothing is written. `Match` means that the stored bytes were
/// read and verified now, and that the ZIP is as durable as after a receipt.
///
/// The pairing lock is not held while reading or hashing. A revocation during that time wins, and
/// the phone then learns nothing about the ZIP.
pub fn query_receipt<S: BindingStore>(
    pairing: &Mutex<Pairing<S>>,
    destination: &Path,
    active_vaults: &[PathBuf],
    query: &ReceiptQuery<'_>,
) -> Result<ReceiptStatus, String> {
    look_up(pairing, destination, active_vaults, query, |_| {})
}

fn look_up<S: BindingStore>(
    pairing: &Mutex<Pairing<S>>,
    destination: &Path,
    active_vaults: &[PathBuf],
    query: &ReceiptQuery<'_>,
    step: impl Fn(Step),
) -> Result<ReceiptStatus, String> {
    let (resolved, target) = locate(
        pairing,
        query.authorization,
        (query.phone, query.desktop, query.notebook),
        query.transfer_id,
        destination,
        active_vaults,
    )?;
    if !(1..=MAX_ARCHIVE_BYTES).contains(&query.archive_bytes) {
        return Err("Backup is empty or exceeds the receipt limits.".into());
    }
    step(Step::Located);
    let status = compare_stored(&target, query.archive_bytes, query.archive_sha256, &step);
    let status = match status {
        // The receipt may have been lost because the app stopped before this step. The phone can
        // discard its copy after a match, so the ZIP must survive a power loss first.
        Ok(ReceiptStatus::Match) => sync_directory(&resolved).map(|()| ReceiptStatus::Match),
        Ok(ReceiptStatus::Missing) => {
            checked_destination(destination, active_vaults).and_then(|current| {
                if current != resolved {
                    return Err("Backup destination changed during lookup.".into());
                }
                Ok(ReceiptStatus::Missing)
            })
        }
        other => other,
    };
    step(Step::Compared);
    // Any answer, even an error, describes this phone's files.
    drop(lock_stored(pairing, query.authorization)?);
    status
}

/// Settle who is asking before any answer can depend on the folder or its contents, then return
/// the resolved folder and the one path where this owner's ZIP for the transfer ID belongs.
fn locate<S: BindingStore>(
    pairing: &Mutex<Pairing<S>>,
    authorization: &Authorization,
    peer: (PhoneId, DesktopId, NotebookId),
    transfer_id: &str,
    destination: &Path,
    active_vaults: &[PathBuf],
) -> Result<(PathBuf, PathBuf), String> {
    let binding = authorization.binding();
    if peer != (binding.phone, binding.desktop, binding.notebook) {
        return Err(refused());
    }
    drop(lock_stored(pairing, authorization)?);
    if transfer_id.len() != 32
        || !transfer_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("Invalid backup transfer ID.".into());
    }
    let destination = checked_destination(destination, active_vaults)?;
    if DestinationId::for_folder(&destination) != binding.destination {
        return Err(refused());
    }
    let target = destination.join(format!("phone-{}-{transfer_id}.zip", binding.owner_tag()));
    Ok((destination, target))
}

/// The same answer for every refusal, so a peer cannot tell the reasons apart.
fn refused() -> String {
    PairingError::Refused.to_string()
}

/// Lock the authority and keep it locked while the authorization must stay valid. A panic while
/// it was locked may have left a revocation half done, so that also refuses.
fn lock_current<'a, S: BindingStore>(
    pairing: &'a Mutex<Pairing<S>>,
    authorization: &Authorization,
) -> Result<MutexGuard<'a, Pairing<S>>, String> {
    let pairing = pairing.lock().map_err(|_| refused())?;
    if !pairing.is_current(authorization) {
        return Err(refused());
    }
    Ok(pairing)
}

/// [`lock_current`] plus a check of the stored record, for admitting a request and for the last
/// check before publishing or answering.
fn lock_stored<'a, S: BindingStore>(
    pairing: &'a Mutex<Pairing<S>>,
    authorization: &Authorization,
) -> Result<MutexGuard<'a, Pairing<S>>, String> {
    let mut pairing = lock_current(pairing, authorization)?;
    if !pairing.confirm_stored(authorization) {
        return Err(refused());
    }
    Ok(pairing)
}

fn sync_directory(_folder: &Path) -> Result<(), String> {
    #[cfg(unix)]
    File::open(_folder)
        .and_then(|folder| folder.sync_all())
        .map_err(|_| "Cannot make the backup directory durable.")?;
    Ok(())
}

fn checked_destination(destination: &Path, active_vaults: &[PathBuf]) -> Result<PathBuf, String> {
    let metadata =
        fs::symlink_metadata(destination).map_err(|_| "Backup destination is unavailable.")?;
    if !metadata.is_dir() || is_link_metadata(&metadata) {
        return Err("Choose a private backup directory without links.".into());
    }
    let destination = destination
        .canonicalize()
        .map_err(|_| "Cannot resolve the backup directory.")?;
    for vault in active_vaults {
        let vault = vault
            .canonicalize()
            .map_err(|_| "Cannot verify active vault isolation.")?;
        if destination.starts_with(&vault) || vault.starts_with(&destination) {
            return Err("The backup directory must be separate from active vaults.".into());
        }
    }
    Ok(destination)
}

/// Compare the ZIP stored at `target` with the expected bytes. Only a name that does not exist is
/// `Missing`. A link, a directory or other contents are a `Conflict`.
fn compare_stored(
    target: &Path,
    archive_bytes: u64,
    archive_sha256: [u8; 32],
    step: impl Fn(Step),
) -> Result<ReceiptStatus, String> {
    let unreadable = "Cannot check the stored backup.";
    let named = match fs::symlink_metadata(target) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(ReceiptStatus::Missing),
        result => result.map_err(|_| unreadable)?,
    };
    if !named.is_file() || is_link_metadata(&named) {
        return Ok(ReceiptStatus::Conflict);
    }
    step(Step::Inspected);
    let file = open_inspected(target, &named).map_err(|_| unreadable)?;
    if file.metadata().map_err(|_| unreadable)?.len() != archive_bytes {
        return Ok(ReceiptStatus::Conflict);
    }
    let digest = stream_digest(file, archive_bytes, io::sink()).map_err(|_| unreadable)?;
    Ok(if digest == archive_sha256 {
        ReceiptStatus::Match
    } else {
        ReceiptStatus::Conflict
    })
}

/// Open the inspected file without following a link at the final component. The destination
/// and its parents must be trusted. Hard links to regular files are treated as regular files
/// and their bytes are verified.
fn open_inspected(target: &Path, named: &fs::Metadata) -> io::Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open a link itself instead of its target. The check below then refuses it.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(target)?;
    let opened = file.metadata()?;
    // Reject replacement even when the newly opened Unix file is also a regular file.
    #[cfg(unix)]
    let same = {
        use std::os::unix::fs::MetadataExt;
        (opened.dev(), opened.ino()) == (named.dev(), named.ino())
    };
    #[cfg(not(unix))]
    let same = opened.file_type() == named.file_type();
    if !same || !opened.is_file() || is_link_metadata(&opened) {
        return Err(io::Error::other("the stored backup was replaced"));
    }
    Ok(file)
}

/// Upload input that is checked around every read, including retries of an interrupted one.
/// The pairing lock is held for the checks only, never while the source is read, so a read that
/// is already blocked has to return before a change can stop the upload.
struct Authorized<'a, S, R> {
    pairing: &'a Mutex<Pairing<S>>,
    authorization: &'a Authorization,
    source: R,
}

impl<S: BindingStore, R: Read> Read for Authorized<'_, S, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        // Not `Interrupted`, which would be retried.
        let check = || {
            lock_current(self.pairing, self.authorization)
                .map(drop)
                .map_err(io::Error::other)
        };
        check()?;
        let result = self.source.read(buffer);
        check()?;
        result
    }
}

/// Hash the exact streamed bytes. Read at most one byte past the declared limit to distinguish
/// a short stream from a long one without buffering the ZIP or its entries in memory.
fn stream_digest(
    mut source: impl Read,
    size: u64,
    mut output: impl Write,
) -> Result<[u8; 32], String> {
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut remaining = size;
    loop {
        let limit = buffer.len().min((remaining + 1) as usize);
        let count = match source.read(&mut buffer[..limit]) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            result => result.map_err(|_| "Cannot read backup contents.")?,
        };
        if count == 0 {
            break;
        }
        if count as u64 > remaining {
            return Err("Backup data exceeds its declared size.".into());
        }
        remaining -= count as u64;
        digest.update(&buffer[..count]);
        output
            .write_all(&buffer[..count])
            .map_err(|_| "Cannot write private backup staging.")?;
    }
    if remaining != 0 {
        return Err("Backup data ended before its declared size.".into());
    }
    Ok(digest.finalize().into())
}

fn check_manifest(
    manifest: &TransferManifest,
) -> Result<(HashMap<&str, &ManifestFile>, u64), String> {
    if manifest.archive_bytes == 0
        || manifest.archive_bytes > MAX_ARCHIVE_BYTES
        || manifest.files.is_empty()
        || manifest.files.len() > MAX_ENTRIES
    {
        return Err("Backup is empty or exceeds the receipt limits.".into());
    }
    let mut paths = HashMap::new();
    let mut expected = HashMap::new();
    let mut total = 0u64;
    for file in &manifest.files {
        total = total
            .checked_add(file.uncompressed_bytes)
            .filter(|bytes| *bytes <= MAX_UNCOMPRESSED_BYTES)
            .ok_or("Backup exceeds the uncompressed size limit.")?;
        check_path(&file.path, &mut paths)?;
        expected.insert(file.path.as_str(), file);
    }
    Ok((expected, total))
}

struct PathNode<'a> {
    name: &'a str,
    children: Option<HashMap<String, PathNode<'a>>>,
}

fn check_path<'a>(
    path: &'a str,
    mut children: &mut HashMap<String, PathNode<'a>>,
) -> Result<(), String> {
    let invalid = "Backup contains a path that cannot be restored.";
    if path.len() > MAX_PATH_BYTES || path.split('/').count() > MAX_SEGMENTS {
        return Err(invalid.into());
    }
    let mut segments = path.split('/').peekable();
    while let Some(segment) = segments.next() {
        let stem = segment
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        let reserved_device = matches!(stem.as_str(), "CONIN$" | "CONOUT$")
            || ["COM", "LPT"]
                .iter()
                .any(|prefix| matches!(stem.strip_prefix(prefix), Some("¹" | "²" | "³")));
        if segment.len() > 255
            || segment.trim_start() != segment
            || segment.eq_ignore_ascii_case("__MACOSX")
            || reserved_device
            || validate_entry_name(segment).is_err()
        {
            return Err(invalid.into());
        }
        let key = segment
            .chars()
            .nfd()
            .default_case_fold()
            .nfd()
            .collect::<String>();
        let folder = segments.peek().is_some();
        let collision = "Backup paths collide on a supported filesystem.";
        let node = match children.entry(key) {
            Entry::Vacant(entry) => entry.insert(PathNode {
                name: segment,
                children: folder.then(HashMap::new),
            }),
            Entry::Occupied(entry) => {
                let node = entry.into_mut();
                if node.name != segment || !folder {
                    return Err(collision.into());
                }
                node
            }
        };
        if !folder {
            return Ok(());
        }
        children = node.children.as_mut().ok_or(collision)?;
    }
    Ok(())
}

fn check_zip_index(
    file: &mut (impl Read + Seek),
    expected_count: usize,
    max_index_bytes: u64,
) -> Result<(), String> {
    let invalid = "Backup ZIP has an invalid index.";
    let file_end = file.seek(SeekFrom::End(0)).map_err(|_| invalid)?;
    let tail_start = file_end.saturating_sub((ZIP_END_BYTES + usize::from(u16::MAX)) as u64);
    let mut tail = vec![0; (file_end - tail_start) as usize];
    file.seek(SeekFrom::Start(tail_start))
        .map_err(|_| invalid)?;
    file.read_exact(&mut tail).map_err(|_| invalid)?;

    // The phone writes a single-disk ZIP32 with a contiguous index and no bytes after
    // the comment. Check the last footer candidate the ZIP reader could parse, including
    // any candidate inside a comment, before trusting its count or offsets.
    let (end_index, end) = tail
        .windows(ZIP_END_BYTES)
        .enumerate()
        .rev()
        .find(|(index, end)| {
            end.starts_with(b"PK\x05\x06")
                && index + ZIP_END_BYTES + usize::from(zip_u16(end, 20)) <= tail.len()
        })
        .ok_or(invalid)?;
    let count = usize::from(zip_u16(end, 10));
    let size = u64::from(zip_u32(end, 12));
    let start = u64::from(zip_u32(end, 16));
    let index_end = tail_start + end_index as u64;
    if end_index + ZIP_END_BYTES + usize::from(zip_u16(end, 20)) != tail.len()
        || end[4..8] != [0; 4]
        || usize::from(zip_u16(end, 8)) != count
        || start + size != index_end
    {
        return Err(invalid.into());
    }
    if count > MAX_ENTRIES || size > max_index_bytes {
        return Err("Backup ZIP exceeds the index limits.".into());
    }
    if count == 0 || count != expected_count {
        return Err("Backup ZIP file count does not match the manifest.".into());
    }

    // A fixed-header walk proves the sizes of all entries before the ZIP reader can
    // allocate their variable fields. The byte budget applies to the whole directory.
    let mut offset = start;
    let mut optional_bytes = 0;
    for _ in 0..count {
        let mut header = [0; ZIP_ENTRY_BYTES];
        if offset + ZIP_ENTRY_BYTES as u64 > index_end {
            return Err(invalid.into());
        }
        file.seek(SeekFrom::Start(offset)).map_err(|_| invalid)?;
        file.read_exact(&mut header).map_err(|_| invalid)?;
        let name = usize::from(zip_u16(&header, 28));
        let extra = u64::from(zip_u16(&header, 30));
        let comment = u64::from(zip_u16(&header, 32));
        if !header.starts_with(b"PK\x01\x02") || name == 0 || name > MAX_PATH_BYTES {
            return Err(invalid.into());
        }
        optional_bytes += extra + comment;
        if optional_bytes > MAX_ZIP_OPTIONAL_BYTES {
            return Err("Backup ZIP exceeds the index limits.".into());
        }
        offset += ZIP_ENTRY_BYTES as u64 + name as u64 + extra + comment;
    }
    if offset != index_end {
        return Err(invalid.into());
    }
    Ok(())
}

fn zip_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn zip_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..][..4].try_into().unwrap())
}

fn check_zip(file: &mut File, mut expected: HashMap<&str, &ManifestFile>) -> Result<(), String> {
    check_zip_index(file, expected.len(), MAX_ZIP_INDEX_BYTES)?;
    // For the checked footer, require the checked directory offset. It abuts the
    // footer, so zip 9.1.3 does not fall back to other candidates on a parse error.
    let config = zip::read::Config {
        archive_offset: zip::read::ArchiveOffset::Known(0),
    };
    let mut archive =
        zip::ZipArchive::with_config(config, file).map_err(|_| "Backup is not a readable ZIP.")?;
    if archive.len() != expected.len() {
        return Err("Backup ZIP file count does not match the manifest.".into());
    }
    archive
        .validate_header_consistency()
        .map_err(|_| "Backup ZIP headers are inconsistent.")?;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| "Cannot read a backup ZIP entry.")?;
        if !entry.is_file()
            || entry
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000))
        {
            return Err("Backup ZIP contains a link, directory, or special entry.".into());
        }
        let name =
            std::str::from_utf8(entry.name_raw()).map_err(|_| "Backup ZIP path is not UTF-8.")?;
        if entry.name().map_err(|_| "Cannot decode backup ZIP path.")? != name {
            return Err("Backup ZIP path metadata is inconsistent.".into());
        }
        let file = expected
            .remove(name)
            .ok_or("Backup ZIP path does not match the manifest.")?;
        if entry.size() != file.uncompressed_bytes
            || stream_digest(entry, file.uncompressed_bytes, io::sink())? != file.sha256
        {
            return Err("Backup ZIP file does not match its declared size or digest.".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::pairing::{
        Binding, SaveError, SessionId, Side, SqliteBindingStore, StoreError, Token,
    };
    use super::*;
    use std::cell::Cell;
    use std::io::{Cursor, Write};
    use std::sync::{mpsc, TryLockError};
    use std::time::Duration;
    use zip::write::{FullFileOptions, SimpleFileOptions};

    mod processes;
    mod recovery;

    #[derive(Default)]
    struct MemoryStore {
        records: HashMap<PhoneId, Binding>,
        fail_remove: bool,
        unavailable: bool,
        finds: Cell<usize>,
    }

    impl BindingStore for MemoryStore {
        fn check_available(&self) -> Result<(), StoreError> {
            Ok(())
        }
        fn find(&self, phone: PhoneId) -> Result<Option<Binding>, StoreError> {
            self.finds.set(self.finds.get() + 1);
            if self.unavailable {
                return Err(StoreError);
            }
            Ok(self.records.get(&phone).copied())
        }
        fn save(&mut self, binding: Binding) -> Result<(), SaveError> {
            self.records.insert(binding.phone, binding);
            Ok(())
        }
        fn remove(&mut self, phone: PhoneId) -> Result<(), StoreError> {
            if self.fail_remove {
                return Err(StoreError);
            }
            self.records.remove(&phone);
            Ok(())
        }
    }

    type Authority = Mutex<Pairing<MemoryStore>>;

    fn binding(folder: &Path) -> Binding {
        Binding {
            phone: PhoneId::new([1; 32]),
            desktop: DesktopId::new([2; 32]),
            notebook: NotebookId::new([3; 32]),
            // A missing folder has no canonical path. The receiver refuses it by itself.
            destination: DestinationId::for_folder(
                &folder.canonicalize().unwrap_or_else(|_| folder.into()),
            ),
        }
    }

    fn authority() -> Authority {
        Mutex::new(Pairing::new(MemoryStore::default()))
    }

    /// Pair through the real invitation and both confirmations.
    fn pair<S: BindingStore>(pairing: &Mutex<Pairing<S>>, binding: Binding) -> Authorization {
        let mut pairing = pairing.lock().unwrap();
        let (token, now) = (Token::from_secret(b"secret"), Duration::ZERO);
        pairing
            .invite(token, binding.desktop, binding.destination, now)
            .unwrap();
        let session = SessionId::new([4; 32]);
        let claim = pairing
            .claim(
                token,
                session,
                binding.desktop,
                binding.phone,
                binding.notebook,
                now,
            )
            .unwrap();
        pairing.confirm(Side::Phone, &claim, now).unwrap();
        pairing.confirm(Side::Desktop, &claim, now).unwrap();
        pairing.authorize(binding).unwrap()
    }

    fn upload<'a>(
        authorization: &'a Authorization,
        transfer_id: &'a str,
        manifest: &'a TransferManifest,
    ) -> Upload<'a> {
        let binding = *authorization.binding();
        Upload {
            authorization,
            phone: binding.phone,
            desktop: binding.desktop,
            notebook: binding.notebook,
            transfer_id,
            manifest,
        }
    }

    /// One upload from a phone that is paired with exactly this folder.
    fn receive_backup(
        destination: &Path,
        active_vaults: &[PathBuf],
        transfer_id: &str,
        manifest: &TransferManifest,
        source: impl Read,
    ) -> Result<Receipt, String> {
        let pairing = authority();
        let authorization = pair(&pairing, binding(destination));
        let upload = upload(&authorization, transfer_id, manifest);
        super::receive_backup(&pairing, destination, active_vaults, &upload, source)
    }

    fn zip_name(binding: &Binding, transfer_id: &str) -> String {
        format!("phone-{}-{transfer_id}.zip", binding.owner_tag())
    }

    /// Everything in the folder except the lock file that stays there.
    fn names(folder: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name != ".receive.lock")
            .collect();
        names.sort();
        names
    }

    /// Input that must never be read.
    struct Untouched;

    impl Read for Untouched {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            panic!("the receiver read input before refusing")
        }
    }

    /// Yields the ZIP, and runs the action once when half of it was read.
    struct Halfway<'a, F: FnMut()> {
        zip: &'a [u8],
        read: usize,
        action: F,
    }

    impl<F: FnMut()> Read for Halfway<'_, F> {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let half = self.zip.len() / 2;
            if self.read == half {
                (self.action)();
            }
            let end = if self.read < half {
                half
            } else {
                self.zip.len()
            };
            let count = (&self.zip[self.read..end]).read(buffer)?;
            self.read += count;
            Ok(count)
        }
    }

    /// Every way an authorization ends.
    fn endings() -> [fn(&Authority, Binding); 3] {
        [
            |pairing, bound| pairing.lock().unwrap().revoke(bound.phone).unwrap(),
            // The record stays behind, but this process no longer trusts the phone.
            |pairing, bound| {
                let mut pairing = pairing.lock().unwrap();
                pairing.store_mut().fail_remove = true;
                assert_eq!(pairing.revoke(bound.phone), Err(PairingError::Storage));
            },
            // Pairing again, even with the same values, ends earlier work.
            |pairing, bound| {
                pair(pairing, bound);
            },
        ]
    }

    /// Input whose every read is scripted by a test.
    struct FromFn<F>(F);

    impl<F: FnMut(&mut [u8]) -> io::Result<usize>> Read for FromFn<F> {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            (self.0)(buffer)
        }
    }

    fn is_free(pairing: &Authority) -> bool {
        !matches!(pairing.try_lock(), Err(TryLockError::WouldBlock))
    }

    fn fixture(entries: &[(&str, &[u8])]) -> (Vec<u8>, TransferManifest) {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .set_comment("Jotter private notebook snapshot v1")
            .unwrap();
        let files = entries
            .iter()
            .map(|(path, contents)| {
                writer
                    .start_file(
                        *path,
                        SimpleFileOptions::default()
                            .compression_method(zip::CompressionMethod::Deflated)
                            .unix_permissions(0o644),
                    )
                    .unwrap();
                writer.write_all(contents).unwrap();
                ManifestFile {
                    path: (*path).into(),
                    uncompressed_bytes: contents.len() as u64,
                    sha256: Sha256::digest(contents).into(),
                }
            })
            .collect();
        let bytes = writer.finish().unwrap().into_inner();
        let manifest = TransferManifest {
            archive_bytes: bytes.len() as u64,
            archive_sha256: Sha256::digest(&bytes).into(),
            files,
        };
        (bytes, manifest)
    }

    #[test]
    fn publishes_mobile_zip_and_replays_exact_receipt() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Café/日本.md", b""), ("Café/assets/clip.bin", b"abc")]);
        let receipt = receive_backup(
            dest.path(),
            &[],
            "0123456789abcdef0123456789abcdef",
            &manifest,
            zip.as_slice(),
        )
        .unwrap();
        assert_eq!(std::fs::read(&receipt.path).unwrap(), zip);
        assert_eq!(receipt.files, 2);
        assert_eq!(receipt.uncompressed_bytes, 3);
        let replay = receive_backup(
            dest.path(),
            &[],
            "0123456789abcdef0123456789abcdef",
            &manifest,
            zip.as_slice(),
        )
        .unwrap();
        assert_eq!(replay, receipt);
        assert_eq!(names(dest.path()).len(), 1);
    }

    const ID: &str = "0123456789abcdef0123456789abcdef";
    const OTHER: &str = "1123456789abcdef0123456789abcdef";

    #[test]
    fn invalid_paths_and_colliding_folders_never_publish() {
        let dest = tempfile::tempdir().unwrap();
        for entries in [
            vec![("../secret.md", b"x".as_slice())],
            vec![("A\\B.md", b"x".as_slice())],
            vec![("C:/escape.md", b"x".as_slice())],
            vec![("CON.md", b"x".as_slice())],
            vec![("CONOUT$.md", b"x".as_slice())],
            vec![("COM¹.md", b"x".as_slice())],
            vec![("A.md", b"x".as_slice()), ("a.md", b"y".as_slice())],
            vec![
                ("Café/One.md", b"x".as_slice()),
                ("Cafe\u{301}/Two.md", b"y".as_slice()),
            ],
            vec![
                ("Straße/One.md", b"x".as_slice()),
                ("STRASSE/Two.md", b"y".as_slice()),
            ],
            vec![
                ("Parent", b"x".as_slice()),
                ("Parent/Child.md", b"y".as_slice()),
            ],
        ] {
            let (zip, manifest) = fixture(&entries);
            assert!(receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).is_err());
            assert_eq!(names(dest.path()).len(), 0);
        }
    }

    #[test]
    fn invalid_zip_and_untrusted_entry_metadata_never_publish() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, mut manifest) = fixture(&[("Note.md", b"saved")]);
        manifest.files[0].sha256 = Sha256::digest(b"wrong").into();
        assert!(receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).is_err());
        manifest.files[0].sha256 = Sha256::digest(b"saved").into();
        manifest.files[0].uncompressed_bytes = 4;
        assert!(receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).is_err());
        manifest.files[0].uncompressed_bytes = 5;
        let malformed = b"not a ZIP";
        manifest.archive_bytes = malformed.len() as u64;
        manifest.archive_sha256 = Sha256::digest(malformed).into();
        assert!(receive_backup(dest.path(), &[], ID, &manifest, malformed.as_slice()).is_err());

        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .add_symlink("Note.md", "other.md", SimpleFileOptions::default())
            .unwrap();
        let symlink = writer.finish().unwrap().into_inner();
        manifest.archive_bytes = symlink.len() as u64;
        manifest.archive_sha256 = Sha256::digest(&symlink).into();
        assert!(
            receive_backup(dest.path(), &[], ID, &manifest, symlink.as_slice())
                .unwrap_err()
                .contains("special entry")
        );
        assert_eq!(names(dest.path()).len(), 0);
    }

    #[test]
    fn interrupted_stream_and_conflicting_replay_keep_prior_zip() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let receipt = receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
        let truncated = &zip[..zip.len() - 3];
        assert!(receive_backup(dest.path(), &[], OTHER, &manifest, truncated).is_err());
        let (different, changed) = fixture(&[("Note.md", b"changed")]);
        assert!(
            receive_backup(dest.path(), &[], ID, &changed, different.as_slice())
                .unwrap_err()
                .contains("different receipt")
        );
        assert_eq!(fs::read(receipt.path).unwrap(), zip);
        assert_eq!(names(dest.path()).len(), 1);
    }

    #[test]
    fn concurrent_receipts_converge_and_failed_publish_leaves_no_staging() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        std::thread::scope(|scope| {
            let receive = || receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice());
            let first = scope.spawn(receive);
            let second = scope.spawn(receive);
            assert_eq!(
                first.join().unwrap().unwrap(),
                second.join().unwrap().unwrap()
            );
        });
        // A directory occupying the destination simulates a publication failure after fsync.
        let unavailable = dest.path().join(zip_name(&binding(dest.path()), OTHER));
        fs::create_dir(&unavailable).unwrap();
        assert!(receive_backup(dest.path(), &[], OTHER, &manifest, zip.as_slice()).is_err());
        assert!(unavailable.is_dir());
        assert_eq!(
            fs::read(dest.path().join(zip_name(&binding(dest.path()), ID))).unwrap(),
            zip
        );
        assert_eq!(names(dest.path()).len(), 2);
    }

    #[test]
    fn enforces_limits_before_receiving_and_rejects_empty_snapshots() {
        let dest = tempfile::tempdir().unwrap();
        let (empty, manifest) = fixture(&[]);
        assert!(receive_backup(dest.path(), &[], ID, &manifest, empty.as_slice()).is_err());
        let (_, mut manifest) = fixture(&[("Note.md", b"x")]);
        manifest.files[0].uncompressed_bytes = MAX_UNCOMPRESSED_BYTES + 1;
        assert!(receive_backup(dest.path(), &[], ID, &manifest, io::empty()).is_err());
        manifest.files[0].uncompressed_bytes = 0;
        manifest.archive_bytes = MAX_ARCHIVE_BYTES + 1;
        assert!(receive_backup(dest.path(), &[], ID, &manifest, io::empty()).is_err());
        manifest.archive_bytes = 1;
        manifest
            .files
            .resize_with(MAX_ENTRIES + 1, || ManifestFile {
                path: "Note.md".into(),
                uncompressed_bytes: 0,
                sha256: [0; 32],
            });
        assert!(receive_backup(dest.path(), &[], ID, &manifest, io::empty()).is_err());
        assert_eq!(names(dest.path()).len(), 0);
    }

    #[test]
    fn rejects_overlapping_or_aliased_destinations() {
        let root = tempfile::tempdir().unwrap();
        let vault = root.path().join("vault");
        let nested = vault.join("backups");
        fs::create_dir_all(&nested).unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"x")]);
        for destination in [root.path(), vault.as_path(), nested.as_path()] {
            assert!(receive_backup(
                destination,
                std::slice::from_ref(&vault),
                ID,
                &manifest,
                zip.as_slice()
            )
            .is_err());
        }
        #[cfg(unix)]
        {
            let alias = root.path().join("alias");
            std::os::unix::fs::symlink(&vault, &alias).unwrap();
            assert!(receive_backup(
                &alias.join("backups"),
                &[vault],
                ID,
                &manifest,
                zip.as_slice()
            )
            .is_err());
        }
        assert_eq!(names(&nested).len(), 0);
    }

    /// Receives into an empty folder that must stay empty, and returns the refusal.
    fn refusal(id: &str, manifest: &TransferManifest, zip: &[u8]) -> String {
        let dest = tempfile::tempdir().unwrap();
        let error = receive_backup(dest.path(), &[], id, manifest, zip).unwrap_err();
        assert_eq!(names(dest.path()).len(), 0);
        error
    }

    fn describe_archive(manifest: &mut TransferManifest, zip: &[u8]) {
        manifest.archive_bytes = zip.len() as u64;
        manifest.archive_sha256 = Sha256::digest(zip).into();
    }

    #[test]
    fn refuses_transfer_ids_that_are_not_32_lowercase_hex_digits() {
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        for id in [
            "",
            "0123456789abcdef",
            "0123456789ABCDEF0123456789ABCDEF",
            "0123456789abcdef0123456789abcdeg",
            "../../../../../../../../../escape",
        ] {
            assert!(refusal(id, &manifest, &zip).contains("transfer ID"), "{id}");
        }
    }

    #[test]
    fn refuses_archive_bytes_that_differ_from_the_manifest() {
        let (zip, mut manifest) = fixture(&[("Note.md", b"saved")]);
        assert!(refusal(ID, &manifest, &zip[..zip.len() - 1]).contains("ended before"));
        let mut longer = zip.clone();
        longer.push(0);
        assert!(refusal(ID, &manifest, &longer).contains("exceeds its declared size"));
        manifest.archive_sha256[0] ^= 1;
        assert!(refusal(ID, &manifest, &zip).contains("expected digest"));
    }

    #[test]
    fn refuses_a_replay_whose_stored_zip_was_changed() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let receipt = receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
        // Same length, so only the digest can tell.
        let mut changed = zip.clone();
        changed[0] ^= 1;
        fs::write(&receipt.path, &changed).unwrap();
        assert!(
            receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice())
                .unwrap_err()
                .contains("different receipt")
        );
        assert_eq!(fs::read(&receipt.path).unwrap(), changed);
    }

    #[test]
    fn each_size_and_count_limit_applies_on_its_own() {
        let (_, mut manifest) = fixture(&[("A.md", b""), ("B.md", b"")]);
        manifest.files[0].uncompressed_bytes = MAX_UNCOMPRESSED_BYTES;
        manifest.files[1].uncompressed_bytes = 1;
        assert!(refusal(ID, &manifest, &[]).contains("uncompressed size limit"));
        manifest.files[1].uncompressed_bytes = 0;
        assert!(check_manifest(&manifest).is_ok());

        manifest.archive_bytes = MAX_ARCHIVE_BYTES;
        assert!(check_manifest(&manifest).is_ok());
        manifest.archive_bytes += 1;
        assert!(refusal(ID, &manifest, &[]).contains("receipt limits"));

        manifest.archive_bytes = 1;
        manifest.files = (0..MAX_ENTRIES)
            .map(|index| ManifestFile {
                path: format!("{index}.md"),
                uncompressed_bytes: 0,
                sha256: [0; 32],
            })
            .collect();
        assert!(check_manifest(&manifest).is_ok());
        manifest.files.push(ManifestFile {
            path: "extra.md".into(),
            uncompressed_bytes: 0,
            sha256: [0; 32],
        });
        assert!(refusal(ID, &manifest, &[]).contains("receipt limits"));
    }

    #[test]
    fn refuses_long_deep_and_unrestorable_paths() {
        let check = |path: &str| check_path(path, &mut HashMap::new());
        let deep = |folders: usize| format!("{}n.md", "d/".repeat(folders));
        assert!(check(&deep(MAX_SEGMENTS - 1)).is_ok());
        assert!(check(&deep(MAX_SEGMENTS)).is_err());
        assert!(check(&"s".repeat(255)).is_ok());
        assert!(check(&"s".repeat(256)).is_err());
        let long = |last: usize| {
            format!(
                "{}{}",
                format!("{}/", "s".repeat(255)).repeat(15),
                "s".repeat(last)
            )
        };
        assert!(check(&format!("{}/n", long(254))).is_ok());
        assert!(check(&format!("{}/n", long(255))).is_err());
        for path in [" Note.md", "__MACOSX/Note.md", "__macosx/Note.md"] {
            assert!(check(path).is_err(), "{path}");
        }
    }

    #[test]
    fn refuses_zip_entries_that_do_not_match_the_manifest_one_to_one() {
        let (_, mut manifest) = fixture(&[("Note.md", b"saved"), ("Missing.md", b"")]);
        let (zip, _) = fixture(&[("Note.md", b"saved")]);
        describe_archive(&mut manifest, &zip);
        assert!(refusal(ID, &manifest, &zip).contains("file count"));

        let (zip, mut manifest) = fixture(&[("Note.md", b"saved")]);
        manifest.files.push(ManifestFile {
            path: "Note.md".into(),
            uncompressed_bytes: 5,
            sha256: Sha256::digest(b"saved").into(),
        });
        assert!(refusal(ID, &manifest, &zip).contains("collide"));
    }

    #[test]
    fn refuses_data_after_the_zip_footer_and_cleans_up_staging() {
        let dest = tempfile::tempdir().unwrap();
        let (mut zip, mut manifest) = fixture(&[("Note.md", b"saved")]);
        zip.extend_from_slice(b"trailing data");
        describe_archive(&mut manifest, &zip);
        assert!(receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).is_err());
        assert_eq!(names(dest.path()).len(), 0);
    }

    #[test]
    fn zip_index_byte_limit_is_inclusive_and_checked_before_walking_headers() {
        let (mut zip, _) = fixture(&[("Note.md", b"saved")]);
        // One 46-byte central header, a 7-byte name, and no extra bytes.
        assert!(check_zip_index(&mut Cursor::new(&zip), 1, 53).is_ok());
        let central = zip.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        zip[central] = 0;
        let mut input = Cursor::new(&zip);
        let error = check_zip_index(&mut input, 1, 52).unwrap_err();
        assert!(error.contains("index limits"));
        assert_eq!(input.position(), zip.len() as u64);
        assert!(check_zip_index(&mut input, 1, 53)
            .unwrap_err()
            .contains("invalid index"));
    }

    #[test]
    fn refuses_malformed_index_and_competing_footer_before_publishing() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, mut manifest) = fixture(&[("Note.md", b"saved")]);
        let central = zip.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        let end = zip.windows(4).rposition(|w| w == b"PK\x05\x06").unwrap();

        let mut wrong_length = zip.clone();
        wrong_length[central + 30..central + 32].copy_from_slice(&8u16.to_le_bytes());
        let mut undercount = zip.clone();
        undercount[end + 8..end + 12].fill(0);
        let mut too_many = zip.clone();
        too_many[end + 8..end + 10].copy_from_slice(&50_001u16.to_le_bytes());
        too_many[end + 10..end + 12].copy_from_slice(&50_001u16.to_le_bytes());
        let mut competing_footer = zip;
        let comment_length = zip_u16(&competing_footer, end + 20) + ZIP_END_BYTES as u16;
        competing_footer[end + 20..end + 22].copy_from_slice(&comment_length.to_le_bytes());
        competing_footer.extend_from_slice(b"PK\x05\x06");
        competing_footer.extend_from_slice(&[0; 18]);

        for rejected in [wrong_length, undercount, too_many, competing_footer] {
            describe_archive(&mut manifest, &rejected);
            assert!(receive_backup(dest.path(), &[], ID, &manifest, rejected.as_slice()).is_err());
            assert_eq!(names(dest.path()).len(), 0);
        }
    }

    #[test]
    fn index_check_alone_refuses_each_unsafe_layout() {
        let check = |zip: &[u8], count| check_zip_index(&mut Cursor::new(zip), count, 1024);
        let (zip, _) = fixture(&[("Note.md", b"saved")]);
        let central = zip.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        let end = zip.windows(4).rposition(|w| w == b"PK\x05\x06").unwrap();
        assert!(check(&zip, 1).is_ok());
        assert!(check(&zip, 2).unwrap_err().contains("does not match"));

        // The archive reader uses the last usable footer, even inside a comment.
        let mut last_footer = zip.clone();
        last_footer[end + 20] += ZIP_END_BYTES as u8;
        last_footer.extend_from_slice(b"PK\x05\x06");
        last_footer.extend_from_slice(&[0; 18]);
        // It skips a footer whose own comment runs past the end of the file.
        let mut unusable_footer = last_footer.clone();
        *unusable_footer.last_mut().unwrap() = 1;
        assert!(check(&unusable_footer, 1).is_ok());

        let edit = |offset: usize, value: u8| {
            let mut zip = zip.clone();
            zip[offset] = value;
            zip
        };
        // Count the name's 7 bytes as a comment, so only the empty name is wrong.
        let mut empty_name = edit(central + 28, 0);
        empty_name[central + 32] = 7;
        let mut gap_before_footer = edit(end + 12, zip[end + 12] + 1);
        gap_before_footer.insert(end, 0);
        for (case, rejected) in [
            ("last footer", last_footer),
            ("second disk", edit(end + 4, 1)),
            ("index on second disk", edit(end + 6, 1)),
            ("different disk count", edit(end + 8, 2)),
            (
                "index not next to footer",
                edit(end + 12, zip[end + 12] - 1),
            ),
            ("gap before footer", gap_before_footer),
            ("empty name", empty_name),
        ] {
            let error = check(&rejected, 1).expect_err(case);
            assert!(error.contains("invalid index"), "{case}: {error}");
        }

        let mut too_many = zip.clone();
        too_many[end + 8..end + 10].copy_from_slice(&50_001u16.to_le_bytes());
        too_many[end + 10..end + 12].copy_from_slice(&50_001u16.to_le_bytes());
        let error = check(&too_many, 50_001).unwrap_err();
        assert!(error.contains("index limits"));
    }

    #[test]
    fn index_check_bounds_names_and_comments() {
        let check = |name_bytes: usize, comment_bytes: usize| {
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            for prefix in ["a", "b", "c", "d"] {
                let options =
                    FullFileOptions::default().with_file_comment("x".repeat(comment_bytes));
                let name = format!("{prefix:x<name_bytes$}");
                writer.start_file(name, options).unwrap();
            }
            let mut zip = writer.finish().unwrap();
            check_zip_index(&mut zip, 4, MAX_ZIP_INDEX_BYTES)
        };
        // Four comments of 65,535 bytes stay just below the shared 256 KiB budget.
        assert!(check(MAX_PATH_BYTES, 65_535).is_ok());
        assert!(check(MAX_PATH_BYTES + 1, 0)
            .unwrap_err()
            .contains("invalid index"));
    }

    #[test]
    fn refuses_excessive_aggregate_optional_metadata() {
        let names = ["A.md", "B.md", "C.md", "D.md", "E.md"];
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let mut options = FullFileOptions::default();
        options
            .add_extra_field(0xf00d, vec![0; 26_500], true)
            .unwrap();
        // Neither the extra fields nor the comments alone pass the 256 KiB budget.
        let options = options.with_file_comment("x".repeat(26_500));
        for name in names {
            writer.start_file(name, options.clone()).unwrap();
        }
        let zip = writer.finish().unwrap().into_inner();
        let (_, mut manifest) = fixture(&names.map(|name| (name, b"".as_slice())));
        describe_archive(&mut manifest, &zip);
        assert!(refusal(ID, &manifest, &zip).contains("index limits"));
    }

    #[test]
    fn refuses_inconsistent_or_special_zip_headers() {
        let (zip, mut manifest) = fixture(&[("Note.md", b"saved")]);
        let central = zip.windows(4).position(|w| w == b"PK\x01\x02").unwrap();

        // The local header names another file than the central directory.
        let mut renamed = zip.clone();
        renamed[30] = b'M';
        describe_archive(&mut manifest, &renamed);
        assert!(refusal(ID, &manifest, &renamed).contains("inconsistent"));

        // Unix mode of a named pipe, in the upper half of the external attributes.
        let mut pipe = zip.clone();
        pipe[central + 5] = 3;
        pipe[central + 40..central + 42].copy_from_slice(&0o010644u16.to_le_bytes());
        describe_archive(&mut manifest, &pipe);
        assert!(refusal(ID, &manifest, &pipe).contains("special entry"));
    }

    #[test]
    fn the_folder_stays_claimed_through_publication_and_replay() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let authorization = pair(&pairing, binding(dest.path()));
        let upload = upload(&authorization, ID, &manifest);
        for expected in [
            vec![Step::Staged, Step::Permitted, Step::Published],
            vec![
                Step::Staged,
                Step::Permitted,
                Step::Inspected,
                Step::Compared,
            ],
        ] {
            let seen = std::cell::RefCell::new(Vec::new());
            receive(
                &pairing,
                dest.path(),
                &[],
                &upload,
                zip.as_slice(),
                |step| {
                    assert!(lock_for_cleanup(dest.path(), &[]).is_err(), "{step:?}");
                    seen.borrow_mut().push(step);
                },
            )
            .unwrap();
            assert_eq!(seen.into_inner(), expected);
            lock_for_cleanup(dest.path(), &[]).unwrap();
        }
    }

    #[test]
    fn lookups_and_refused_peers_leave_no_lock_file() {
        let dest = tempfile::tempdir().unwrap();
        let (_, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let asked = query(&authorization, ID, &manifest);
        assert_eq!(
            query_receipt(&pairing, dest.path(), &[], &asked),
            Ok(ReceiptStatus::Missing)
        );
        pairing.lock().unwrap().revoke(bound.phone).unwrap();
        let refused_upload = upload(&authorization, ID, &manifest);
        super::receive_backup(&pairing, dest.path(), &[], &refused_upload, Untouched).unwrap_err();
        assert_eq!(fs::read_dir(dest.path()).unwrap().count(), 0);
    }

    #[test]
    fn cleanup_follows_the_destination_rules_of_receipts() {
        let root = tempfile::tempdir().unwrap();
        let vault = root.path().join("vault");
        fs::create_dir(&vault).unwrap();
        for folder in [root.path(), vault.as_path(), &root.path().join("missing")] {
            assert!(lock_for_cleanup(folder, std::slice::from_ref(&vault)).is_err());
        }
        assert!(!root.path().join(".receive.lock").exists());
        assert!(!vault.join(".receive.lock").exists());
        let guard = lock_for_cleanup(&vault, &[]).unwrap();
        assert_eq!(guard.directory(), vault.canonicalize().unwrap());
    }

    /// Neither side may use the folder, and the upload must not be read or staged.
    #[cfg(unix)]
    fn assert_unlockable(folder: &Path) {
        let (_, manifest) = fixture(&[("Note.md", b"saved")]);
        let before = fs::read_dir(folder).unwrap().count();
        let error = receive_backup(folder, &[], ID, &manifest, Untouched).unwrap_err();
        assert!(error.contains("folder lock"), "{error}");
        assert!(lock_for_cleanup(folder, &[]).is_err());
        assert_eq!(fs::read_dir(folder).unwrap().count(), before);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_or_special_file_in_place_of_the_lock_is_refused() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        let victim = outside.path().join("victim");
        let absent = outside.path().join("absent");
        fs::write(&victim, b"unrelated").unwrap();
        for target in [&victim, &absent] {
            let dest = tempfile::tempdir().unwrap();
            symlink(target, dest.path().join(".receive.lock")).unwrap();
            assert_unlockable(dest.path());
        }
        assert_eq!(fs::read(&victim).unwrap(), b"unrelated");
        assert!(!absent.exists());

        let dest = tempfile::tempdir().unwrap();
        fs::create_dir(dest.path().join(".receive.lock")).unwrap();
        assert_unlockable(dest.path());

        let dest = tempfile::tempdir().unwrap();
        let fifo = std::ffi::CString::new(
            dest.path()
                .join(".receive.lock")
                .into_os_string()
                .into_encoded_bytes(),
        )
        .unwrap();
        // fifo is a live, NUL-terminated path in the private test directory.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_unlockable(dest.path());
    }

    #[test]
    fn an_existing_file_under_the_lock_name_is_never_rewritten() {
        let dest = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir_in(dest.path().parent().unwrap()).unwrap();
        let victim = outside.path().join("victim");
        fs::write(&victim, b"unrelated").unwrap();
        fs::hard_link(&victim, dest.path().join(".receive.lock")).unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
        drop(lock_for_cleanup(dest.path(), &[]).unwrap());
        assert_eq!(fs::read(&victim).unwrap(), b"unrelated");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_linked_destination() {
        let root = tempfile::tempdir().unwrap();
        let real = root.path().join("real");
        let link = root.path().join("link");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        assert!(receive_backup(&link, &[], ID, &manifest, zip.as_slice()).is_err());
        assert_eq!(names(&real).len(), 0);
    }

    #[test]
    fn refuses_stale_authorization_before_reading_input() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let bound = binding(dest.path());
        let phone = bound.phone;
        for end in endings() {
            let pairing = authority();
            let old = pair(&pairing, bound);
            end(&pairing, bound);
            let error = super::receive_backup(
                &pairing,
                dest.path(),
                &[],
                &upload(&old, ID, &manifest),
                Untouched,
            )
            .unwrap_err();
            assert_eq!(error, refused());
            assert!(names(dest.path()).is_empty());
        }

        // After a failed removal, only a completed new pairing allows a backup.
        let pairing = authority();
        pair(&pairing, bound);
        pairing.lock().unwrap().store_mut().fail_remove = true;
        pairing.lock().unwrap().revoke(phone).unwrap_err();
        assert!(pairing.lock().unwrap().authorize(bound).is_err());
        let fresh = pair(&pairing, bound);
        let fresh = upload(&fresh, ID, &manifest);
        super::receive_backup(&pairing, dest.path(), &[], &fresh, zip.as_slice()).unwrap();
    }

    #[test]
    fn refuses_another_peer_notebook_or_folder_before_reading_input() {
        let root = tempfile::tempdir().unwrap();
        let (paired, other) = (root.path().join("paired"), root.path().join("other"));
        fs::create_dir(&paired).unwrap();
        fs::create_dir(&other).unwrap();
        let (_, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let authorization = pair(&pairing, binding(&paired));
        let valid = || upload(&authorization, ID, &manifest);
        for (case, folder, upload) in [
            (
                "phone",
                &paired,
                Upload {
                    phone: PhoneId::new([9; 32]),
                    ..valid()
                },
            ),
            (
                "desktop",
                &paired,
                Upload {
                    desktop: DesktopId::new([9; 32]),
                    ..valid()
                },
            ),
            (
                "notebook",
                &paired,
                Upload {
                    notebook: NotebookId::new([9; 32]),
                    ..valid()
                },
            ),
            ("folder", &other, valid()),
        ] {
            let error =
                super::receive_backup(&pairing, folder, &[], &upload, Untouched).unwrap_err();
            assert_eq!(error, refused(), "{case}");
        }
        // A stranger learns nothing about the folder, not even that it is missing.
        pairing
            .lock()
            .unwrap()
            .revoke(binding(&paired).phone)
            .unwrap();
        let missing = root.path().join("missing");
        let error =
            super::receive_backup(&pairing, &missing, &[], &valid(), Untouched).unwrap_err();
        assert_eq!(error, refused());
        assert!(names(&paired).is_empty() && names(&other).is_empty());
    }

    #[test]
    fn an_ended_authorization_stops_the_upload_after_the_read_in_flight() {
        #[derive(Clone, Copy, Debug)]
        enum InFlight {
            Bytes,
            Interrupted,
            Failed,
            EndOfInput,
        }
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        for end in endings() {
            for in_flight in [
                InFlight::Bytes,
                InFlight::Interrupted,
                InFlight::Failed,
                InFlight::EndOfInput,
            ] {
                // A new backup, and a replay of the one that is already published.
                for transfer_id in [OTHER, ID] {
                    let dest = tempfile::tempdir().unwrap();
                    let pairing = authority();
                    let bound = binding(dest.path());
                    let old = pair(&pairing, bound);
                    let prior = upload(&old, ID, &manifest);
                    super::receive_backup(&pairing, dest.path(), &[], &prior, zip.as_slice())
                        .unwrap();

                    let mut reads = 0;
                    let source = FromFn(|buffer: &mut [u8]| {
                        reads += 1;
                        let interrupted = io::Error::from(io::ErrorKind::Interrupted);
                        match reads {
                            // Retries continue while the authorization holds.
                            1 => Err(interrupted),
                            2 => (&zip[..8]).read(buffer),
                            3 => {
                                assert!(is_free(&pairing), "reading held the lock");
                                end(&pairing, bound);
                                match in_flight {
                                    InFlight::Bytes => (&zip[8..]).read(buffer),
                                    InFlight::Interrupted => Err(interrupted),
                                    InFlight::Failed => Err(io::ErrorKind::BrokenPipe.into()),
                                    InFlight::EndOfInput => Ok(0),
                                }
                            }
                            _ => panic!("read again after the authorization ended"),
                        }
                    });
                    let upload = upload(&old, transfer_id, &manifest);
                    let error = super::receive_backup(&pairing, dest.path(), &[], &upload, source)
                        .unwrap_err();
                    assert_eq!(error, refused(), "{in_flight:?}");
                    assert_eq!(reads, 3, "{in_flight:?}");
                    assert_eq!(names(dest.path()), [zip_name(&bound, ID)]);
                    assert_eq!(
                        fs::read(dest.path().join(zip_name(&bound, ID))).unwrap(),
                        zip
                    );
                    drop(lock_for_cleanup(dest.path(), &[]).expect("the folder was not released"));
                }
            }
        }
    }

    #[test]
    fn an_authorization_that_ended_before_a_read_leaves_the_input_untouched() {
        let dest = tempfile::tempdir().unwrap();
        let bound = binding(dest.path());
        for end in endings() {
            let pairing = authority();
            let old = pair(&pairing, bound);
            let source = Authorized {
                pairing: &pairing,
                authorization: &old,
                source: Untouched,
            };
            end(&pairing, bound);
            assert!(stream_digest(source, 1, io::sink()).is_err());
        }
    }

    #[test]
    fn bytes_returned_after_revocation_do_not_reach_the_staging_writer() {
        let dest = tempfile::tempdir().unwrap();
        let pairing = authority();
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let source = Authorized {
            pairing: &pairing,
            authorization: &authorization,
            source: FromFn(|buffer: &mut [u8]| {
                pairing.try_lock().unwrap().revoke(bound.phone).unwrap();
                buffer[0] = b'x';
                Ok(1)
            }),
        };
        let mut output = Vec::new();
        assert!(stream_digest(source, 1, &mut output).is_err());
        assert!(output.is_empty());
    }

    #[test]
    fn revoking_one_phone_does_not_stop_the_upload_of_another() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let revoked = binding(dest.path());
        let other = Binding {
            phone: PhoneId::new([9; 32]),
            ..revoked
        };
        pair(&pairing, revoked);
        let authorization = pair(&pairing, other);
        let mut read = 0;
        let source = FromFn(|buffer: &mut [u8]| {
            if read == 0 {
                pairing.try_lock().unwrap().revoke(revoked.phone).unwrap();
            }
            let count = (&zip[read..zip.len().min(read + 8)]).read(buffer)?;
            read += count;
            Ok(count)
        });
        let upload = upload(&authorization, ID, &manifest);
        let receipt = super::receive_backup(&pairing, dest.path(), &[], &upload, source).unwrap();
        assert_eq!(fs::read(receipt.path).unwrap(), zip);
        assert_eq!(names(dest.path()), [zip_name(&other, ID)]);
    }

    #[test]
    fn revocation_during_staging_is_not_blocked_and_wins() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let source = Halfway {
            zip: &zip,
            read: 0,
            action: || {
                assert_eq!(names(dest.path()).len(), 2, "staging and its record exist");
                // try_lock proves that streaming holds no lock, without risking a deadlock.
                let mut pairing = pairing.try_lock().expect("streaming held the lock");
                pairing.revoke(bound.phone).unwrap();
            },
        };
        let upload = upload(&authorization, ID, &manifest);
        let error = super::receive_backup(&pairing, dest.path(), &[], &upload, source).unwrap_err();
        assert_eq!(error, refused());
        assert!(names(dest.path()).is_empty());
    }

    #[test]
    fn a_change_just_before_publication_wins_and_keeps_prior_backups() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let mut authorization = pair(&pairing, bound);
        let first = upload(&authorization, ID, &manifest);
        super::receive_backup(&pairing, dest.path(), &[], &first, zip.as_slice()).unwrap();

        let changes: [fn(&Authority, Binding); 2] = [
            |pairing, bound| {
                pair(pairing, bound);
            },
            |pairing, bound| pairing.lock().unwrap().revoke(bound.phone).unwrap(),
        ];
        for change in changes {
            let error = receive(
                &pairing,
                dest.path(),
                &[],
                &upload(&authorization, OTHER, &manifest),
                zip.as_slice(),
                |step| {
                    assert_eq!(step, Step::Staged, "nothing may follow the change");
                    assert!(is_free(&pairing));
                    change(&pairing, bound);
                },
            )
            .unwrap_err();
            assert_eq!(error, refused());
            assert_eq!(names(dest.path()), [zip_name(&bound, ID)]);
            assert_eq!(
                fs::read(dest.path().join(zip_name(&bound, ID))).unwrap(),
                zip
            );
            authorization = pair(&pairing, bound);
        }
    }

    #[test]
    fn revocation_waits_for_publication_and_keeps_the_finished_zip() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let target = dest
            .path()
            .canonicalize()
            .unwrap()
            .join(zip_name(&bound, ID));
        let upload = upload(&authorization, ID, &manifest);
        let steps = Cell::new(0);
        std::thread::scope(|scope| {
            // Dropped if the receipt fails early, so the other thread cannot wait forever.
            let (permitted, start) = mpsc::channel();
            let (pairing, target) = (&pairing, &target);
            let revocation = scope.spawn(move || {
                start.recv().unwrap();
                // Asked for before the ZIP exists, granted only after it does.
                let mut pairing = pairing.lock().unwrap();
                let published = target.exists();
                pairing.revoke(bound.phone).unwrap();
                published
            });
            let receipt = receive(pairing, dest.path(), &[], &upload, zip.as_slice(), |step| {
                steps.set(steps.get() + 1);
                match step {
                    Step::Staged => assert!(is_free(pairing)),
                    Step::Permitted => {
                        assert!(!is_free(pairing) && !target.exists());
                        permitted.send(()).unwrap();
                    }
                    Step::Published => assert!(!is_free(pairing) && target.exists()),
                    Step::Located | Step::Inspected | Step::Compared => {
                        panic!("this is not a replay")
                    }
                }
            })
            .unwrap();
            assert_eq!(&receipt.path, target);
            assert!(revocation.join().unwrap());
        });
        assert_eq!(steps.get(), 3);
        assert_eq!(fs::read(&target).unwrap(), zip);
        assert_eq!(names(dest.path()).len(), 1);

        // The finished ZIP stays, but the revoked phone can no longer ask about it.
        let error =
            super::receive_backup(&pairing, dest.path(), &[], &upload, Untouched).unwrap_err();
        assert_eq!(error, refused());
    }

    #[test]
    fn revocation_while_comparing_a_replay_hides_match_and_conflict() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let (different, changed) = fixture(&[("Note.md", b"changed")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let first = pair(&pairing, bound);
        let first = upload(&first, ID, &manifest);
        super::receive_backup(&pairing, dest.path(), &[], &first, zip.as_slice()).unwrap();
        for (zip, manifest) in [(&zip, &manifest), (&different, &changed)] {
            let authorization = pair(&pairing, bound);
            let compared = Cell::new(false);
            let error = receive(
                &pairing,
                dest.path(),
                &[],
                &upload(&authorization, ID, manifest),
                zip.as_slice(),
                |step| {
                    if step == Step::Compared {
                        let mut pairing = pairing.try_lock().expect("comparing held the lock");
                        pairing.revoke(bound.phone).unwrap();
                        compared.set(true);
                    }
                },
            )
            .unwrap_err();
            assert!(compared.get());
            assert_eq!(error, refused());
        }
        assert_eq!(names(dest.path()), [zip_name(&bound, ID)]);
        assert_eq!(
            fs::read(dest.path().join(zip_name(&bound, ID))).unwrap(),
            zip
        );
    }

    #[test]
    fn retries_after_interruption_and_pairing_again_return_one_receipt() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let retry = upload(&authorization, ID, &manifest);
        let receive =
            |source: &[u8]| super::receive_backup(&pairing, dest.path(), &[], &retry, source);
        assert!(receive(&zip[..zip.len() / 2])
            .unwrap_err()
            .contains("ended before"));
        assert!(names(dest.path()).is_empty());
        let receipt = std::thread::scope(|scope| {
            let first = scope.spawn(|| receive(&zip));
            let second = scope.spawn(|| receive(&zip));
            let receipt = first.join().unwrap().unwrap();
            assert_eq!(second.join().unwrap().unwrap(), receipt);
            receipt
        });
        assert_eq!(receive(&zip).unwrap(), receipt);

        let again = pair(&pairing, bound);
        let again = upload(&again, ID, &manifest);
        let replay = super::receive_backup(&pairing, dest.path(), &[], &again, zip.as_slice());
        assert_eq!(replay.unwrap(), receipt);
        assert_eq!(names(dest.path()).len(), 1);
    }

    #[test]
    fn phones_and_notebooks_sharing_a_folder_cannot_probe_each_other() {
        let dest = tempfile::tempdir().unwrap();
        let pairing = authority();
        let first = binding(dest.path());
        let owners = [
            first,
            Binding {
                phone: PhoneId::new([9; 32]),
                ..first
            },
            Binding {
                notebook: NotebookId::new([9; 32]),
                ..first
            },
        ];
        // The same transfer ID with other contents is no conflict for another owner.
        for (count, (owner, contents)) in owners.into_iter().zip([b"a", b"b", b"c"]).enumerate() {
            let (zip, manifest) = fixture(&[("Note.md", contents)]);
            let authorization = pair(&pairing, owner);
            let upload = upload(&authorization, ID, &manifest);
            let receipt =
                super::receive_backup(&pairing, dest.path(), &[], &upload, zip.as_slice()).unwrap();
            assert_eq!(fs::read(receipt.path).unwrap(), zip);
            assert_eq!(names(dest.path()).len(), count + 1);
        }
    }

    #[test]
    fn a_damaged_authority_refuses() {
        let dest = tempfile::tempdir().unwrap();
        let (_, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let authorization = pair(&pairing, binding(dest.path()));
        std::thread::scope(|scope| {
            let panicked = scope.spawn(|| {
                let _held = pairing.lock().unwrap();
                panic!("expected by this test");
            });
            assert!(panicked.join().is_err());
        });
        let upload = upload(&authorization, ID, &manifest);
        let error =
            super::receive_backup(&pairing, dest.path(), &[], &upload, Untouched).unwrap_err();
        assert_eq!(error, refused());
        assert!(names(dest.path()).is_empty());
    }

    /// Ways the stored record stops supporting an issued authorization, without the authority
    /// being told.
    fn damages() -> [fn(&Authority, Binding); 3] {
        [
            |pairing, bound| {
                pairing
                    .lock()
                    .unwrap()
                    .store_mut()
                    .records
                    .remove(&bound.phone);
            },
            |pairing, bound| {
                let changed = Binding {
                    notebook: NotebookId::new([9; 32]),
                    ..bound
                };
                let mut pairing = pairing.lock().unwrap();
                pairing.store_mut().records.insert(bound.phone, changed);
            },
            |pairing, _| pairing.lock().unwrap().store_mut().unavailable = true,
        ]
    }

    /// Put the record back, as if the damage had passed.
    fn repair(pairing: &Authority, bound: Binding) {
        let mut pairing = pairing.lock().unwrap();
        pairing.store_mut().unavailable = false;
        pairing.store_mut().records.insert(bound.phone, bound);
    }

    #[test]
    fn storage_damage_before_admission_leaves_the_input_untouched() {
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        drop(zip);
        for damage in damages() {
            let dest = tempfile::tempdir().unwrap();
            let pairing = authority();
            let bound = binding(dest.path());
            let authorization = pair(&pairing, bound);
            damage(&pairing, bound);
            let upload = upload(&authorization, ID, &manifest);
            let answer = super::receive_backup(&pairing, dest.path(), &[], &upload, Untouched);
            assert_eq!(answer.unwrap_err(), refused());
            let asked = query(&authorization, ID, &manifest);
            assert_eq!(
                query_receipt(&pairing, dest.path(), &[], &asked),
                Err(refused())
            );
            assert_eq!(names(dest.path()), Vec::<String>::new());
            repair(&pairing, bound);
            assert!(!pairing.lock().unwrap().is_current(&authorization));
        }
    }

    #[test]
    fn storage_damage_during_streaming_publishes_nothing() {
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        for damage in damages() {
            let dest = tempfile::tempdir().unwrap();
            let pairing = authority();
            let bound = binding(dest.path());
            let authorization = pair(&pairing, bound);
            let upload = upload(&authorization, ID, &manifest);
            let source = Halfway {
                zip: &zip,
                read: 0,
                action: || damage(&pairing, bound),
            };
            let answer = super::receive_backup(&pairing, dest.path(), &[], &upload, source);
            assert_eq!(answer.unwrap_err(), refused());
            assert_eq!(names(dest.path()), Vec::<String>::new());
            repair(&pairing, bound);
            assert!(!pairing.lock().unwrap().is_current(&authorization));
        }
    }

    #[test]
    fn storage_damage_after_staging_publishes_nothing() {
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        for damage in damages() {
            let dest = tempfile::tempdir().unwrap();
            let pairing = authority();
            let bound = binding(dest.path());
            let authorization = pair(&pairing, bound);
            let upload = upload(&authorization, ID, &manifest);
            let answer = receive(
                &pairing,
                dest.path(),
                &[],
                &upload,
                zip.as_slice(),
                |step| {
                    if step == Step::Staged {
                        damage(&pairing, bound);
                    }
                },
            );
            assert_eq!(answer.unwrap_err(), refused());
            assert_eq!(names(dest.path()), Vec::<String>::new());
        }
    }

    #[test]
    fn storage_damage_hides_replay_and_lookup_outcomes() {
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let (_, other) = fixture(&[("Note.md", b"other")]);
        for damage in damages() {
            for (asked_for, step_to_damage) in [
                (&manifest, Step::Located),
                (&manifest, Step::Compared),
                (&other, Step::Compared),
            ] {
                let (dest, pairing, bound, ..) = lost_answer();
                let authorization = pair(&pairing, bound);
                let asked = query(&authorization, ID, asked_for);
                let answer = look_up(&pairing, dest.path(), &[], &asked, |step| {
                    if step == step_to_damage {
                        damage(&pairing, bound);
                    }
                });
                assert_eq!(answer, Err(refused()));
            }
            let (dest, pairing, bound, ..) = lost_answer();
            let authorization = pair(&pairing, bound);
            let upload = upload(&authorization, ID, &manifest);
            let answer = receive(
                &pairing,
                dest.path(),
                &[],
                &upload,
                zip.as_slice(),
                |step| {
                    if step == Step::Compared {
                        damage(&pairing, bound);
                    }
                },
            );
            assert_eq!(answer.unwrap_err(), refused());
        }
    }

    #[test]
    fn reads_check_the_authority_in_memory_only() {
        let (zip, manifest) = fixture(&[("Note.md", &[7; 4096])]);
        let finds = |chunk: usize| {
            let dest = tempfile::tempdir().unwrap();
            let pairing = authority();
            let authorization = pair(&pairing, binding(dest.path()));
            let upload = upload(&authorization, ID, &manifest);
            let before = pairing.lock().unwrap().store_mut().finds.get();
            let mut rest = zip.as_slice();
            let source = FromFn(|buffer: &mut [u8]| {
                let limit = chunk.min(buffer.len());
                rest.read(&mut buffer[..limit])
            });
            super::receive_backup(&pairing, dest.path(), &[], &upload, source).unwrap();
            let after = pairing.lock().unwrap().store_mut().finds.get();
            after - before
        };
        assert_eq!(finds(1), finds(usize::MAX));
    }

    #[test]
    fn a_damaged_pairing_database_stops_publication() {
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let dest = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let database = folder.path().join("pairings.db");
        let pairing = Mutex::new(Pairing::new(SqliteBindingStore::open(&database).unwrap()));
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let upload = upload(&authorization, ID, &manifest);
        let source = Halfway {
            zip: &zip,
            read: 0,
            action: || fs::write(&database, b"not a database, only synthetic bytes").unwrap(),
        };
        let answer = super::receive_backup(&pairing, dest.path(), &[], &upload, source);
        assert_eq!(answer.unwrap_err(), refused());
        assert_eq!(names(dest.path()), Vec::<String>::new());
    }

    fn query<'a>(
        authorization: &'a Authorization,
        transfer_id: &'a str,
        manifest: &TransferManifest,
    ) -> ReceiptQuery<'a> {
        let binding = *authorization.binding();
        ReceiptQuery {
            authorization,
            phone: binding.phone,
            desktop: binding.desktop,
            notebook: binding.notebook,
            transfer_id,
            archive_bytes: manifest.archive_bytes,
            archive_sha256: manifest.archive_sha256,
        }
    }

    /// A folder with one published backup whose answer the phone never received.
    fn lost_answer() -> (
        tempfile::TempDir,
        Authority,
        Binding,
        Vec<u8>,
        TransferManifest,
    ) {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let bound = binding(dest.path());
        let authorization = pair(&pairing, bound);
        let upload = upload(&authorization, ID, &manifest);
        super::receive_backup(&pairing, dest.path(), &[], &upload, zip.as_slice()).unwrap();
        (dest, pairing, bound, zip, manifest)
    }

    #[test]
    fn query_after_a_lost_answer_matches_without_changing_the_folder() {
        let (dest, pairing, bound, zip, manifest) = lost_answer();
        // The phone may ask in a new session, after pairing again.
        let authorization = pair(&pairing, bound);
        let ask = |id, manifest: &TransferManifest| {
            query_receipt(
                &pairing,
                dest.path(),
                &[],
                &query(&authorization, id, manifest),
            )
        };
        for _ in 0..2 {
            assert_eq!(ask(ID, &manifest), Ok(ReceiptStatus::Match));
        }
        assert_eq!(ask(OTHER, &manifest), Ok(ReceiptStatus::Missing));
        let (_, longer) = fixture(&[("Note.md", b"saved"), ("Other.md", b"more")]);
        assert_eq!(ask(ID, &longer), Ok(ReceiptStatus::Conflict));

        let stored = dest.path().join(zip_name(&bound, ID));
        assert_eq!(names(dest.path()), [zip_name(&bound, ID)]);
        assert_eq!(fs::read(&stored).unwrap(), zip);

        // Same length, so only the bytes on disk can tell.
        let mut changed = zip.clone();
        changed[0] ^= 1;
        fs::write(&stored, &changed).unwrap();
        assert_eq!(ask(ID, &manifest), Ok(ReceiptStatus::Conflict));
        fs::write(&stored, &zip[1..]).unwrap();
        assert_eq!(ask(ID, &manifest), Ok(ReceiptStatus::Conflict));
        fs::remove_file(&stored).unwrap();
        assert_eq!(ask(ID, &manifest), Ok(ReceiptStatus::Missing));
        fs::create_dir(&stored).unwrap();
        assert_eq!(ask(ID, &manifest), Ok(ReceiptStatus::Conflict));
    }

    #[test]
    fn query_ignores_staging_and_names_without_an_owner() {
        let dest = tempfile::tempdir().unwrap();
        let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let authorization = pair(&pairing, binding(dest.path()));
        for name in [format!("phone-{ID}.zip"), ".receive-left.part".into()] {
            fs::write(dest.path().join(name), &zip).unwrap();
        }
        let query = query(&authorization, ID, &manifest);
        assert_eq!(
            query_receipt(&pairing, dest.path(), &[], &query),
            Ok(ReceiptStatus::Missing)
        );
        assert_eq!(names(dest.path()).len(), 2);
    }

    #[test]
    fn query_cannot_probe_another_phone_or_notebook() {
        let (dest, pairing, first, _, manifest) = lost_answer();
        for owner in [
            Binding {
                phone: PhoneId::new([9; 32]),
                ..first
            },
            Binding {
                notebook: NotebookId::new([9; 32]),
                ..first
            },
        ] {
            let authorization = pair(&pairing, owner);
            let query = query(&authorization, ID, &manifest);
            assert_eq!(
                query_receipt(&pairing, dest.path(), &[], &query),
                Ok(ReceiptStatus::Missing)
            );
        }
    }

    #[test]
    fn query_refuses_another_peer_folder_or_ended_pairing() {
        let (dest, pairing, bound, _, manifest) = lost_answer();
        let other = tempfile::tempdir().unwrap();
        let authorization = pair(&pairing, bound);
        let valid = || query(&authorization, ID, &manifest);
        let ask = |folder: &Path, query: &ReceiptQuery<'_>| {
            query_receipt(&pairing, folder, &[], query).unwrap_err()
        };
        for (case, query) in [
            (
                "phone",
                ReceiptQuery {
                    phone: PhoneId::new([9; 32]),
                    ..valid()
                },
            ),
            (
                "desktop",
                ReceiptQuery {
                    desktop: DesktopId::new([9; 32]),
                    ..valid()
                },
            ),
            (
                "notebook",
                ReceiptQuery {
                    notebook: NotebookId::new([9; 32]),
                    ..valid()
                },
            ),
        ] {
            assert_eq!(ask(dest.path(), &query), refused(), "{case}");
        }
        assert_eq!(ask(other.path(), &valid()), refused());

        // Pairing again ends the older authorization. Revoking ends the newer one too, and then
        // not even a missing folder shows.
        let newer = pair(&pairing, bound);
        assert_eq!(ask(dest.path(), &valid()), refused());
        pairing.lock().unwrap().revoke(bound.phone).unwrap();
        let newer = query(&newer, ID, &manifest);
        assert_eq!(ask(dest.path(), &newer), refused());
        assert_eq!(ask(&dest.path().join("missing"), &newer), refused());
    }

    #[test]
    fn query_refuses_invalid_input_and_reports_an_unavailable_folder() {
        let (dest, pairing, bound, _, manifest) = lost_answer();
        let authorization = pair(&pairing, bound);
        let valid = || query(&authorization, ID, &manifest);
        let ask = |vaults: &[PathBuf], query: &ReceiptQuery<'_>| {
            query_receipt(&pairing, dest.path(), vaults, query)
        };
        for id in ["", "../0123456789abcdef0123456789ab", &ID.to_uppercase()] {
            let error = ask(&[], &query(&authorization, id, &manifest)).unwrap_err();
            assert!(error.contains("transfer ID"), "{id}");
        }
        for (archive_bytes, accepted) in [
            (0, false),
            (1, true),
            (MAX_ARCHIVE_BYTES, true),
            (MAX_ARCHIVE_BYTES + 1, false),
        ] {
            let sized = ReceiptQuery {
                archive_bytes,
                ..valid()
            };
            let answer = ask(&[], &sized);
            if accepted {
                assert_eq!(answer, Ok(ReceiptStatus::Conflict));
            } else {
                assert!(answer.unwrap_err().contains("receipt limits"));
            }
        }
        assert!(ask(&[dest.path().into()], &valid())
            .unwrap_err()
            .contains("separate from active vaults"));
        fs::remove_dir_all(dest.path()).unwrap();
        assert!(ask(&[], &valid()).unwrap_err().contains("unavailable"));
    }

    #[test]
    fn revocation_or_pairing_again_during_a_query_hides_every_answer() {
        let (dest, pairing, bound, _, manifest) = lost_answer();
        let (_, different) = fixture(&[("Note.md", b"other")]);
        let endings: [fn(&Authority, Binding); 2] = [
            |pairing, bound| pairing.lock().unwrap().revoke(bound.phone).unwrap(),
            |pairing, bound| {
                pair(pairing, bound);
            },
        ];
        for end in endings {
            for (id, manifest) in [(ID, &manifest), (ID, &different), (OTHER, &manifest)] {
                let authorization = pair(&pairing, bound);
                let compared = Cell::new(false);
                let query = query(&authorization, id, manifest);
                let answer = look_up(&pairing, dest.path(), &[], &query, |step| {
                    assert!(is_free(&pairing), "the query held the lock at {step:?}");
                    if step == Step::Compared {
                        end(&pairing, bound);
                        compared.set(true);
                    }
                });
                assert!(compared.get());
                assert_eq!(answer, Err(refused()));
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn query_never_follows_links() {
        use std::os::unix::fs::symlink;
        let (dest, pairing, bound, _, manifest) = lost_answer();
        let outside = tempfile::tempdir().unwrap();
        let copy = outside.path().join("copy.zip");
        let stored = dest.path().join(zip_name(&bound, ID));
        let authorization = pair(&pairing, bound);
        let query = query(&authorization, ID, &manifest);

        // A link to the original inode would pass the post-open identity and digest checks.
        let answer = look_up(&pairing, dest.path(), &[], &query, |step| {
            if step == Step::Inspected {
                fs::rename(&stored, &copy).unwrap();
                symlink(&copy, &stored).unwrap();
            }
        });
        assert_eq!(answer, Err("Cannot check the stored backup.".into()));

        let ask = |folder: &Path| query_receipt(&pairing, folder, &[], &query);
        assert_eq!(ask(dest.path()), Ok(ReceiptStatus::Conflict));
        // A link to nothing still occupies the name.
        fs::remove_file(&copy).unwrap();
        assert_eq!(ask(dest.path()), Ok(ReceiptStatus::Conflict));
        let linked = outside.path().join("linked");
        symlink(dest.path(), &linked).unwrap();
        assert!(ask(&linked).unwrap_err().contains("without links"));
    }

    #[test]
    fn query_distinguishes_a_vanished_destination_from_a_missing_receipt() {
        let (dest, pairing, bound, _, manifest) = lost_answer();
        let authorization = pair(&pairing, bound);
        let query = query(&authorization, OTHER, &manifest);
        assert_eq!(
            query_receipt(&pairing, dest.path(), &[], &query),
            Ok(ReceiptStatus::Missing)
        );
        for (revoked, expected) in [
            (false, "Backup destination is unavailable.".into()),
            (true, refused()),
        ] {
            let answer = look_up(&pairing, dest.path(), &[], &query, |step| {
                if step == Step::Located {
                    fs::remove_dir_all(dest.path()).unwrap();
                    if revoked {
                        pairing.lock().unwrap().revoke(bound.phone).unwrap();
                    }
                }
            });
            assert_eq!(answer, Err(expected));
            fs::create_dir(dest.path()).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn query_refuses_a_destination_that_resolves_elsewhere_during_lookup() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let (first, second) = (root.path().join("first"), root.path().join("second"));
        for parent in [&first, &second] {
            fs::create_dir_all(parent.join("backups")).unwrap();
        }
        let current = root.path().join("current");
        symlink(&first, &current).unwrap();
        let dest = current.join("backups");
        let (_, manifest) = fixture(&[("Note.md", b"saved")]);
        let pairing = authority();
        let authorization = pair(&pairing, binding(&dest));
        let query = query(&authorization, ID, &manifest);
        let answer = look_up(&pairing, &dest, &[], &query, |step| {
            if step == Step::Located {
                fs::remove_file(&current).unwrap();
                symlink(&second, &current).unwrap();
            }
        });
        assert_eq!(
            answer,
            Err("Backup destination changed during lookup.".into())
        );
    }

    #[cfg(unix)]
    #[test]
    fn query_refuses_another_regular_file_that_replaces_the_inspected_one() {
        let (dest, pairing, bound, zip, manifest) = lost_answer();
        let stored = dest.path().join(zip_name(&bound, ID));
        let other = dest.path().join("other.zip");
        fs::write(&other, &zip).unwrap();
        let authorization = pair(&pairing, bound);
        let query = query(&authorization, ID, &manifest);
        // The bytes are the expected ones, so only the file identity can tell.
        let answer = look_up(&pairing, dest.path(), &[], &query, |step| {
            if step == Step::Inspected {
                fs::rename(&other, &stored).unwrap();
            }
        });
        assert_eq!(answer, Err("Cannot check the stored backup.".into()));
    }

    #[cfg(unix)]
    #[test]
    fn replaced_fifo_is_refused_without_waiting_for_a_writer() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::OpenOptionsExt;

        let directory = tempfile::tempdir().unwrap();
        let fifo = directory.path().join("receipt.zip");
        fs::write(&fifo, b"stored backup").unwrap();
        let name = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        std::thread::scope(|scope| {
            let (send, receive) = mpsc::channel();
            let fifo = &fifo;
            let worker = scope.spawn(move || {
                let result = compare_stored(fifo, 13, [0; 32], |step| {
                    if step == Step::Inspected {
                        fs::remove_file(fifo).unwrap();
                        // name is a live, NUL-terminated path in the private test directory.
                        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
                    }
                });
                send.send(result).unwrap();
            });

            let answer = receive.recv_timeout(Duration::from_secs(3));
            if matches!(answer, Err(mpsc::RecvTimeoutError::Timeout)) {
                // Unblock a regressed reader before failing the test.
                let _peer = fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(fifo)
                    .unwrap();
                worker.join().unwrap();
                panic!("opening the replaced receipt blocked");
            }
            worker.join().unwrap();
            assert_eq!(
                answer.unwrap(),
                Err("Cannot check the stored backup.".into())
            );
        });
    }

    #[test]
    fn query_reports_a_file_that_vanishes_as_an_error_only_while_paired() {
        for (revoked, expected) in [
            (false, "Cannot check the stored backup.".into()),
            (true, refused()),
        ] {
            let (dest, pairing, bound, _, manifest) = lost_answer();
            let authorization = pair(&pairing, bound);
            let query = query(&authorization, ID, &manifest);
            let answer = look_up(&pairing, dest.path(), &[], &query, |step| {
                if step == Step::Inspected {
                    fs::remove_file(dest.path().join(zip_name(&bound, ID))).unwrap();
                    if revoked {
                        pairing.lock().unwrap().revoke(bound.phone).unwrap();
                    }
                }
            });
            assert_eq!(answer, Err(expected));
        }
    }

    #[cfg(unix)]
    #[test]
    fn query_reports_an_unreadable_folder_as_an_error() {
        use std::os::unix::fs::PermissionsExt;
        let (dest, pairing, bound, _, manifest) = lost_answer();
        let authorization = pair(&pairing, bound);
        let query = query(&authorization, ID, &manifest);
        for (mode, expected) in [
            // The name cannot be looked up, which does not mean that it is missing.
            (0o600, "Cannot check the stored backup."),
            // The ZIP can be read, but the folder cannot be opened to make it durable.
            (0o300, "Cannot make the backup directory durable."),
        ] {
            fs::set_permissions(dest.path(), fs::Permissions::from_mode(mode)).unwrap();
            let answer = query_receipt(&pairing, dest.path(), &[], &query);
            fs::set_permissions(dest.path(), fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(answer, Err(expected.into()));
        }

        // The folder error also stays hidden from a phone that lost its pairing meanwhile.
        fs::set_permissions(dest.path(), fs::Permissions::from_mode(0o300)).unwrap();
        let answer = look_up(&pairing, dest.path(), &[], &query, |step| {
            if step == Step::Inspected {
                pairing.lock().unwrap().revoke(bound.phone).unwrap();
            }
        });
        fs::set_permissions(dest.path(), fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(answer, Err(refused()));
    }

    #[cfg(unix)]
    #[test]
    fn replay_refuses_a_link_that_replaces_the_stored_zip() {
        let (dest, pairing, bound, zip, manifest) = lost_answer();
        let outside = tempfile::tempdir().unwrap();
        let copy = outside.path().join("copy.zip");
        let stored = dest.path().join(zip_name(&bound, ID));
        let authorization = pair(&pairing, bound);
        let upload = upload(&authorization, ID, &manifest);
        let error = receive(
            &pairing,
            dest.path(),
            &[],
            &upload,
            zip.as_slice(),
            |step| {
                if step == Step::Inspected {
                    fs::rename(&stored, &copy).unwrap();
                    std::os::unix::fs::symlink(&copy, &stored).unwrap();
                }
            },
        )
        .unwrap_err();
        assert!(error.contains("different receipt"));
    }
}

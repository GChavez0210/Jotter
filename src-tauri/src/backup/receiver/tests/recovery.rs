//! Offline recovery of abandoned staging. Every folder here is disposable.

use super::super::staging::{self, Point, HOOK, IDENTITY};
use super::processes::{eventually, transferring, Process};
use super::*;

/// Every entry except the lock file, with what a removal or rewrite would change.
fn contents(folder: &Path) -> Vec<(String, Option<Vec<u8>>)> {
    names(folder)
        .into_iter()
        .map(|name| {
            let path = folder.join(&name);
            let is_file = fs::symlink_metadata(&path).unwrap().is_file();
            let bytes = is_file.then(|| fs::read(&path).unwrap());
            (name, bytes)
        })
        .collect()
}

fn recover(folder: &Path) -> Recovery {
    let guard = eventually(|| lock_for_cleanup(folder, &[]));
    recover_staging(&guard).unwrap()
}

fn counts(removed: usize, kept: usize, failed: usize) -> Recovery {
    Recovery {
        removed,
        kept,
        failed,
    }
}

/// Staging with its record, as a stopped process leaves it. Returns the two paths.
fn abandoned(folder: &Path) -> (PathBuf, PathBuf) {
    // Production resolves the folder before creating proof, as the cleanup guard does.
    let directory = folder.canonicalize().unwrap();
    let mut staging = staging::create(&directory).unwrap();
    staging.part.write_all(b"half an upload").unwrap();
    let part = staging.part.path().to_owned();
    staging.abandon();
    let record = part.with_extension("owner");
    (part, record)
}

/// Publish one earlier backup and return its path and bytes.
fn earlier_backup(folder: &Path) -> (PathBuf, Vec<u8>) {
    let (zip, manifest) = fixture(&[("Note.md", b"earlier")]);
    let receipt = receive_backup(folder, &[], OTHER, &manifest, zip.as_slice()).unwrap();
    (receipt.path, zip)
}

#[test]
fn the_record_is_complete_before_the_first_byte_is_read() {
    struct Check<'a>(&'a Path, io::Empty);
    impl Read for Check<'_> {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let names = names(self.0);
            assert_eq!(names.len(), 2, "{names:?}");
            let record = fs::read_to_string(self.0.join(&names[0])).unwrap();
            assert!(names[0].ends_with(".owner"));
            let lines: Vec<_> = record.lines().collect();
            assert_eq!(lines.len(), 6);
            assert_eq!(
                (lines[0], lines[2]),
                ("jotter-staging-v2", names[1].as_str())
            );
            let part = self.0.join(&names[1]);
            let marker = record.split_inclusive('\n').take(4).collect::<String>();
            for path in [self.0.join(&names[0]), part] {
                let file = File::open(&path).unwrap();
                assert_eq!(staging::read_marker(&file).unwrap().as_ref(), Some(&marker));
            }
            assert!(record.ends_with('\n'));
            self.1.read(buffer)
        }
    }
    let dest = tempfile::tempdir().unwrap();
    let (_, manifest) = fixture(&[("Note.md", b"saved")]);
    receive_backup(
        dest.path(),
        &[],
        ID,
        &manifest,
        Check(dest.path(), io::empty()),
    )
    .unwrap_err();
    assert!(names(dest.path()).is_empty());
}

#[test]
fn recovers_after_a_process_is_killed_while_streaming_and_the_upload_can_be_replayed() {
    let dest = tempfile::tempdir().unwrap();
    let (prior, prior_bytes) = earlier_backup(dest.path());
    let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
    transferring(dest.path(), ID).kill();
    assert_eq!(names(dest.path()).len(), 3);

    assert_eq!(recover(dest.path()), counts(1, 0, 0));
    assert_eq!(names(dest.path()).len(), 1);
    assert_eq!(recover(dest.path()), counts(0, 0, 0));
    assert!(dest.path().join(".receive.lock").is_file());
    assert_eq!(fs::read(&prior).unwrap(), prior_bytes);

    let first = receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
    let replay = receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
    assert_eq!(first, replay);
    assert_eq!(names(dest.path()).len(), 2);
}

#[test]
fn recovers_after_a_process_is_killed_before_or_after_publication() {
    let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
    for (role, expected) in [("staged", counts(1, 0, 0)), ("published", counts(0, 0, 0))] {
        let dest = tempfile::tempdir().unwrap();
        let (prior, prior_bytes) = earlier_backup(dest.path());
        let mut process = Process::start(role, dest.path(), ID);
        assert_eq!(process.reply(), "staging");
        process.kill();
        // The record, the earlier ZIP, and either the staging or the new ZIP.
        assert_eq!(names(dest.path()).len(), 3, "{role}");

        assert_eq!(recover(dest.path()), expected, "{role}");
        let published = dest.path().join(zip_name(&binding(dest.path()), ID));
        assert_eq!(published.exists(), role == "published");
        assert_eq!(
            names(dest.path()).len(),
            1 + usize::from(published.exists())
        );
        assert_eq!(fs::read(&prior).unwrap(), prior_bytes);
        receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
        assert_eq!(fs::read(&published).unwrap(), zip);
    }
}

#[test]
fn an_active_transfer_keeps_recovery_out_and_only_the_abandoned_staging_goes() {
    let dest = tempfile::tempdir().unwrap();
    let mut active = transferring(dest.path(), ID);
    transferring(dest.path(), OTHER).kill();
    assert!(lock_for_cleanup(dest.path(), &[]).is_err());
    assert_eq!(names(dest.path()).len(), 4);
    active.tell("finish");
    assert_eq!(active.reply(), "received");
    assert_eq!(recover(dest.path()), counts(1, 0, 0));
    assert_eq!(names(dest.path()), [zip_name(&binding(dest.path()), ID)]);
}

#[test]
fn staging_without_a_complete_and_matching_record_is_kept() {
    let dest = tempfile::tempdir().unwrap();
    earlier_backup(dest.path());
    let file = |name: &str, bytes: &[u8]| fs::write(dest.path().join(name), bytes).unwrap();
    // Left by a version without records, and unrelated files and folders.
    file(".receive-legacy.part", b"legacy");
    file(".receive-lonely.owner", b"");
    file("notes.part", b"unrelated");
    file("receive-x.owner", b"unrelated");
    file(".receive-x.tmp", b"unrelated");
    fs::create_dir(dest.path().join(".receive-folder.part")).unwrap();

    for damage in [
        |_: &str| String::new(),
        |text: &str| text[..text.len() - 1].to_string(),
        |text: &str| format!("{text}more"),
        |text: &str| text.replace("-v2", "-v3"),
        |text: &str| format!("{text}{}", "x".repeat(600)),
    ] {
        let (_, record) = abandoned(dest.path());
        let text = fs::read_to_string(&record).unwrap();
        rewrite(&record, &damage(&text));
    }
    // A record that was moved or copied to another staging name.
    let (part, record) = abandoned(dest.path());
    fs::rename(part, dest.path().join(".receive-moved.part")).unwrap();
    fs::rename(record, dest.path().join(".receive-moved.owner")).unwrap();

    let before = contents(dest.path());
    // Five damaged pairs, one moved pair and three strays with staging names.
    let kept = counts(0, 9, 0);
    assert_eq!(recover(dest.path()), kept);
    assert_eq!(recover(dest.path()), kept);
    assert_eq!(contents(dest.path()), before);
}

#[test]
fn a_file_that_took_a_recorded_name_is_kept() {
    let dest = tempfile::tempdir().unwrap();
    // Another file under the staging name. It exists before it takes the name, so it cannot
    // have the identity of the removed one.
    let (part, _) = abandoned(dest.path());
    let other = dest.path().join("other");
    fs::write(&other, b"replacement").unwrap();
    fs::rename(&other, &part).unwrap();
    // An exact copy of a record under its own name.
    let (_, record) = abandoned(dest.path());
    fs::copy(&record, &other).unwrap();
    fs::rename(&other, &record).unwrap();
    // A second name for the staging bytes, or for the record.
    let (part, _) = abandoned(dest.path());
    fs::hard_link(&part, dest.path().join("linked-part")).unwrap();
    let (_, record) = abandoned(dest.path());
    fs::hard_link(&record, dest.path().join("linked-record")).unwrap();
    // A folder where the staging file was.
    let (part, _) = abandoned(dest.path());
    fs::remove_file(&part).unwrap();
    fs::create_dir(&part).unwrap();

    let before = contents(dest.path());
    assert_eq!(recover(dest.path()), counts(0, 5, 0));
    assert_eq!(contents(dest.path()), before);
}

#[cfg(unix)]
#[test]
fn links_and_special_files_under_staging_names_are_kept_and_never_followed() {
    use std::os::unix::fs::symlink;
    let dest = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let fifo = |path: &Path| {
        let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        // path is a live, NUL-terminated name in the private test directory.
        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    };

    // The staging moved outside, and a link to it took its name.
    let (part, _) = abandoned(dest.path());
    let victim = outside.path().join("part");
    fs::rename(&part, &victim).unwrap();
    symlink(&victim, &part).unwrap();
    // The same for a record.
    let (_, record) = abandoned(dest.path());
    let moved = outside.path().join("owner");
    fs::rename(&record, &moved).unwrap();
    symlink(&moved, &record).unwrap();
    let (part, _) = abandoned(dest.path());
    fs::remove_file(&part).unwrap();
    fifo(&part);
    let (_, record) = abandoned(dest.path());
    fs::remove_file(&record).unwrap();
    fifo(&record);

    let before = names(dest.path());
    assert_eq!(recover(dest.path()), counts(0, 4, 0));
    assert_eq!(names(dest.path()), before);
    assert_eq!(fs::read(victim).unwrap(), b"half an upload");
    assert!(moved.is_file());
}

#[cfg(unix)]
#[test]
fn a_removal_that_fails_is_reported_and_can_be_retried() {
    use std::os::unix::fs::PermissionsExt;
    let dest = tempfile::tempdir().unwrap();
    let (prior, prior_bytes) = earlier_backup(dest.path());
    abandoned(dest.path());
    let guard = lock_for_cleanup(dest.path(), &[]).unwrap();
    let mode = |bits| fs::set_permissions(dest.path(), fs::Permissions::from_mode(bits)).unwrap();
    mode(0o500);
    // A privileged user can remove from a read-only folder, so there is nothing to show.
    let privileged = File::create(dest.path().join("probe")).is_ok();
    let refused = (!privileged).then(|| recover_staging(&guard).unwrap());
    mode(0o700);
    if let Some(refused) = refused {
        assert_eq!(refused, counts(0, 0, 1));
        assert_eq!(names(dest.path()).len(), 3);
    } else {
        fs::remove_file(dest.path().join("probe")).unwrap();
    }
    assert_eq!(recover_staging(&guard).unwrap(), counts(1, 0, 0));
    assert_eq!(names(dest.path()).len(), 1);
    assert_eq!(fs::read(prior).unwrap(), prior_bytes);
}

#[test]
fn a_recovery_that_stopped_between_the_two_removals_finishes_later() {
    let dest = tempfile::tempdir().unwrap();
    let (part, record) = abandoned(dest.path());
    fs::remove_file(part).unwrap();
    assert_eq!(recover(dest.path()), counts(0, 0, 0));
    assert!(!record.exists());
}

/// Runs `attempt` with a hook between the steps of the proof.
fn hooked<T>(hook: staging::Hook, attempt: impl FnOnce() -> T) -> T {
    HOOK.set(Some(hook));
    let result = attempt();
    HOOK.set(None);
    result
}

fn fail_at(point: Point, stop: Point) -> io::Result<()> {
    if point == stop {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(())
}

/// Put other contents under a name. The original moves to `aside`, next to the folder.
fn substitute(path: &Path, contents: &[u8]) -> PathBuf {
    let aside = move_aside(path);
    fs::write(path, contents).unwrap();
    aside
}

fn move_aside(path: &Path) -> PathBuf {
    static COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let folder = path.parent().unwrap();
    let aside = folder.parent().unwrap().join(format!("aside-{count}"));
    fs::rename(path, &aside).unwrap();
    aside
}

/// Rewrite a file in place, so that its attribute and identity stay.
fn rewrite(path: &Path, text: &str) {
    let mut file = File::options().write(true).open(path).unwrap();
    file.set_len(0).unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

fn marker_of(path: &Path) -> Option<String> {
    staging::read_marker(&File::open(path).unwrap()).unwrap()
}

/// A folder with room beside it for what a test moves aside, and one earlier backup.
fn guarded() -> (tempfile::TempDir, PathBuf, PathBuf, Vec<u8>) {
    let root = tempfile::tempdir().unwrap();
    let dest = root.path().join("backups");
    fs::create_dir(&dest).unwrap();
    let (prior, bytes) = earlier_backup(&dest);
    (root, dest, prior, bytes)
}

/// An upload that must fail its proof without reading anything.
fn refused_upload(folder: &Path, id: &str, hook: staging::Hook) {
    let (_, manifest) = fixture(&[("Note.md", b"saved")]);
    let error = hooked(hook, || {
        receive_backup(folder, &[], id, &manifest, Untouched)
    })
    .unwrap_err();
    assert!(error.contains("Cannot prove ownership"), "{error}");
}

#[test]
fn nothing_is_read_or_removed_when_the_proof_cannot_be_made() {
    let cases: [(staging::Hook, usize, Recovery); 7] = [
        (
            |point, _| fail_at(point, Point::PartCreated),
            1,
            counts(0, 1, 0),
        ),
        (
            |point, _| fail_at(point, Point::PartMarked),
            1,
            counts(0, 1, 0),
        ),
        (
            |point, _| fail_at(point, Point::RecordCreated),
            2,
            counts(0, 1, 0),
        ),
        // The proof is complete on disk, so a later recovery may act on it.
        (
            |point, _| fail_at(point, Point::RecordWritten),
            2,
            counts(1, 0, 0),
        ),
        (
            |point, _| fail_at(point, Point::Verified),
            2,
            counts(1, 0, 0),
        ),
        // Every write succeeded, but the record does not read back.
        (
            |point, part| {
                if point == Point::RecordWritten {
                    rewrite(&part.with_extension("owner"), "lost");
                }
                Ok(())
            },
            2,
            counts(0, 1, 0),
        ),
        // The system reports no usable file ID.
        (
            |_, _| {
                IDENTITY.set(Some(|| Err(io::ErrorKind::Unsupported.into())));
                Ok(())
            },
            2,
            counts(0, 1, 0),
        ),
    ];
    for (hook, left, later) in cases {
        // A new ID and a replay of the published one.
        for id in [ID, OTHER] {
            let (_root, dest, prior, prior_bytes) = guarded();
            refused_upload(&dest, id, hook);
            IDENTITY.set(None);
            assert_eq!(names(&dest).len(), 1 + left);
            assert_eq!(fs::read(&prior).unwrap(), prior_bytes);
            assert_eq!(recover(&dest), later);
            assert_eq!(fs::read(&prior).unwrap(), prior_bytes);
        }
    }
    assert!(staging::identity_text(7, 0).is_err());
    assert!(staging::identity_text(7, 1).is_ok());
}

/// Replace the staging file, or the record, by an unrelated file at one point.
fn replace_at(point: Point, stop: Point, path: &Path) -> io::Result<()> {
    if point == stop {
        substitute(path, b"unrelated");
    }
    Ok(())
}

#[test]
fn a_replacement_before_the_proof_returns_is_neither_marked_nor_removed() {
    let hooks: [staging::Hook; 6] = [
        |point, part| replace_at(point, Point::PartCreated, part),
        |point, part| replace_at(point, Point::PartMarked, part),
        |point, part| replace_at(point, Point::RecordCreated, &part.with_extension("owner")),
        |point, part| replace_at(point, Point::RecordWritten, part),
        |point, part| replace_at(point, Point::RecordWritten, &part.with_extension("owner")),
        |point, part| replace_at(point, Point::Verified, part),
    ];
    // Real identities, and identities that are all the same.
    for collide_all in [false, true] {
        for hook in hooks {
            let (_root, dest, prior, prior_bytes) = guarded();
            if collide_all {
                IDENTITY.set(Some(|| Ok(("0:0".into(), 1))));
            }
            refused_upload(&dest, ID, hook);
            let replaced: Vec<_> = contents(&dest)
                .into_iter()
                .filter(|(_, bytes)| bytes.as_deref() == Some(b"unrelated"))
                .collect();
            assert_eq!(replaced.len(), 1);
            assert_eq!(marker_of(&dest.join(&replaced[0].0)), None);
            let before = contents(&dest);
            assert_eq!(recover(&dest), counts(0, 1, 0));
            assert_eq!(contents(&dest), before);
            assert_eq!(fs::read(&prior).unwrap(), prior_bytes);
            IDENTITY.set(None);
        }
    }
}

/// Swap in another pair that is valid by itself: its own nonce, marker and identities.
fn swap_pair(part: &Path) {
    let record = part.with_extension("owner");
    let text = fs::read_to_string(&record).unwrap();
    let marker: String = text.split_inclusive('\n').take(4).collect();
    let nonce = marker.lines().nth(1).unwrap();
    let marker = marker.replace(nonce, &"0".repeat(32));
    substitute(part, b"another pair");
    substitute(&record, b"");
    for path in [part, &record] {
        let file = File::options().write(true).open(path).unwrap();
        staging::set_marker(&file, &marker).unwrap();
    }
    collide(part, &record, &(marker + "part\nrecord\n"));
}

#[test]
fn a_valid_pair_swapped_into_place_is_refused_at_read_back_and_on_drop() {
    struct Swap<'a>(&'a Path);
    impl Read for Swap<'_> {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            let part = names(self.0)
                .into_iter()
                .find(|name| name.ends_with(".part"))
                .unwrap();
            swap_pair(&self.0.join(part));
            Err(io::Error::other("the connection dropped"))
        }
    }
    let hooks: [staging::Hook; 2] = [
        |point, part| {
            if point == Point::RecordWritten {
                swap_pair(part);
            }
            Ok(())
        },
        |point, part| {
            if point == Point::Verified {
                swap_pair(part);
            }
            Ok(())
        },
    ];
    for collide_all in [false, true] {
        if collide_all {
            IDENTITY.set(Some(|| Ok(("0:0".into(), 1))));
        }
        for hook in hooks {
            let (_root, dest, ..) = guarded();
            refused_upload(&dest, ID, hook);
            assert_eq!(names(&dest).len(), 3);
        }
        // After the proof: only the drop of a failed receipt sees the pair.
        let (_root, dest, ..) = guarded();
        let (_, manifest) = fixture(&[("Note.md", b"saved")]);
        receive_backup(&dest, &[], ID, &manifest, Swap(&dest)).unwrap_err();
        assert_eq!(names(&dest).len(), 3);
        // The pair is complete evidence by itself, so a recovery takes it.
        assert_eq!(recover(&dest), counts(1, 0, 0));
    }
    IDENTITY.set(None);
}

/// Put a copy that carries this attempt's own marker under one name, and have the record agree.
fn copy_over(part: &Path, path: &Path) {
    let record = part.with_extension("owner");
    let text = fs::read_to_string(&record).unwrap();
    let marker = marker_of(path).unwrap();
    substitute(path, b"");
    let file = File::options().write(true).open(path).unwrap();
    staging::set_marker(&file, &marker).unwrap();
    collide(part, &record, &text);
}

#[test]
fn a_copy_with_the_fresh_marker_is_not_the_held_file() {
    let hooks: [staging::Hook; 2] = [
        |point, part| {
            if point == Point::RecordWritten {
                copy_over(part, part);
            }
            Ok(())
        },
        |point, part| {
            if point == Point::RecordWritten {
                copy_over(part, &part.with_extension("owner"));
            }
            Ok(())
        },
    ];
    for hook in hooks {
        let (_root, dest, ..) = guarded();
        refused_upload(&dest, ID, hook);
        assert_eq!(names(&dest).len(), 3);
    }
}

#[test]
fn a_receipt_that_fails_keeps_what_replaced_its_staging() {
    struct Replace<'a>(&'a Path);
    impl Read for Replace<'_> {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            let part = names(self.0)
                .into_iter()
                .find(|name| name.ends_with(".part"))
                .unwrap();
            substitute(&self.0.join(part), b"unrelated");
            Err(io::Error::other("the connection dropped"))
        }
    }
    let (_root, dest, ..) = guarded();
    let (_, manifest) = fixture(&[("Note.md", b"saved")]);
    receive_backup(&dest, &[], ID, &manifest, Replace(&dest)).unwrap_err();
    let left = contents(&dest);
    assert_eq!(left.len(), 3, "the backup, the replacement and the record");
    assert_eq!(recover(&dest), counts(0, 1, 0));
    assert_eq!(contents(&dest), left);
}

#[cfg(any(unix, windows))]
fn link_file(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    // Creating links needs a privilege that hosted runners have.
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(target, link)
        .expect("this test needs permission to create symbolic links");
}

#[cfg(any(unix, windows))]
#[test]
fn a_link_is_neither_created_through_nor_marked_nor_removed() {
    let outside = tempfile::tempdir().unwrap();
    let absent = outside.path().join("absent");
    let dangling = outside.path().join("dangling");
    link_file(&absent, &dangling);
    assert!(staging::create_new(&dangling).is_err());
    assert!(!absent.exists());

    for stop in [Point::PartCreated, Point::RecordCreated] {
        static TARGET: Mutex<Option<PathBuf>> = Mutex::new(None);
        static STOP: Mutex<Option<Point>> = Mutex::new(None);
        let victim = outside.path().join(format!("{stop:?}"));
        fs::write(&victim, b"unrelated").unwrap();
        *TARGET.lock().unwrap() = Some(victim.clone());
        *STOP.lock().unwrap() = Some(stop);
        let (_root, dest, prior, prior_bytes) = guarded();
        refused_upload(&dest, ID, |point, part| {
            if Some(point) == *STOP.lock().unwrap() {
                let path = match point {
                    Point::PartCreated => part.to_owned(),
                    _ => part.with_extension("owner"),
                };
                move_aside(&path);
                link_file(TARGET.lock().unwrap().as_ref().unwrap(), &path);
            }
            Ok(())
        });
        let before = names(&dest);
        assert_eq!(recover(&dest), counts(0, 1, 0));
        assert_eq!(names(&dest), before);
        assert_eq!(fs::read(&victim).unwrap(), b"unrelated");
        assert_eq!(marker_of(&victim), None);
        assert_eq!(fs::read(&prior).unwrap(), prior_bytes);
    }
}

#[test]
fn a_marker_round_trips_through_the_open_file_and_moves_with_it() {
    let folder = tempfile::tempdir().unwrap();
    let (path, moved) = (folder.path().join("file"), folder.path().join("moved"));
    let file = staging::create_new(&path).unwrap();
    assert_eq!(staging::read_marker(&file).unwrap(), None);
    let marker = "jotter-staging-v2\nnonce\nname\nfolder\n";
    staging::set_marker(&file, marker).unwrap();
    let identity = staging::identity(&file).unwrap();
    assert_eq!(identity.1, 1);
    // The name now holds another file. The handle still reaches the first one.
    fs::rename(&path, &moved).unwrap();
    fs::write(&path, b"").unwrap();
    assert_eq!(
        staging::read_marker(&file).unwrap().as_deref(),
        Some(marker)
    );
    assert_eq!(marker_of(&moved).as_deref(), Some(marker));
    assert_eq!(marker_of(&path), None);
    assert_eq!(
        staging::identity(&File::open(&moved).unwrap()).unwrap(),
        identity
    );
    assert_ne!(
        staging::identity(&File::open(&path).unwrap()).unwrap().0,
        identity.0
    );
    fs::hard_link(&moved, folder.path().join("second")).unwrap();
    assert_eq!(staging::identity(&file).unwrap().1, 2);
}

/// Rewrite a record to claim the identities that `part` and the record have now, as if the
/// system had given a later file a removed file's ID and creation time.
fn collide(part: &Path, record: &Path, template: &str) {
    let id = |path: &Path| staging::identity(&File::open(path).unwrap()).unwrap().0;
    let mut lines: Vec<String> = template.lines().map(Into::into).collect();
    lines[4] = id(part);
    lines[5] = id(record);
    rewrite(record, &(lines.join("\n") + "\n"));
}

#[test]
fn matching_identities_alone_prove_nothing() {
    let dest = tempfile::tempdir().unwrap();
    let other = dest.path().join("other");
    let replace = |path: &Path, bytes: &[u8]| {
        fs::write(&other, bytes).unwrap();
        fs::rename(&other, path).unwrap();
    };

    // A replacement without a marker.
    let (part, record) = abandoned(dest.path());
    let text = fs::read_to_string(&record).unwrap();
    replace(&part, b"unmarked");
    collide(&part, &record, &text);
    // A replacement that carries the marker of another attempt.
    let (part, record) = abandoned(dest.path());
    let text = fs::read_to_string(&record).unwrap();
    replace(&part, b"other attempt");
    let marker = text.split_inclusive('\n').take(4).collect::<String>();
    let nonce = marker.lines().nth(1).unwrap();
    let file = File::options().write(true).open(&part).unwrap();
    staging::set_marker(&file, &marker.replace(nonce, &"0".repeat(32))).unwrap();
    collide(&part, &record, &text);
    // A copied record, with and without its staging.
    for keep_part in [true, false] {
        let (part, record) = abandoned(dest.path());
        let text = fs::read_to_string(&record).unwrap();
        replace(&record, text.as_bytes());
        collide(&part, &record, &text);
        if !keep_part {
            fs::remove_file(part).unwrap();
        }
    }
    // Copies that took the marker with them, as some copy tools do.
    for suffix in ["part", "owner"] {
        let (part, record) = abandoned(dest.path());
        let text = fs::read_to_string(&record).unwrap();
        let marker = text.split_inclusive('\n').take(4).collect::<String>();
        fs::write(&other, fs::read(part.with_extension(suffix)).unwrap()).unwrap();
        let file = File::options().write(true).open(&other).unwrap();
        staging::set_marker(&file, &marker).unwrap();
        fs::rename(&other, part.with_extension(suffix)).unwrap();
    }
    // A missing record.
    let (_, record) = abandoned(dest.path());
    fs::remove_file(record).unwrap();

    let before = contents(dest.path());
    assert_eq!(recover(dest.path()), counts(0, 7, 0));
    assert_eq!(contents(dest.path()), before);
}

#[test]
fn a_proof_does_not_follow_its_folder_elsewhere() {
    let (dest, elsewhere) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (part, record) = abandoned(dest.path());
    for path in [part, record] {
        let moved = elsewhere.path().join(path.file_name().unwrap());
        fs::rename(path, moved).unwrap();
    }
    assert_eq!(recover(elsewhere.path()), counts(0, 1, 0));
    assert_eq!(names(elsewhere.path()).len(), 2);
}

#[test]
fn recovery_handles_a_process_killed_at_each_step_of_the_proof() {
    let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
    for (role, left, expected) in [
        ("part-created", 1, counts(0, 1, 0)),
        ("part-marked", 1, counts(0, 1, 0)),
        ("record-created", 2, counts(0, 1, 0)),
        ("record-written", 2, counts(1, 0, 0)),
    ] {
        let dest = tempfile::tempdir().unwrap();
        let (prior, prior_bytes) = earlier_backup(dest.path());
        let mut process = Process::start(role, dest.path(), ID);
        assert_eq!(process.reply(), "staging");
        process.kill();
        assert_eq!(names(dest.path()).len(), 1 + left, "{role}");

        assert_eq!(recover(dest.path()), expected, "{role}");
        assert_eq!(recover(dest.path()).removed, 0, "{role}");
        let kept = if expected.removed == 1 { 0 } else { left };
        assert_eq!(names(dest.path()).len(), 1 + kept, "{role}");
        assert_eq!(fs::read(&prior).unwrap(), prior_bytes);
        receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
        receive_backup(dest.path(), &[], ID, &manifest, zip.as_slice()).unwrap();
        assert_eq!(names(dest.path()).len(), 2 + kept, "{role}");
    }
}

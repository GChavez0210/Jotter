//! Folder coordination between independent processes. Each child is this test binary running
//! `child`, and reports and obeys one line at a time, so no test depends on timing.

use super::super::staging::{Hook, Point, HOOK};
use super::*;
use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Instant;

const ROLE: &str = "JOTTER_TEST_RECEIVER_ROLE";
const FOLDER: &str = "JOTTER_TEST_RECEIVER_FOLDER";
const TRANSFER: &str = "JOTTER_TEST_RECEIVER_TRANSFER";
/// Sets the protocol apart from what the test harness prints.
const MARK: &str = "@@";
const PATIENCE: Duration = Duration::from_secs(30);

fn say(message: &str) {
    // Writing to the handle, unlike `println!`, is never captured by the harness.
    let mut output = io::stdout().lock();
    writeln!(output, "{MARK}{message}").unwrap();
    output.flush().unwrap();
}

/// The next order from the parent. A parent that is gone ends the child.
fn order() -> String {
    let mut line = String::new();
    if io::stdin().read_line(&mut line).unwrap() == 0 {
        std::process::exit(1);
    }
    line.trim().into()
}

fn wait_at(point: Point, stop: Point) -> io::Result<()> {
    if point == stop {
        say("staging");
        order();
    }
    Ok(())
}

/// Stops half way through the upload until the parent says how it continues.
struct Gated {
    zip: Vec<u8>,
    read: usize,
    waited: bool,
}

impl Read for Gated {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let half = self.zip.len() / 2;
        if self.read == half && !self.waited {
            self.waited = true;
            say("staging");
            if order() == "fail" {
                return Err(io::Error::other("the connection dropped"));
            }
        }
        let end = if self.waited { self.zip.len() } else { half };
        let count = (&self.zip[self.read..end]).read(buffer)?;
        self.read += count;
        Ok(count)
    }
}

/// Does nothing unless a test below started this process.
#[test]
fn child() {
    let Ok(role) = std::env::var(ROLE) else {
        return;
    };
    let folder = PathBuf::from(std::env::var_os(FOLDER).unwrap());
    match role.as_str() {
        "transfer" => {
            let transfer_id = std::env::var(TRANSFER).unwrap();
            let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
            let source = Gated {
                zip,
                read: 0,
                waited: false,
            };
            match receive_backup(&folder, &[], &transfer_id, &manifest, source) {
                Ok(_) => say("received"),
                Err(error) => say(&error),
            }
        }
        // Stops inside a receipt, once the ZIP is staged or once it is published.
        "staged" | "published" => {
            let stop = if role == "staged" {
                Step::Staged
            } else {
                Step::Published
            };
            let transfer_id = std::env::var(TRANSFER).unwrap();
            let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
            let pairing = authority();
            let authorization = pair(&pairing, binding(&folder));
            let upload = upload(&authorization, &transfer_id, &manifest);
            super::super::receive(&pairing, &folder, &[], &upload, zip.as_slice(), |step| {
                if step == stop {
                    say("staging");
                    order();
                }
            })
            .unwrap();
        }
        // Stops between two steps of the ownership proof.
        "part-created" | "part-marked" | "record-created" | "record-written" => {
            let stop: Hook = match role.as_str() {
                "part-created" => |point, _| wait_at(point, Point::PartCreated),
                "part-marked" => |point, _| wait_at(point, Point::PartMarked),
                "record-created" => |point, _| wait_at(point, Point::RecordCreated),
                _ => |point, _| wait_at(point, Point::RecordWritten),
            };
            HOOK.set(Some(stop));
            let (_, manifest) = fixture(&[("Note.md", b"saved")]);
            let transfer_id = std::env::var(TRANSFER).unwrap();
            let _ = receive_backup(&folder, &[], &transfer_id, &manifest, Untouched);
        }
        "cleanup" => match lock_for_cleanup(&folder, &[]) {
            Ok(guard) => {
                say("held");
                order();
                drop(guard);
                say("released");
            }
            Err(error) => say(&error),
        },
        other => panic!("unknown role {other}"),
    }
    // Stay alive, so that the parent sees what a release did and not what an exit did.
    order();
}

pub(super) struct Process {
    child: Child,
    orders: ChildStdin,
    replies: mpsc::Receiver<String>,
}

impl Process {
    pub(super) fn start(role: &str, folder: &Path, transfer_id: &str) -> Self {
        let module = module_path!().split_once("::").unwrap().1;
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([&format!("{module}::child"), "--exact", "--nocapture"])
            .env(ROLE, role)
            .env(FOLDER, folder)
            .env(TRANSFER, transfer_id)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let orders = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let (send, replies) = mpsc::channel();
        std::thread::spawn(move || {
            for line in output.lines().map_while(Result::ok) {
                if let Some((_, reply)) = line.split_once(MARK) {
                    if send.send(reply.to_owned()).is_err() {
                        break;
                    }
                }
            }
        });
        Self {
            child,
            orders,
            replies,
        }
    }

    pub(super) fn reply(&self) -> String {
        self.replies
            .recv_timeout(PATIENCE)
            .expect("the child process gave no answer")
    }

    pub(super) fn tell(&mut self, order: &str) {
        writeln!(self.orders, "{order}").unwrap();
    }

    pub(super) fn kill(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(super) fn transferring(folder: &Path, transfer_id: &str) -> Process {
    let process = Process::start("transfer", folder, transfer_id);
    assert_eq!(process.reply(), "staging");
    process
}

fn cleaning(folder: &Path) -> Process {
    let process = Process::start("cleanup", folder, "");
    assert_eq!(process.reply(), "held");
    process
}

fn staging(folder: &Path) -> usize {
    names(folder)
        .iter()
        .filter(|name| name.ends_with(".part"))
        .count()
}

fn cleanup_refusal(folder: &Path) -> String {
    match lock_for_cleanup(folder, &[]) {
        Ok(_) => panic!("cleanup was granted"),
        Err(error) => error,
    }
}

/// The OS may release the locks of a killed process a moment after it has ended.
pub(super) fn eventually<T>(attempt: impl Fn() -> Result<T, String>) -> T {
    let deadline = Instant::now() + PATIENCE;
    loop {
        match attempt() {
            Ok(value) => return value,
            Err(error) => assert!(Instant::now() < deadline, "{error}"),
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn concurrent_transfers_exclude_cleanup_until_the_last_one_ends() {
    let dest = tempfile::tempdir().unwrap();
    let mut first = transferring(dest.path(), ID);
    let mut second = transferring(dest.path(), OTHER);
    assert_eq!(staging(dest.path()), 2);
    assert!(cleanup_refusal(dest.path()).contains("still active"));

    first.tell("finish");
    assert_eq!(first.reply(), "received");
    assert!(cleanup_refusal(dest.path()).contains("still active"));
    assert_eq!(staging(dest.path()), 1);

    second.tell("finish");
    assert_eq!(second.reply(), "received");
    lock_for_cleanup(dest.path(), &[]).unwrap();
    let bound = binding(dest.path());
    assert_eq!(
        names(dest.path()),
        [zip_name(&bound, ID), zip_name(&bound, OTHER)]
    );
}

#[test]
fn simultaneous_retries_in_two_processes_publish_one_zip() {
    let dest = tempfile::tempdir().unwrap();
    let mut first = transferring(dest.path(), ID);
    let mut second = transferring(dest.path(), ID);
    first.tell("finish");
    assert_eq!(first.reply(), "received");
    second.tell("finish");
    assert_eq!(second.reply(), "received");
    assert_eq!(names(dest.path()), [zip_name(&binding(dest.path()), ID)]);
}

#[test]
fn cleanup_excludes_new_staging_but_not_receipt_lookup() {
    let dest = tempfile::tempdir().unwrap();
    let (zip, manifest) = fixture(&[("Note.md", b"saved")]);
    let pairing = authority();
    let authorization = pair(&pairing, binding(dest.path()));
    let earlier = upload(&authorization, ID, &manifest);
    super::super::receive_backup(&pairing, dest.path(), &[], &earlier, zip.as_slice()).unwrap();
    let before = names(dest.path());

    let mut cleanup = cleaning(dest.path());
    assert!(cleanup_refusal(dest.path()).contains("still active"));
    let error = receive_backup(dest.path(), &[], OTHER, &manifest, Untouched).unwrap_err();
    assert!(error.contains("cleanup is running"), "{error}");
    let refused_child = Process::start("transfer", dest.path(), OTHER);
    assert!(refused_child.reply().contains("cleanup is running"));
    assert_eq!(names(dest.path()), before);
    assert_eq!(
        query_receipt(
            &pairing,
            dest.path(),
            &[],
            &query(&authorization, ID, &manifest)
        ),
        Ok(ReceiptStatus::Match)
    );

    cleanup.tell("release");
    assert_eq!(cleanup.reply(), "released");
    receive_backup(dest.path(), &[], OTHER, &manifest, zip.as_slice()).unwrap();
}

#[test]
fn a_killed_process_releases_the_folder_and_its_staging_stays() {
    let dest = tempfile::tempdir().unwrap();
    let (zip, manifest) = fixture(&[("Note.md", b"saved")]);

    transferring(dest.path(), ID).kill();
    drop(eventually(|| lock_for_cleanup(dest.path(), &[])));
    assert_eq!(staging(dest.path()), 1, "nothing removes abandoned staging");

    cleaning(dest.path()).kill();
    eventually(|| receive_backup(dest.path(), &[], OTHER, &manifest, zip.as_slice()));
    assert_eq!(staging(dest.path()), 1);
}

#[test]
fn a_failed_transfer_releases_the_folder() {
    let dest = tempfile::tempdir().unwrap();
    let mut transfer = transferring(dest.path(), ID);
    transfer.tell("fail");
    assert_eq!(transfer.reply(), "Cannot read backup contents.");
    lock_for_cleanup(dest.path(), &[]).unwrap();
    assert!(names(dest.path()).is_empty());
}

#[test]
fn folders_are_independent() {
    let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (zip, manifest) = fixture(&[("Note.md", b"saved")]);

    let _cleanup = cleaning(first.path());
    lock_for_cleanup(second.path(), &[]).unwrap();
    receive_backup(second.path(), &[], ID, &manifest, zip.as_slice()).unwrap();

    let _transfer = transferring(second.path(), OTHER);
    assert!(cleanup_refusal(second.path()).contains("still active"));
    let third = tempfile::tempdir().unwrap();
    lock_for_cleanup(third.path(), &[]).unwrap();
}

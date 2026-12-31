//! Every database here is a temporary file with synthetic identities.

use super::super::{Authorization, Pairing, PairingError, SessionId, Side, Token};
use super::*;
use rusqlite::Connection;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::Duration;
use tempfile::TempDir;

use PairingError::{Refused, Storage};

const CHILD_DATABASE: &str = "JOTTER_TEST_PAIRING_DATABASE";
/// Sets the child's answer apart from what the test harness prints.
const ACKNOWLEDGED: &str = "@@revoked";

fn binding(phone: u8) -> Binding {
    Binding {
        phone: PhoneId::new([phone; 32]),
        desktop: DesktopId::new([100; 32]),
        notebook: NotebookId::new([101; 32]),
        destination: DestinationId([102; 32]),
    }
}

fn database() -> (TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("pairings.db");
    (folder, path)
}

/// A new authority over the stored records, as after a restart.
fn start(path: &Path) -> Pairing<SqliteBindingStore> {
    Pairing::new(SqliteBindingStore::open(path).unwrap())
}

/// Pair through the invitation and both confirmations.
fn try_pair(
    pairing: &mut Pairing<SqliteBindingStore>,
    binding: Binding,
) -> Result<(), PairingError> {
    let (token, now) = (Token::from_secret(b"synthetic"), Duration::ZERO);
    pairing.invite(token, binding.desktop, binding.destination, now)?;
    let claim = pairing.claim(
        token,
        SessionId([103; 32]),
        binding.desktop,
        binding.phone,
        binding.notebook,
        now,
    )?;
    pairing.confirm(Side::Phone, &claim, now)?;
    pairing.confirm(Side::Desktop, &claim, now).map(drop)
}

fn pair(pairing: &mut Pairing<SqliteBindingStore>, binding: Binding) -> Authorization {
    try_pair(pairing, binding).unwrap();
    pairing.authorize(binding).unwrap()
}

/// Two paired phones, the first of which the tests revoke.
fn two_phones(path: &Path) -> (Pairing<SqliteBindingStore>, Authorization, Authorization) {
    let mut pairing = start(path);
    let first = pair(&mut pairing, binding(1));
    let second = pair(&mut pairing, binding(2));
    (pairing, first, second)
}

fn set_read_only(path: &Path, read_only: bool) {
    let mut permissions = fs::metadata(path).unwrap().permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(if read_only { 0o400 } else { 0o600 });
    }
    #[cfg(not(unix))]
    permissions.set_readonly(read_only);
    fs::set_permissions(path, permissions).unwrap();
}

#[test]
fn bindings_survive_reopening_and_a_second_phone_is_independent() {
    let (_folder, path) = database();
    let (pairing, ..) = two_phones(&path);
    drop(pairing);

    let mut restarted = start(&path);
    assert!(restarted.authorize(binding(1)).is_ok());
    assert!(restarted.authorize(binding(2)).is_ok());
    let other_notebook = Binding {
        notebook: NotebookId::new([9; 32]),
        ..binding(1)
    };
    assert_eq!(restarted.authorize(other_notebook), Err(Refused));
    assert_eq!(restarted.authorize(binding(3)), Err(Refused));
}

#[test]
fn acknowledged_revocation_survives_reopening_and_repeats() {
    let (_folder, path) = database();
    let (mut pairing, first, second) = two_phones(&path);
    pairing.revoke(binding(1).phone).unwrap();
    pairing.revoke(binding(1).phone).unwrap();
    pairing.revoke(binding(3).phone).unwrap();
    assert!(!pairing.is_current(&first));
    assert!(pairing.is_current(&second));
    drop(pairing);

    let mut restarted = start(&path);
    assert_eq!(restarted.authorize(binding(1)), Err(Refused));
    assert!(restarted.authorize(binding(2)).is_ok());
    restarted.revoke(binding(1).phone).unwrap();
}

#[test]
fn only_a_completed_pairing_restores_a_revoked_phone() {
    let (_folder, path) = database();
    let (mut pairing, first, _) = two_phones(&path);
    pairing.revoke(binding(1).phone).unwrap();
    drop(pairing);

    let mut restarted = start(&path);
    set_read_only(&path, true);
    assert_eq!(try_pair(&mut restarted, binding(1)), Err(Storage));
    assert_eq!(restarted.authorize(binding(1)), Err(Refused));
    set_read_only(&path, false);
    assert_eq!(start(&path).authorize(binding(1)), Err(Refused));

    let fresh = pair(&mut restarted, binding(1));
    assert!(restarted.is_current(&fresh));
    assert!(start(&path).authorize(binding(1)).is_ok());

    // Within one authority, pairing again never revives earlier work.
    let mut pairing = start(&path);
    let earlier = pairing.authorize(*first.binding()).unwrap();
    pairing.revoke(binding(1).phone).unwrap();
    pair(&mut pairing, binding(1));
    assert!(!pairing.is_current(&earlier));
}

#[test]
fn failed_revocation_blocks_in_memory_until_a_retry_is_written() {
    let (_folder, path) = database();
    let (mut pairing, first, _) = two_phones(&path);
    set_read_only(&path, true);
    assert_eq!(pairing.revoke(binding(1).phone), Err(Storage));
    assert!(!pairing.is_current(&first));
    assert_eq!(pairing.authorize(binding(1)), Err(Refused));
    assert!(pairing.authorize(binding(2)).is_ok());
    // The documented limit: nothing was written, so a restart still sees the grant.
    assert!(start(&path).authorize(binding(1)).is_ok());

    set_read_only(&path, false);
    pairing.revoke(binding(1).phone).unwrap();
    assert_eq!(start(&path).authorize(binding(1)), Err(Refused));
    assert!(start(&path).authorize(binding(2)).is_ok());
}

#[test]
fn a_commit_that_fails_changes_nothing_and_can_be_retried() {
    let (_folder, path) = database();
    let (mut pairing, ..) = two_phones(&path);
    // A reader lets the writer prepare the change and then stops the commit.
    let reader = Connection::open(&path).unwrap();
    reader
        .execute_batch("BEGIN; SELECT * FROM bindings;")
        .unwrap();
    let rows = || -> i64 {
        reader
            .query_row("SELECT count(*) FROM bindings", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(rows(), 2);
    assert_eq!(pairing.revoke(binding(1).phone), Err(Storage));
    assert_eq!(pairing.authorize(binding(1)), Err(Refused));
    reader.execute_batch("COMMIT").unwrap();
    assert_eq!(rows(), 2);

    pairing.revoke(binding(1).phone).unwrap();
    assert_eq!(rows(), 1);
}

/// Pair `binding` up to the save and return its result.
fn replace(pairing: &mut Pairing<SqliteBindingStore>, phone: u8) -> Result<(), PairingError> {
    let mut replacement = binding(phone);
    replacement.notebook = NotebookId::new([9; 32]);
    try_pair(pairing, replacement)
}

#[test]
fn a_rolled_back_save_keeps_the_previous_grant() {
    let (_folder, path) = database();
    let (mut pairing, first, _) = two_phones(&path);
    // A reader lets the writer prepare the change and then stops the commit.
    let reader = Connection::open(&path).unwrap();
    reader
        .execute_batch("BEGIN; SELECT * FROM bindings;")
        .unwrap();
    assert_eq!(
        pairing.store_mut().save(binding(3)),
        Err(SaveError::Unchanged)
    );
    assert_eq!(replace(&mut pairing, 1), Err(Storage));
    reader.execute_batch("COMMIT").unwrap();
    assert!(pairing.confirm_stored(&first));
    assert!(start(&path).authorize(binding(1)).is_ok());

    set_read_only(&path, true);
    assert_eq!(replace(&mut pairing, 1), Err(Storage));
    set_read_only(&path, false);
    assert!(pairing.confirm_stored(&first));
}

#[test]
fn both_outcomes_of_an_uncertain_commit_refuse_until_reopened_or_paired_again() {
    for (fault, committed) in [(CommitFault::Lost, false), (CommitFault::Kept, true)] {
        let (_folder, path) = database();
        let (mut pairing, first, second) = two_phones(&path);
        pairing.store_mut().commit_fault = Some(fault);
        assert_eq!(replace(&mut pairing, 1), Err(Storage));
        assert!(!pairing.is_current(&first));
        assert!(pairing.confirm_stored(&second));
        assert_eq!(pairing.authorize(binding(1)), Err(Refused));

        // Reopening reads whichever record was committed, and nothing else.
        let mut replacement = binding(1);
        replacement.notebook = NotebookId::new([9; 32]);
        let mut restarted = start(&path);
        assert_eq!(restarted.authorize(binding(1)).is_ok(), !committed);
        assert_eq!(restarted.authorize(replacement).is_ok(), committed);
        assert!(restarted.authorize(binding(2)).is_ok());

        pairing.store_mut().commit_fault = None;
        let fresh = pair(&mut pairing, binding(1));
        assert!(pairing.confirm_stored(&fresh));
        assert!(!pairing.is_current(&first));
    }
}

#[test]
fn every_revocation_commits_a_write() {
    let (_folder, path) = database();
    let mut pairing = start(&path);
    set_read_only(&path, true);
    // Nothing to delete is still not proof that an earlier failed commit became durable.
    assert_eq!(pairing.revoke(binding(1).phone), Err(Storage));
}

#[test]
fn child() {
    let Some(path) = std::env::var_os(CHILD_DATABASE) else {
        return;
    };
    let mut pairing = start(Path::new(&path));
    pairing.revoke(binding(1).phone).unwrap();
    // Writing to the handle, unlike `println!`, is never captured by the harness.
    let mut output = std::io::stdout().lock();
    writeln!(output, "{ACKNOWLEDGED}").unwrap();
    output.flush().unwrap();
    std::thread::sleep(Duration::from_secs(30));
    std::process::exit(1);
}

#[test]
fn acknowledged_revocation_survives_a_killed_process() {
    let (_folder, path) = database();
    drop(two_phones(&path));
    let module = module_path!().split_once("::").unwrap().1;
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([&format!("{module}::child"), "--exact", "--nocapture"])
        .env(CHILD_DATABASE, &path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let acknowledged = BufReader::new(child.stdout.take().unwrap())
        .lines()
        .map_while(Result::ok)
        .any(|line| line.contains(ACKNOWLEDGED));
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(acknowledged);

    let mut restarted = start(&path);
    assert_eq!(restarted.authorize(binding(1)), Err(Refused));
    assert!(restarted.authorize(binding(2)).is_ok());
}

/// Damage a valid store, then expect every operation to fail without repairing or replacing it.
fn assert_refused(damage: impl FnOnce(&Path)) {
    let (_folder, path) = database();
    let (mut pairing, ..) = two_phones(&path);
    damage(&path);
    let before = fs::read(&path).ok();

    assert_eq!(pairing.authorize(binding(2)), Err(Storage));
    let token = Token::from_secret(b"synthetic");
    assert_eq!(
        pairing.invite(
            token,
            binding(1).desktop,
            binding(1).destination,
            Duration::ZERO
        ),
        Err(Storage)
    );
    assert_eq!(pairing.revoke(binding(1).phone), Err(Storage));
    assert_eq!(fs::read(&path).ok(), before);
}

fn execute(path: &Path, sql: &str) {
    Connection::open(path).unwrap().execute_batch(sql).unwrap();
}

#[test]
fn malformed_storage_is_refused() {
    let damages = [
        "PRAGMA user_version = 2;",
        "PRAGMA application_id = 0;",
        "DROP TABLE bindings;",
        "CREATE TABLE extra (value);",
        // It would silently turn a revocation into nothing.
        "CREATE TRIGGER keep BEFORE DELETE ON bindings BEGIN SELECT RAISE(IGNORE); END;",
        "PRAGMA ignore_check_constraints = ON; UPDATE bindings SET notebook = x'00';",
        "DELETE FROM writes;",
    ];
    for sql in damages {
        assert_refused(|path| execute(path, sql));
    }
    assert_refused(|path| fs::write(path, b"not a database, only synthetic bytes").unwrap());
    assert_refused(|path| {
        let bytes = fs::read(path).unwrap();
        fs::write(path, &bytes[..bytes.len() / 2]).unwrap();
    });
}

#[test]
fn a_lost_database_is_not_recreated_while_running() {
    let (_folder, path) = database();
    let (mut pairing, ..) = two_phones(&path);
    fs::remove_file(&path).unwrap();
    assert_eq!(pairing.authorize(binding(2)), Err(Storage));
    assert_eq!(pairing.revoke(binding(1).phone), Err(Storage));
    assert!(!path.exists());
}

#[test]
fn open_refuses_what_it_cannot_trust() {
    let (folder, path) = database();
    fs::write(&path, b"not a database, only synthetic bytes").unwrap();
    assert!(SqliteBindingStore::open(&path).is_err());
    assert_eq!(
        fs::read(&path).unwrap(),
        b"not a database, only synthetic bytes"
    );

    fs::remove_file(&path).unwrap();
    execute(&path, "CREATE TABLE unrelated (value);");
    let before = fs::read(&path).unwrap();
    assert!(SqliteBindingStore::open(&path).is_err());
    assert_eq!(fs::read(&path).unwrap(), before);

    assert!(SqliteBindingStore::open(Path::new("relative.db")).is_err());
    assert!(SqliteBindingStore::open(&folder.path().join("missing/pairings.db")).is_err());
    assert!(SqliteBindingStore::open(folder.path()).is_err());
}

#[test]
fn an_interrupted_creation_can_be_finished() {
    let (_folder, path) = database();
    fs::write(&path, b"").unwrap();
    assert_eq!(start(&path).authorize(binding(1)), Err(Refused));
}

#[cfg(unix)]
#[test]
fn a_new_database_is_private_to_its_owner() {
    use std::os::unix::fs::PermissionsExt;
    let (_folder, path) = database();
    start(&path);
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
}

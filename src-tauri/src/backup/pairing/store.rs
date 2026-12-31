//! Pairing records in a private SQLite database, so that a revoked phone stays revoked after a
//! restart. A record is a grant: revoking deletes it in one committed transaction, and no other
//! copy or older grant exists to fall back to.
//!
//! Limits:
//! - If a revocation cannot be written at all, the record stays. [`Pairing::revoke`] reports the
//!   error and refuses the phone only until the app closes, so the user has to try again.
//! - If the disk fails while a commit is being made durable, the change may survive although an
//!   error was reported. A retry writes again instead of trusting what is visible. A save in
//!   that state is [`SaveError::Uncertain`]: the authority refuses the phone until it is paired
//!   again, but after a restart the new record applies if it was committed.
//! - Putting an older copy of the database back restores its grants.
//!
//! [`Pairing::revoke`]: super::Pairing::revoke

use super::{
    Binding, BindingStore, DesktopId, DestinationId, NotebookId, PhoneId, SaveError, StoreError,
};
use rusqlite::{
    Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use std::fs::OpenOptions;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Marks the file as a Jotter pairing database.
const APPLICATION_ID: i64 = 0x4a54_5052;
const VERSION: i64 = 1;
/// The wait for another connection to the file. Callers hold the pairing lock meanwhile.
const BUSY_TIMEOUT: Duration = Duration::from_secs(1);

const BINDINGS: &str = "CREATE TABLE bindings (
    phone BLOB NOT NULL PRIMARY KEY CHECK (length(phone) = 32),
    desktop BLOB NOT NULL CHECK (length(desktop) = 32),
    notebook BLOB NOT NULL CHECK (length(notebook) = 32),
    destination BLOB NOT NULL CHECK (length(destination) = 32)
) STRICT, WITHOUT ROWID";
/// One counter that every change advances, so that each acknowledged change is a real commit,
/// including the removal of a record that is already gone.
const WRITES: &str = "CREATE TABLE writes (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    count INTEGER NOT NULL
) STRICT";

/// Holds no connection and no records. Every operation opens the file and checks it again, so a
/// missing or damaged database is noticed, and nothing cached can outlive a revocation.
pub struct SqliteBindingStore {
    path: PathBuf,
    #[cfg(test)]
    commit_fault: Option<CommitFault>,
}

/// Stands in for a disk that fails during the commit of a write.
#[cfg(test)]
#[derive(Clone, Copy)]
enum CommitFault {
    /// The change is lost.
    Lost,
    /// The change is committed, and an error is reported anyway.
    Kept,
}

impl SqliteBindingStore {
    /// Open the database at an absolute path, creating it if it does not exist. Its folder must
    /// exist and be private to this app. Anything but an empty file or an intact store is refused
    /// and left as it is.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        if !path.is_absolute() {
            return Err(StoreError);
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        // SQLite gives its journal the permissions of the database.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(path) {
            Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(StoreError),
            _ => {}
        }
        let store = Self {
            path: path.into(),
            #[cfg(test)]
            commit_fault: None,
        };
        store
            .transaction(TransactionBehavior::Immediate, |transaction| {
                let empty: bool = transaction.query_row(
                    "SELECT NOT EXISTS (SELECT 1 FROM sqlite_schema)
                 AND (SELECT application_id FROM pragma_application_id) = 0
                 AND (SELECT user_version FROM pragma_user_version) = 0",
                    [],
                    |row| row.get(0),
                )?;
                if empty {
                    transaction.execute_batch(&format!(
                        "{BINDINGS}; {WRITES}; INSERT INTO writes VALUES (1, 0);
                     PRAGMA application_id = {APPLICATION_ID}; PRAGMA user_version = {VERSION};"
                    ))?;
                }
                Ok(())
            })
            .map_err(|_| StoreError)?;
        store.check_available()?;
        Ok(store)
    }

    /// Run `work` in one transaction on the existing file. Nothing is kept after an error.
    fn transaction<T>(
        &self,
        behavior: TransactionBehavior,
        work: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
    ) -> Result<T, SaveError> {
        // Until the commit is attempted, a failure cannot have changed anything.
        let unchanged = |_| SaveError::Unchanged;
        let run = || {
            let mut connection = Connection::open_with_flags(
                &self.path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(unchanged)?;
            connection.busy_timeout(BUSY_TIMEOUT).map_err(unchanged)?;
            // A commit is acknowledged only after it, and the removal of its journal, are on disk.
            connection
                .execute_batch("PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON;")
                .map_err(unchanged)?;
            let transaction = connection
                .transaction_with_behavior(behavior)
                .map_err(unchanged)?;
            let value = work(&transaction).map_err(unchanged)?;
            self.commit(transaction, behavior)?;
            Ok(value)
        };
        run()
    }

    fn commit(
        &self,
        transaction: Transaction<'_>,
        _behavior: TransactionBehavior,
    ) -> Result<(), SaveError> {
        #[cfg(test)]
        if let (TransactionBehavior::Immediate, Some(fault)) = (_behavior, self.commit_fault) {
            if matches!(fault, CommitFault::Kept) {
                transaction.commit().map_err(|_| SaveError::Unchanged)?;
            }
            return Err(SaveError::Uncertain);
        }
        transaction.commit().map_err(|error| {
            // A busy commit never started: the transaction stays open and is rolled back.
            if error.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) {
                SaveError::Unchanged
            } else {
                SaveError::Uncertain
            }
        })
    }

    /// Run `work` only on an intact store.
    fn verified<T>(
        &self,
        behavior: TransactionBehavior,
        work: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
    ) -> Result<T, StoreError> {
        self.transaction(behavior, |transaction| {
            verify(transaction)?;
            work(transaction)
        })
        .map_err(|_| StoreError)
    }

    /// Apply a change that is durable once this returns `Ok`.
    fn write(
        &self,
        change: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<usize>,
    ) -> Result<(), SaveError> {
        self.transaction(TransactionBehavior::Immediate, |transaction| {
            verify(transaction)?;
            change(transaction)?;
            transaction.execute("UPDATE writes SET count = count + 1", [])?;
            Ok(())
        })
    }
}

/// Refuse anything but exactly the expected tables with intact contents. A trigger, for one,
/// could silently undo a revocation.
fn verify(connection: &Connection) -> rusqlite::Result<()> {
    let intact: bool = connection.query_row(
        "SELECT (SELECT application_id FROM pragma_application_id) = ?1
         AND (SELECT user_version FROM pragma_user_version) = ?2
         AND (SELECT count(*) FROM sqlite_schema) = 2
         AND (SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND sql IN (?3, ?4)) = 2",
        (APPLICATION_ID, VERSION, BINDINGS, WRITES),
        |row| row.get(0),
    )?;
    // Only query the tables once they are known to be the expected ones.
    let intact = intact
        && connection.query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))? == "ok"
        && connection.query_row("SELECT count(*) FROM writes", [], |row| {
            row.get::<_, i64>(0)
        })? == 1;
    if intact {
        Ok(())
    } else {
        Err(rusqlite::Error::InvalidQuery)
    }
}

impl BindingStore for SqliteBindingStore {
    fn check_available(&self) -> Result<(), StoreError> {
        self.verified(TransactionBehavior::Deferred, |_| Ok(()))
    }

    fn find(&self, phone: PhoneId) -> Result<Option<Binding>, StoreError> {
        self.verified(TransactionBehavior::Deferred, |transaction| {
            transaction
                .query_row(
                    "SELECT desktop, notebook, destination FROM bindings WHERE phone = ?1",
                    [phone.0],
                    |row| {
                        Ok(Binding {
                            phone,
                            desktop: DesktopId(row.get(0)?),
                            notebook: NotebookId(row.get(1)?),
                            destination: DestinationId(row.get(2)?),
                        })
                    },
                )
                .optional()
        })
    }

    fn save(&mut self, binding: Binding) -> Result<(), SaveError> {
        self.write(|transaction| {
            transaction.execute(
                "INSERT INTO bindings (phone, desktop, notebook, destination)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (phone) DO UPDATE SET desktop = excluded.desktop,
                     notebook = excluded.notebook, destination = excluded.destination",
                (
                    binding.phone.0,
                    binding.desktop.0,
                    binding.notebook.0,
                    binding.destination.0,
                ),
            )
        })
    }

    fn remove(&mut self, phone: PhoneId) -> Result<(), StoreError> {
        self.write(|transaction| {
            transaction.execute("DELETE FROM bindings WHERE phone = ?1", [phone.0])
        })
        .map_err(|_| StoreError)
    }
}

#[cfg(test)]
mod tests;

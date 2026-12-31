//! Rules for pairing one phone notebook with one backup destination on this computer.
//!
//! This module only decides. The caller owns the transport, the screens, token generation and
//! where the records are stored ([`SqliteBindingStore`] keeps them on disk), and passes in one
//! monotonic clock. Keep one [`Pairing`] behind one lock for
//! the lifetime of its callbacks and authorizations. [`super::receiver::receive_backup`] holds
//! that lock from [`Pairing::confirm_stored`] until a received backup is published. Otherwise a
//! revocation could slip in between the check and the publish.

use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::Path;
use std::time::Duration;

mod store;
pub use store::SqliteBindingStore;

// Provisional limits, to be settled together with the transport and the invitation format.
pub const INVITATION_WINDOW: Duration = Duration::from_secs(120);
pub const CONFIRMATION_WINDOW: Duration = Duration::from_secs(120);
pub const MAX_FAILED_CLAIMS: u8 = 5;

/// Opaque values that must never reach logs, so `Debug` prints only the type name.
macro_rules! opaque {
    ($($(#[$doc:meta])* $name:ident),+ $(,)?) => {$(
        $(#[$doc])*
        #[derive(Clone, Copy, PartialEq, Eq, Hash)]
        pub struct $name([u8; 32]);

        impl $name {
            pub fn new(value: [u8; 32]) -> Self {
                Self(value)
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(concat!(stringify!($name), "(..)"))
            }
        }
    )+};
}

opaque! {
    /// The authenticated identity of a phone.
    PhoneId,
    /// The identity this computer presents.
    DesktopId,
    NotebookId,
    DestinationId,
    /// One authenticated connection. The transport must never reuse a value.
    SessionId,
}

impl DestinationId {
    /// Binds a pairing to a canonical path. Moving the folder requires pairing again. Replacing
    /// the folder at the same path keeps its ID. The caller passes an already canonical path.
    pub fn for_folder(canonical: &Path) -> Self {
        let mut digest = Sha256::new();
        digest.update(b"jotter backup destination v1\0");
        // Use native path bytes to avoid collapsing distinct paths through lossy UTF-8.
        digest.update(canonical.as_os_str().as_encoded_bytes());
        Self(digest.finalize().into())
    }
}

/// A digest of the one-time invitation secret. The offline model uses ordinary equality.
/// Before exposing claims to a network peer, use a vetted constant-time comparison.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Token([u8; 32]);

impl Token {
    pub fn from_secret(secret: &[u8]) -> Self {
        Self(Sha256::digest(secret).into())
    }
}

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(..)")
    }
}

/// Everything a pairing is valid for. Any difference is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Binding {
    pub phone: PhoneId,
    pub desktop: DesktopId,
    pub notebook: NotebookId,
    pub destination: DestinationId,
}

impl Binding {
    /// Separates the backups of phones and notebooks that share a folder, so one phone cannot
    /// collide with or probe another's transfer IDs. Pairing the same phone and notebook again
    /// keeps the value.
    pub(super) fn owner_tag(&self) -> String {
        let mut digest = Sha256::new();
        digest.update(b"jotter backup owner v1\0");
        digest.update(self.phone.0);
        digest.update(self.notebook.0);
        digest.finalize()[..16]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoreError;

/// What a failed save left behind.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SaveError {
    /// Proven: nothing was written, or the change was rolled back.
    Unchanged,
    /// The new record may or may not have been committed.
    Uncertain,
}

/// Durable pairing records, at most one per phone. Each write is atomic: it leaves either the
/// previous record or the new one, even when an error cannot say which.
pub trait BindingStore {
    fn check_available(&self) -> Result<(), StoreError>;
    fn find(&self, phone: PhoneId) -> Result<Option<Binding>, StoreError>;
    /// Add the record, or replace the one for the same phone. Report [`SaveError::Unchanged`]
    /// only when that is certain.
    fn save(&mut self, binding: Binding) -> Result<(), SaveError>;
    /// Removing a missing record succeeds.
    fn remove(&mut self, phone: PhoneId) -> Result<(), StoreError>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PairingError {
    /// Deliberately carries no reason, so a peer cannot tell unknown from revoked.
    Refused,
    Storage,
}

impl fmt::Display for PairingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Refused => "This pairing request was refused.",
            Self::Storage => "Pairing storage is unavailable.",
        })
    }
}

impl std::error::Error for PairingError {}

/// Names one invitation and the confirmation that follows it, so late events from an earlier
/// one cannot affect the current one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvitationId(u64);

/// A claimed invitation. Every confirmation must present the same values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Claim {
    pub invitation: InvitationId,
    pub session: SessionId,
    pub binding: Binding,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Desktop,
    Phone,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Confirmation {
    /// The other side has not confirmed yet. Nothing is saved.
    Waiting,
    /// The binding is saved.
    Paired,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Idle,
    Offered,
    Confirming { desktop: bool, phone: bool },
}

/// Permission for one transfer or status query. Revoking or re-pairing the phone ends it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Authorization {
    binding: Binding,
    issued: u64,
}

impl Authorization {
    pub fn binding(&self) -> &Binding {
        &self.binding
    }
}

#[derive(Debug)]
enum State {
    Idle,
    Offered {
        id: InvitationId,
        token: Token,
        desktop: DesktopId,
        destination: DestinationId,
        since: Duration,
        failed: u8,
    },
    Confirming {
        claim: Claim,
        since: Duration,
        desktop: bool,
        phone: bool,
    },
}

pub struct Pairing<S> {
    store: S,
    state: State,
    /// Orders invitations, authorizations and binding changes within this process.
    sequence: u64,
    /// When each phone's binding last changed. Older authorizations are stale.
    changed: HashMap<PhoneId, u64>,
    /// Phones revoked in this process. They stay refused until paired again, even if their
    /// record could not be removed.
    blocked: HashSet<PhoneId>,
}

impl<S: BindingStore> Pairing<S> {
    pub fn new(store: S) -> Self {
        Self {
            store,
            state: State::Idle,
            sequence: 0,
            changed: HashMap::new(),
            blocked: HashSet::new(),
        }
    }

    #[cfg(test)]
    pub(super) fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    pub fn status(&mut self, now: Duration) -> Status {
        self.expire(now);
        match self.state {
            State::Idle => Status::Idle,
            State::Offered { .. } => Status::Offered,
            State::Confirming { desktop, phone, .. } => Status::Confirming { desktop, phone },
        }
    }

    /// Offer one invitation. This cancels any earlier invitation or unfinished confirmation,
    /// even when storage turns out to be unavailable. Each call needs a fresh secret.
    pub fn invite(
        &mut self,
        token: Token,
        desktop: DesktopId,
        destination: DestinationId,
        now: Duration,
    ) -> Result<InvitationId, PairingError> {
        self.state = State::Idle;
        self.store
            .check_available()
            .map_err(|_| PairingError::Storage)?;
        let id = InvitationId(self.next());
        self.state = State::Offered {
            id,
            token,
            desktop,
            destination,
            since: now,
            failed: 0,
        };
        Ok(id)
    }

    /// Use up the invitation from an authenticated session. `desktop` is the identity this
    /// computer presented in that session.
    pub fn claim(
        &mut self,
        token: Token,
        session: SessionId,
        desktop: DesktopId,
        phone: PhoneId,
        notebook: NotebookId,
        now: Duration,
    ) -> Result<Claim, PairingError> {
        self.expire(now);
        let State::Offered {
            id,
            token: offered,
            desktop: offered_desktop,
            destination,
            failed,
            ..
        } = &mut self.state
        else {
            return Err(PairingError::Refused);
        };
        if token != *offered || desktop != *offered_desktop {
            *failed += 1;
            if *failed >= MAX_FAILED_CLAIMS {
                self.state = State::Idle;
            }
            return Err(PairingError::Refused);
        }
        let claim = Claim {
            invitation: *id,
            session,
            binding: Binding {
                phone,
                desktop,
                notebook,
                destination: *destination,
            },
        };
        self.state = State::Confirming {
            claim,
            since: now,
            desktop: false,
            phone: false,
        };
        Ok(claim)
    }

    /// Record one side's confirmation. The second side saves the binding. If saving fails, the
    /// attempt ends and pairing needs a new invitation. A previous binding stays usable only if
    /// nothing was written. Otherwise the phone is refused until it is paired again or the app
    /// restarts, when whatever was committed applies.
    pub fn confirm(
        &mut self,
        side: Side,
        event: &Claim,
        now: Duration,
    ) -> Result<Confirmation, PairingError> {
        self.expire(now);
        let State::Confirming {
            claim,
            desktop,
            phone,
            ..
        } = &mut self.state
        else {
            return Err(PairingError::Refused);
        };
        if claim != event {
            return Err(PairingError::Refused);
        }
        match side {
            Side::Desktop => *desktop = true,
            Side::Phone => *phone = true,
        }
        if !(*desktop && *phone) {
            return Ok(Confirmation::Waiting);
        }
        let binding = claim.binding;
        self.state = State::Idle;
        if let Err(error) = self.store.save(binding) {
            if error == SaveError::Uncertain {
                self.blocked.insert(binding.phone);
                self.end_authorizations(binding.phone);
            }
            return Err(PairingError::Storage);
        }
        self.blocked.remove(&binding.phone);
        self.end_authorizations(binding.phone);
        Ok(Confirmation::Paired)
    }

    /// Either side said no. An event from another attempt changes nothing.
    pub fn reject(&mut self, event: &Claim) -> Result<(), PairingError> {
        match &self.state {
            State::Confirming { claim, .. } if claim == event => {
                self.state = State::Idle;
                Ok(())
            }
            _ => Err(PairingError::Refused),
        }
    }

    /// Close this invitation, claimed or not. A late cancel for an earlier one does nothing.
    pub fn cancel(&mut self, invitation: InvitationId) {
        let current = match &self.state {
            State::Idle => return,
            State::Offered { id, .. } => *id,
            State::Confirming { claim, .. } => claim.invitation,
        };
        if current == invitation {
            self.state = State::Idle;
        }
    }

    /// A session closed. Only the session that is being confirmed ends the attempt.
    pub fn disconnected(&mut self, session: SessionId) {
        if matches!(&self.state, State::Confirming { claim, .. } if claim.session == session) {
            self.state = State::Idle;
        }
    }

    /// Allow a transfer or status query only for exactly the saved binding.
    pub fn authorize(&mut self, binding: Binding) -> Result<Authorization, PairingError> {
        let saved = self.store.find(binding.phone).map_err(|_| {
            self.end_authorizations(binding.phone);
            PairingError::Storage
        })?;
        if saved != Some(binding) || self.blocked.contains(&binding.phone) {
            return Err(PairingError::Refused);
        }
        Ok(Authorization {
            binding,
            issued: self.next(),
        })
    }

    /// Whether nothing in this process has ended an authorization that this instance issued.
    /// It reads memory only, so it suits frequent checks during a transfer. It does not show that
    /// the stored record still supports the authorization: see [`Pairing::confirm_stored`].
    pub fn is_current(&self, authorization: &Authorization) -> bool {
        self.changed
            .get(&authorization.binding.phone)
            .is_none_or(|changed| authorization.issued > *changed)
    }

    /// Check an authorization against the stored record too. Call this to admit a request, and
    /// while still holding the lock, before publishing or telling a peer any outcome. A missing,
    /// changed or unreadable record ends every authorization of that phone.
    pub fn confirm_stored(&mut self, authorization: &Authorization) -> bool {
        let phone = authorization.binding.phone;
        // A stale authorization must not end newer ones.
        if !self.is_current(authorization) || self.blocked.contains(&phone) {
            return false;
        }
        let stored = self.store.find(phone) == Ok(Some(authorization.binding));
        if !stored {
            self.end_authorizations(phone);
        }
        stored
    }

    /// Stop trusting a phone and end its unfinished work. After an error the phone
    /// stays refused only until the app closes, because its record remains. The caller must
    /// report the failure and let the user try again.
    pub fn revoke(&mut self, phone: PhoneId) -> Result<(), PairingError> {
        if matches!(&self.state, State::Confirming { claim, .. } if claim.binding.phone == phone) {
            self.state = State::Idle;
        }
        self.end_authorizations(phone);
        self.blocked.insert(phone);
        self.store.remove(phone).map_err(|_| PairingError::Storage)
    }

    fn end_authorizations(&mut self, phone: PhoneId) {
        let now = self.next();
        self.changed.insert(phone, now);
    }

    fn next(&mut self) -> u64 {
        self.sequence += 1;
        self.sequence
    }

    fn expire(&mut self, now: Duration) {
        let (since, window) = match &self.state {
            State::Idle => return,
            State::Offered { since, .. } => (*since, INVITATION_WINDOW),
            State::Confirming { since, .. } => (*since, CONFIRMATION_WINDOW),
        };
        // A clock that runs backwards also expires the attempt.
        if now
            .checked_sub(since)
            .is_none_or(|elapsed| elapsed >= window)
        {
            self.state = State::Idle;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use PairingError::{Refused, Storage};

    const START: Duration = Duration::from_secs(1_000);
    const TICK: Duration = Duration::from_nanos(1);
    const DESKTOP: DesktopId = DesktopId([1; 32]);
    const DESTINATION: DestinationId = DestinationId([2; 32]);
    const PHONE: PhoneId = PhoneId([3; 32]);
    const NOTEBOOK: NotebookId = NotebookId([4; 32]);
    const SESSION: SessionId = SessionId([5; 32]);
    const OTHER: [u8; 32] = [9; 32];
    const BINDING: Binding = Binding {
        phone: PHONE,
        desktop: DESKTOP,
        notebook: NOTEBOOK,
        destination: DESTINATION,
    };

    #[derive(Default)]
    struct FakeStore {
        records: HashMap<PhoneId, Binding>,
        saves: usize,
        unavailable: bool,
        fail_save: bool,
        /// Report an uncertain save. `Some(true)` means that the record was committed anyway.
        uncertain_save: Option<bool>,
        fail_remove: bool,
    }

    impl BindingStore for FakeStore {
        fn check_available(&self) -> Result<(), StoreError> {
            if self.unavailable {
                Err(StoreError)
            } else {
                Ok(())
            }
        }
        fn find(&self, phone: PhoneId) -> Result<Option<Binding>, StoreError> {
            self.check_available()?;
            Ok(self.records.get(&phone).copied())
        }
        fn save(&mut self, binding: Binding) -> Result<(), SaveError> {
            self.saves += 1;
            if self.fail_save {
                return Err(SaveError::Unchanged);
            }
            if let Some(committed) = self.uncertain_save {
                if committed {
                    self.records.insert(binding.phone, binding);
                }
                return Err(SaveError::Uncertain);
            }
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

    type Fixture = Pairing<FakeStore>;

    fn idle() -> Fixture {
        Pairing::new(FakeStore::default())
    }

    fn secret(value: &str) -> Token {
        Token::from_secret(value.as_bytes())
    }

    fn invite(pairing: &mut Fixture, token: &str) -> InvitationId {
        pairing
            .invite(secret(token), DESKTOP, DESTINATION, START)
            .unwrap()
    }

    fn claim(pairing: &mut Fixture, token: &str, now: Duration) -> Result<Claim, PairingError> {
        pairing.claim(secret(token), SESSION, DESKTOP, PHONE, NOTEBOOK, now)
    }

    fn confirming() -> (Fixture, Claim) {
        let mut pairing = idle();
        invite(&mut pairing, "right");
        let claimed = claim(&mut pairing, "right", START).unwrap();
        (pairing, claimed)
    }

    fn pair(pairing: &mut Fixture, token: &str) {
        invite(pairing, token);
        let claimed = claim(pairing, token, START).unwrap();
        pairing.confirm(Side::Phone, &claimed, START).unwrap();
        assert_eq!(
            pairing.confirm(Side::Desktop, &claimed, START),
            Ok(Confirmation::Paired)
        );
    }

    fn paired() -> Fixture {
        let mut pairing = idle();
        pair(&mut pairing, "first");
        pairing
    }

    /// Every value a confirmation carries, changed one at a time.
    fn mismatched(claim: Claim) -> [Claim; 6] {
        let with = |binding| Claim { binding, ..claim };
        let binding = claim.binding;
        [
            Claim {
                invitation: InvitationId(claim.invitation.0 + 1),
                ..claim
            },
            Claim {
                session: SessionId(OTHER),
                ..claim
            },
            with(Binding {
                phone: PhoneId(OTHER),
                ..binding
            }),
            with(Binding {
                desktop: DesktopId(OTHER),
                ..binding
            }),
            with(Binding {
                notebook: NotebookId(OTHER),
                ..binding
            }),
            with(Binding {
                destination: DestinationId(OTHER),
                ..binding
            }),
        ]
    }

    #[test]
    fn both_sides_confirm_in_either_order_and_save_once() {
        for (first, second) in [(Side::Desktop, Side::Phone), (Side::Phone, Side::Desktop)] {
            let (mut pairing, claimed) = confirming();
            assert_eq!(claimed.binding, BINDING);
            // Repeating one side never stands in for the other.
            for _ in 0..3 {
                assert_eq!(
                    pairing.confirm(first, &claimed, START),
                    Ok(Confirmation::Waiting)
                );
            }
            assert_eq!(
                pairing.status(START),
                Status::Confirming {
                    desktop: first == Side::Desktop,
                    phone: first == Side::Phone
                }
            );
            assert_eq!(pairing.store.saves, 0);
            assert_eq!(pairing.authorize(BINDING), Err(Refused));

            assert_eq!(
                pairing.confirm(second, &claimed, START),
                Ok(Confirmation::Paired)
            );
            assert_eq!(pairing.status(START), Status::Idle);
            assert!(pairing.authorize(BINDING).is_ok());

            // Replayed confirmations are stale and never save again.
            for side in [first, second] {
                assert_eq!(pairing.confirm(side, &claimed, START), Err(Refused));
            }
            assert_eq!(pairing.reject(&claimed), Err(Refused));
            assert_eq!(pairing.store.saves, 1);
        }
    }

    #[test]
    fn invitation_expires_at_exactly_two_minutes() {
        let deadline = START + Duration::from_secs(120);
        let mut pairing = idle();
        invite(&mut pairing, "right");
        assert_eq!(pairing.status(deadline - TICK), Status::Offered);
        assert!(claim(&mut pairing, "right", deadline - TICK).is_ok());

        for late in [deadline, deadline + TICK, START - TICK] {
            let mut pairing = idle();
            invite(&mut pairing, "right");
            assert_eq!(claim(&mut pairing, "right", late), Err(Refused));
            // An expired invitation stays closed even if an earlier time is reported later.
            assert_eq!(claim(&mut pairing, "right", START), Err(Refused));
        }
    }

    #[test]
    fn confirmation_gets_its_own_two_minutes() {
        let claimed_at = START + Duration::from_secs(119);
        let deadline = claimed_at + Duration::from_secs(120);
        for (now, expected) in [
            (deadline - TICK, Ok(Confirmation::Paired)),
            (deadline, Err(Refused)),
            (claimed_at - TICK, Err(Refused)),
        ] {
            let mut pairing = idle();
            invite(&mut pairing, "right");
            let claimed = claim(&mut pairing, "right", claimed_at).unwrap();
            // The first confirmation must not extend the window.
            pairing
                .confirm(Side::Phone, &claimed, deadline - TICK)
                .unwrap();
            assert_eq!(pairing.confirm(Side::Desktop, &claimed, now), expected);
            assert_eq!(pairing.status(claimed_at), Status::Idle);
            assert_eq!(pairing.store.saves, usize::from(expected.is_ok()));
        }
    }

    #[test]
    fn fifth_failed_claim_closes_the_invitation() {
        let mut pairing = idle();
        invite(&mut pairing, "right");
        for _ in 0..4 {
            assert_eq!(claim(&mut pairing, "wrong", START), Err(Refused));
            assert_eq!(pairing.status(START), Status::Offered);
        }
        assert!(claim(&mut pairing, "right", START).is_ok());

        invite(&mut pairing, "right");
        for _ in 0..5 {
            assert_eq!(claim(&mut pairing, "wrong", START), Err(Refused));
        }
        assert_eq!(pairing.status(START), Status::Idle);
        assert_eq!(claim(&mut pairing, "right", START), Err(Refused));

        // A new invitation starts a new count.
        invite(&mut pairing, "next");
        assert_eq!(claim(&mut pairing, "wrong", START), Err(Refused));
        assert_eq!(pairing.status(START), Status::Offered);
    }

    #[test]
    fn claim_through_another_desktop_identity_is_a_failed_claim() {
        let mut pairing = idle();
        invite(&mut pairing, "right");
        for _ in 0..5 {
            assert_eq!(
                pairing.claim(
                    secret("right"),
                    SESSION,
                    DesktopId(OTHER),
                    PHONE,
                    NOTEBOOK,
                    START
                ),
                Err(Refused)
            );
        }
        assert_eq!(pairing.status(START), Status::Idle);
    }

    #[test]
    fn invitation_works_once() {
        let mut pairing = idle();
        assert_eq!(claim(&mut pairing, "right", START), Err(Refused));

        let (mut pairing, claimed) = confirming();
        // A second phone with the same code cannot disturb the first.
        for _ in 0..MAX_FAILED_CLAIMS + 1 {
            assert_eq!(
                pairing.claim(
                    secret("right"),
                    SessionId(OTHER),
                    DESKTOP,
                    PhoneId(OTHER),
                    NOTEBOOK,
                    START
                ),
                Err(Refused)
            );
        }
        pairing.confirm(Side::Phone, &claimed, START).unwrap();
        pairing.confirm(Side::Desktop, &claimed, START).unwrap();
        assert_eq!(claim(&mut pairing, "right", START), Err(Refused));
        assert_eq!(pairing.store.records.len(), 1);
    }

    #[test]
    fn new_invitation_replaces_the_old_one() {
        let mut pairing = idle();
        let old = invite(&mut pairing, "old");
        let new = invite(&mut pairing, "new");
        assert_ne!(old, new);
        assert_eq!(claim(&mut pairing, "old", START), Err(Refused));
        pairing.cancel(old);
        assert_eq!(pairing.status(START), Status::Offered);
        let stale = claim(&mut pairing, "new", START).unwrap();

        // It also ends an unfinished confirmation, even on the same connection.
        invite(&mut pairing, "newest");
        assert_eq!(pairing.confirm(Side::Phone, &stale, START), Err(Refused));
        let current = claim(&mut pairing, "newest", START).unwrap();
        for side in [Side::Phone, Side::Desktop] {
            assert_eq!(pairing.confirm(side, &stale, START), Err(Refused));
        }
        assert_eq!(pairing.reject(&stale), Err(Refused));
        pairing.cancel(stale.invitation);
        assert_eq!(
            pairing.status(START),
            Status::Confirming {
                desktop: false,
                phone: false
            }
        );
        assert_eq!(
            pairing.confirm(Side::Phone, &current, START),
            Ok(Confirmation::Waiting)
        );
        assert_eq!(pairing.store.saves, 0);
    }

    #[test]
    fn confirmation_must_match_the_claim_exactly() {
        let (mut pairing, claimed) = confirming();
        pairing.confirm(Side::Phone, &claimed, START).unwrap();
        for event in mismatched(claimed) {
            assert_eq!(pairing.confirm(Side::Desktop, &event, START), Err(Refused));
            assert_eq!(pairing.reject(&event), Err(Refused));
            assert_eq!(
                pairing.status(START),
                Status::Confirming {
                    desktop: false,
                    phone: true
                }
            );
        }
        assert_eq!(pairing.store.saves, 0);
        assert_eq!(
            pairing.confirm(Side::Desktop, &claimed, START),
            Ok(Confirmation::Paired)
        );
    }

    #[test]
    fn confirmation_before_a_claim_is_refused() {
        let (_, claimed) = confirming();
        let mut pairing = idle();
        assert_eq!(pairing.confirm(Side::Phone, &claimed, START), Err(Refused));
        assert_eq!(pairing.reject(&claimed), Err(Refused));
        let id = invite(&mut pairing, "right");
        let early = Claim {
            invitation: id,
            ..claimed
        };
        assert_eq!(pairing.confirm(Side::Phone, &early, START), Err(Refused));
        assert_eq!(pairing.reject(&early), Err(Refused));
        pairing.disconnected(SESSION);
        assert_eq!(pairing.status(START), Status::Offered);
    }

    #[test]
    fn cancel_reject_and_disconnect_end_the_attempt() {
        let mut pairing = idle();
        let id = invite(&mut pairing, "right");
        pairing.cancel(id);
        assert_eq!(claim(&mut pairing, "right", START), Err(Refused));

        let endings: [fn(&mut Fixture, &Claim); 3] = [
            |pairing, claimed| pairing.cancel(claimed.invitation),
            |pairing, claimed| pairing.reject(claimed).unwrap(),
            |pairing, claimed| pairing.disconnected(claimed.session),
        ];
        for end in endings {
            let (mut pairing, claimed) = confirming();
            pairing.confirm(Side::Phone, &claimed, START).unwrap();
            pairing.disconnected(SessionId(OTHER));
            assert_ne!(pairing.status(START), Status::Idle);
            end(&mut pairing, &claimed);
            assert_eq!(pairing.status(START), Status::Idle);
            assert_eq!(
                pairing.confirm(Side::Desktop, &claimed, START),
                Err(Refused)
            );
            assert_eq!(claim(&mut pairing, "right", START), Err(Refused));
            assert_eq!(pairing.store.saves, 0);
        }
    }

    #[test]
    fn unavailable_storage_offers_nothing_and_authorizes_nothing() {
        let mut pairing = paired();
        invite(&mut pairing, "old");
        pairing.store.unavailable = true;
        assert_eq!(
            pairing.invite(secret("new"), DESKTOP, DESTINATION, START),
            Err(Storage)
        );
        assert_eq!(pairing.status(START), Status::Idle);
        for token in ["old", "new"] {
            assert_eq!(claim(&mut pairing, token, START), Err(Refused));
        }
        // The failure looks the same for known and unknown phones.
        let unknown = Binding {
            phone: PhoneId(OTHER),
            ..BINDING
        };
        assert_eq!(pairing.authorize(BINDING), Err(Storage));
        assert_eq!(pairing.authorize(unknown), Err(Storage));
    }

    #[test]
    fn failed_save_is_never_paired_and_keeps_the_previous_binding() {
        let mut pairing = paired();
        let running = pairing.authorize(BINDING).unwrap();
        invite(&mut pairing, "second");
        let replacement = pairing
            .claim(
                secret("second"),
                SESSION,
                DESKTOP,
                PHONE,
                NotebookId(OTHER),
                START,
            )
            .unwrap();
        pairing.store.fail_save = true;
        pairing.confirm(Side::Phone, &replacement, START).unwrap();
        assert_eq!(
            pairing.confirm(Side::Desktop, &replacement, START),
            Err(Storage)
        );
        assert_eq!(pairing.status(START), Status::Idle);
        assert_eq!(pairing.authorize(replacement.binding), Err(Refused));
        assert!(pairing.authorize(BINDING).is_ok());
        assert!(pairing.is_current(&running));

        // A retry needs a new invitation, not another confirmation.
        pairing.store.fail_save = false;
        assert_eq!(
            pairing.confirm(Side::Desktop, &replacement, START),
            Err(Refused)
        );
        assert_eq!(pairing.store.records[&PHONE], BINDING);
    }

    #[test]
    fn uncertain_save_ends_all_rights_of_that_phone_until_paired_again() {
        for committed in [false, true] {
            let mut pairing = paired();
            let other = Binding {
                phone: PhoneId(OTHER),
                ..BINDING
            };
            pairing.store.records.insert(other.phone, other);
            let running = pairing.authorize(BINDING).unwrap();
            let unrelated = pairing.authorize(other).unwrap();
            invite(&mut pairing, "second");
            let replacement = pairing
                .claim(
                    secret("second"),
                    SESSION,
                    DESKTOP,
                    PHONE,
                    NotebookId(OTHER),
                    START,
                )
                .unwrap();
            pairing.store.uncertain_save = Some(committed);
            pairing.confirm(Side::Phone, &replacement, START).unwrap();
            assert_eq!(
                pairing.confirm(Side::Desktop, &replacement, START),
                Err(Storage)
            );

            assert_eq!(pairing.status(START), Status::Idle);
            assert_eq!(
                pairing.confirm(Side::Desktop, &replacement, START),
                Err(Refused)
            );
            assert!(!pairing.is_current(&running));
            assert!(!pairing.confirm_stored(&running));
            assert_eq!(pairing.authorize(BINDING), Err(Refused));
            assert_eq!(pairing.authorize(replacement.binding), Err(Refused));
            assert!(pairing.confirm_stored(&unrelated));

            // A later save that certainly wrote nothing does not lift the block.
            pairing.store.uncertain_save = None;
            pairing.store.fail_save = true;
            invite(&mut pairing, "third");
            let claimed = claim(&mut pairing, "third", START).unwrap();
            pairing.confirm(Side::Phone, &claimed, START).unwrap();
            assert_eq!(
                pairing.confirm(Side::Desktop, &claimed, START),
                Err(Storage)
            );
            assert_eq!(pairing.authorize(BINDING), Err(Refused));
            assert_eq!(pairing.authorize(replacement.binding), Err(Refused));

            pairing.store.fail_save = false;
            pair(&mut pairing, "fourth");
            let fresh = pairing.authorize(BINDING).unwrap();
            assert!(pairing.confirm_stored(&fresh));
            assert!(!pairing.is_current(&running));
        }
    }

    #[test]
    fn a_stored_record_that_no_longer_matches_ends_authorizations() {
        let mut pairing = paired();
        let first = pairing.authorize(BINDING).unwrap();
        let second = pairing.authorize(BINDING).unwrap();
        // Asking for another binding is refused without touching what was issued.
        let other = Binding {
            notebook: NotebookId(OTHER),
            ..BINDING
        };
        assert_eq!(pairing.authorize(other), Err(Refused));
        assert!(pairing.confirm_stored(&first));

        pairing.store.unavailable = true;
        assert_eq!(pairing.authorize(BINDING), Err(Storage));
        pairing.store.unavailable = false;
        assert!(!pairing.is_current(&first));
        assert!(!pairing.is_current(&second));

        let third = pairing.authorize(BINDING).unwrap();
        pairing.store.records.clear();
        assert!(!pairing.confirm_stored(&third));
        pairing.store.records.insert(PHONE, BINDING);
        assert!(!pairing.is_current(&third));

        // A stale authorization does not end newer ones.
        let newer = pairing.authorize(BINDING).unwrap();
        assert!(!pairing.confirm_stored(&third));
        assert!(pairing.is_current(&newer));
    }

    #[test]
    fn replacement_takes_effect_only_after_both_confirm() {
        let mut pairing = paired();
        let running = pairing.authorize(BINDING).unwrap();
        invite(&mut pairing, "second");
        let replacement = pairing
            .claim(
                secret("second"),
                SESSION,
                DESKTOP,
                PHONE,
                NotebookId(OTHER),
                START,
            )
            .unwrap();
        pairing.confirm(Side::Desktop, &replacement, START).unwrap();
        assert!(pairing.is_current(&running));
        assert!(pairing.authorize(BINDING).is_ok());

        pairing.confirm(Side::Phone, &replacement, START).unwrap();
        assert!(!pairing.is_current(&running));
        assert_eq!(pairing.authorize(BINDING), Err(Refused));
        assert!(pairing.authorize(replacement.binding).is_ok());
        assert_eq!(pairing.store.records.len(), 1);
    }

    #[test]
    fn every_part_of_the_binding_must_match() {
        let mut pairing = paired();
        for binding in [
            Binding {
                phone: PhoneId(OTHER),
                ..BINDING
            },
            Binding {
                desktop: DesktopId(OTHER),
                ..BINDING
            },
            Binding {
                notebook: NotebookId(OTHER),
                ..BINDING
            },
            Binding {
                destination: DestinationId(OTHER),
                ..BINDING
            },
        ] {
            assert_eq!(pairing.authorize(binding), Err(Refused));
        }
        assert!(pairing.authorize(BINDING).is_ok());
    }

    #[test]
    fn revocation_ends_running_work_and_looks_like_an_unknown_phone() {
        let mut pairing = paired();
        let other = Binding {
            phone: PhoneId(OTHER),
            ..BINDING
        };
        pairing.store.records.insert(other.phone, other);
        let running = pairing.authorize(BINDING).unwrap();
        let unrelated = pairing.authorize(other).unwrap();
        assert!(pairing.is_current(&running));

        pairing.revoke(PHONE).unwrap();
        assert!(!pairing.is_current(&running));
        assert!(pairing.is_current(&unrelated));
        let unknown = Binding {
            phone: PhoneId([8; 32]),
            ..BINDING
        };
        assert_eq!(pairing.authorize(BINDING), pairing.authorize(unknown));
        assert_eq!(pairing.authorize(BINDING), Err(Refused));
        pairing.revoke(PHONE).unwrap();

        // Pairing again allows new work but never revives the old.
        pair(&mut pairing, "again");
        assert!(!pairing.is_current(&running));
        let fresh = pairing.authorize(BINDING).unwrap();
        assert!(pairing.is_current(&fresh));
    }

    #[test]
    fn revocation_cancels_only_that_phones_confirmation() {
        let (mut pairing, claimed) = confirming();
        pairing.confirm(Side::Phone, &claimed, START).unwrap();
        pairing.revoke(PhoneId(OTHER)).unwrap();
        assert_ne!(pairing.status(START), Status::Idle);
        pairing.revoke(PHONE).unwrap();
        assert_eq!(pairing.status(START), Status::Idle);
        assert_eq!(
            pairing.confirm(Side::Desktop, &claimed, START),
            Err(Refused)
        );
        assert_eq!(pairing.store.saves, 0);
    }

    #[test]
    fn failed_revocation_is_reported_and_still_blocks() {
        let mut pairing = paired();
        let running = pairing.authorize(BINDING).unwrap();
        pairing.store.fail_remove = true;
        assert_eq!(pairing.revoke(PHONE), Err(Storage));
        assert!(!pairing.is_current(&running));
        assert_eq!(pairing.authorize(BINDING), Err(Refused));

        // A failed new pairing does not lift the block. A completed one does.
        invite(&mut pairing, "second");
        let claimed = claim(&mut pairing, "second", START).unwrap();
        pairing.confirm(Side::Phone, &claimed, START).unwrap();
        pairing.store.fail_save = true;
        assert_eq!(
            pairing.confirm(Side::Desktop, &claimed, START),
            Err(Storage)
        );
        assert_eq!(pairing.authorize(BINDING), Err(Refused));
        pairing.store.fail_save = false;
        pair(&mut pairing, "third");
        assert!(pairing.authorize(BINDING).is_ok());

        assert_eq!(pairing.revoke(PHONE), Err(Storage));
        pairing.store.fail_remove = false;
        pairing.revoke(PHONE).unwrap();
        assert!(pairing.store.records.is_empty());
    }

    #[test]
    fn restart_forgets_the_invitation_but_keeps_the_binding() {
        let mut pairing = paired();
        invite(&mut pairing, "right");
        let claimed = claim(&mut pairing, "right", START).unwrap();
        pairing.confirm(Side::Phone, &claimed, START).unwrap();

        let mut restarted = Pairing::new(pairing.store);
        assert_eq!(restarted.status(START), Status::Idle);
        assert_eq!(
            restarted.confirm(Side::Desktop, &claimed, START),
            Err(Refused)
        );
        assert!(restarted.authorize(BINDING).is_ok());
    }

    #[test]
    fn diagnostics_hide_every_value() {
        let (mut pairing, claimed) = confirming();
        let confirming = format!("{:?} {claimed:?}", pairing.state);
        invite(&mut pairing, "right");
        let offered = format!("{:?}", pairing.state);
        let mut pairing = paired();
        let authorized = format!("{:?}", pairing.authorize(BINDING).unwrap());
        for text in [&confirming, &offered, &authorized] {
            assert!(text.contains("DesktopId(..)"), "{text}");
            assert!(!text.contains('['), "{text}");
        }
        assert!(offered.contains("Token(..)"));
        assert_eq!(Refused.to_string(), "This pairing request was refused.");
        assert_eq!(Storage.to_string(), "Pairing storage is unavailable.");
    }
}

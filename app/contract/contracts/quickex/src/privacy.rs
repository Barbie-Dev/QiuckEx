//! Field-level privacy and retention reference for on-chain state.
//!
//! This module owns the account privacy flag and the key-rotation record. The
//! table below is the authoritative inventory of the fields persisted here and
//! is kept in sync with the published privacy/retention reference. Fields that
//! are not listed here must be treated as *unknown* and flagged for review
//! rather than assumed absent.
//!
//! | Field | Category | Purpose | Retention | Deletion behavior |
//! |-------|----------|---------|-----------|-------------------|
//! | `PrivacyEnabled(owner)` (typed flag) | Profile / privacy preference | Records whether the account opted into privacy | Persistent; retained for the lifetime of the account | Overwritten on each toggle; removed only via account-level deletion |
//! | `PRIVACY_ENABLED_KEY` + `owner` (legacy flag) | Profile / privacy preference | Backward-compatible read of the pre-typed flag | Persistent; read-only fallback | Removed on the next [`set_privacy`] write once the typed flag is set |
//! | `KeyRotation(owner).new_key` | Key rotation metadata | Identifies the replacement key handle | Persistent until the record is replaced by a later rotation | Overwritten by the next announced rotation |
//! | `KeyRotation(owner).announced_at` | Key rotation metadata | Ledger sequence the rotation was announced | Persistent with the record | Overwritten with the record |
//! | `KeyRotation(owner).activates_at` | Key rotation metadata | Ledger sequence the rotation became active | Persistent with the record | Overwritten with the record |
//! | `KeyRotation(owner).grace_ends_at` | Key rotation metadata | Ledger sequence the old key stops being valid | Persistent with the record | Overwritten with the record |
//! | `KeyRotation(owner).activated` | Key rotation metadata | Whether the rotation has been activated | Persistent with the record | Overwritten with the record |
//! | `KeyRotation(owner).revoked` | Key rotation metadata | Whether the rotation has been revoked | Persistent with the record | Overwritten with the record |
//! | `KeyRotation(owner).key_epoch` | Key rotation metadata | Monotonic epoch bound to the active key | Persistent; incremented strictly on activation | Overwritten with the record |
//! | `KeyRotationNonce(owner)` | Replay protection | Last consumed rotation nonce | Persistent; monotonic | Never decreased; overwritten only by a strictly greater nonce |
//!
//! Retention notes:
//! - All fields above live in persistent contract storage keyed by the account
//!   address; none are written to logs or events beyond the identifiers and
//!   ledger sequences already emitted by the privacy and rotation events.
//! - No signing material, private keys, or secrets are stored or exposed by
//!   this module. `new_key` is an opaque key *handle* (`Symbol`), not key
//!   material, and must never be populated with secret bytes.
//! - Unknown or newly added fields are flagged for review in the inventory
//!   rather than assumed absent.

use crate::errors::QuickexError;
use crate::events::publish_privacy_toggled;
use crate::storage::{DataKey, PRIVACY_ENABLED_KEY};
use soroban_sdk::{Address, Env, Symbol};

/// Grace period (in ledgers) during which the old key remains valid after a
/// rotation is activated.
const KEY_ROTATION_GRACE_LEDGERS: u32 = 17_280;

/// Minimum cooldown (in ledgers) between announcing and activating a rotation.
///
/// This window gives the account owner time to revoke a compromised rotation
/// before it can take effect.
const KEY_ROTATION_COOLDOWN_LEDGERS: u32 = 1_728;

/// Status of a pending or completed key rotation for an account.
///
/// Retention: persisted under [`DataKey::KeyRotation`] for the account and
/// overwritten by each subsequent rotation. Deletion: the record is replaced,
/// never partially cleared, so readers always observe a consistent snapshot.
/// No signing material is stored here; `new_key` is an opaque handle only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyRotationStatus {
    /// The new key that will (or does) replace the old key.
    ///
    /// This is an opaque key handle, not key material. Retention: kept with the
    /// rotation record; overwritten by the next rotation.
    pub new_key: Symbol,
    /// Ledger sequence at which the rotation was announced.
    ///
    /// Retention: kept with the rotation record; overwritten by the next
    /// rotation.
    pub announced_at: u32,
    /// Ledger sequence at which the rotation becomes active.
    ///
    /// Retention: kept with the rotation record; overwritten by the next
    /// rotation.
    pub activates_at: u32,
    /// Ledger sequence at which the old key stops being valid.
    ///
    /// Retention: kept with the rotation record; overwritten by the next
    /// rotation.
    pub grace_ends_at: u32,
    /// Whether the rotation has been activated.
    ///
    /// Retention: kept with the rotation record; overwritten by the next
    /// rotation.
    pub activated: bool,
    /// Whether the rotation has been revoked.
    ///
    /// Retention: kept with the rotation record; overwritten by the next
    /// rotation.
    pub revoked: bool,
    /// Monotonic key-rotation epoch for the account.
    ///
    /// Incremented strictly on [`activate_key_rotation`]. Retention: kept with
    /// the rotation record; overwritten by the next rotation.
    pub key_epoch: u32,
}

fn key_rotation_key(owner: &Address) -> DataKey {
    DataKey::KeyRotation(owner.clone())
}

/// Storage key for the per-account rotation nonce.
///
/// Retention: persistent and monotonic; the value is only ever overwritten by a
/// strictly greater nonce (see [`announce_key_rotation`]). Deletion: never
/// cleared while the account exists, so replay protection is preserved.
fn key_rotation_nonce_key(owner: &Address) -> DataKey {
    DataKey::KeyRotationNonce(owner.clone())
}

fn read_key_rotation(env: &Env, owner: &Address) -> Option<KeyRotationStatus> {
    env.storage().persistent().get(&key_rotation_key(owner))
}

fn read_key_rotation_nonce(env: &Env, owner: &Address) -> u64 {
    env.storage()
        .persistent()
        .get(&key_rotation_nonce_key(owner))
        .unwrap_or(0)
}

fn write_key_rotation_nonce(env: &Env, owner: &Address, nonce: u64) {
    env.storage()
        .persistent()
        .set(&key_rotation_nonce_key(owner), &nonce);
}

/// Announce a key rotation for an account.
///
/// The rotation is recorded but not yet active. The old key remains valid until
/// [`activate_key_rotation`] is called and the grace period elapses. The
/// `nonce` must be strictly greater than the last consumed nonce to prevent
/// replay.
pub fn announce_key_rotation(
    env: &Env,
    owner: Address,
    new_key: Symbol,
    nonce: u64,
) -> Result<(), QuickexError> {
    owner.require_auth();

    let last_nonce = read_key_rotation_nonce(env, &owner);
    if nonce <= last_nonce {
        return Err(QuickexError::InvalidNonce);
    }

    if let Some(existing) = read_key_rotation(env, &owner) {
        if !existing.revoked && !existing.activated {
            return Err(QuickexError::KeyRotationAlreadyAnnounced);
        }
    }

    let now = env.ledger().sequence();
    let key_epoch = read_key_rotation(env, &owner)
        .map(|existing| existing.key_epoch)
        .unwrap_or(0);
    let status = KeyRotationStatus {
        new_key: new_key.clone(),
        announced_at: now,
        activates_at: now.saturating_add(KEY_ROTATION_COOLDOWN_LEDGERS),
        grace_ends_at: now.saturating_add(KEY_ROTATION_GRACE_LEDGERS),
        activated: false,
        revoked: false,
        key_epoch,
    };

    env.storage()
        .persistent()
        .set(&key_rotation_key(&owner), &status);
    write_key_rotation_nonce(env, &owner, nonce);

    publish_key_rotation_announced(env, owner, new_key, nonce, key_epoch);
    Ok(())
}

/// Activate a previously announced key rotation.
///
/// Once activated, the old key remains valid until `grace_ends_at`. Activation
/// is rejected until the cooldown window announced by [`announce_key_rotation`]
/// has elapsed.
pub fn activate_key_rotation(env: &Env, owner: Address, nonce: u64) -> Result<(), QuickexError> {
    owner.require_auth();

    let last_nonce = read_key_rotation_nonce(env, &owner);
    if nonce <= last_nonce {
        return Err(QuickexError::InvalidNonce);
    }

    let mut status = read_key_rotation(env, &owner).ok_or(QuickexError::KeyRotationNotFound)?;
    if status.revoked {
        return Err(QuickexError::KeyRotationRevoked);
    }
    if status.activated {
        return Err(QuickexError::KeyRotationAlreadyActivated);
    }

    let now = env.ledger().sequence();
    if now < status.activates_at {
        return Err(QuickexError::KeyRotationCooldownActive);
    }

    status.activated = true;
    status.activates_at = now;
    status.grace_ends_at = now.saturating_add(KEY_ROTATION_GRACE_LEDGERS);
    status.key_epoch = status.key_epoch.saturating_add(1);

    env.storage()
        .persistent()
        .set(&key_rotation_key(&owner), &status);
    write_key_rotation_nonce(env, &owner, nonce);

    publish_key_rotation_activated(env, owner, status.new_key, nonce, status.key_epoch);
    Ok(())
}

/// Revoke a pending key rotation.
///
/// Clears the pending rotation state without altering the active key or the
/// account's `key_epoch`.
pub fn revoke_key_rotation(env: &Env, owner: Address, nonce: u64) -> Result<(), QuickexError> {
    owner.require_auth();

    let last_nonce = read_key_rotation_nonce(env, &owner);
    if nonce <= last_nonce {
        return Err(QuickexError::InvalidNonce);
    }

    let mut status = read_key_rotation(env, &owner).ok_or(QuickexError::KeyRotationNotFound)?;
    if status.activated {
        return Err(QuickexError::KeyRotationAlreadyActivated);
    }
    if status.revoked {
        return Err(QuickexError::KeyRotationRevoked);
    }

    status.revoked = true;

    env.storage()
        .persistent()
        .set(&key_rotation_key(&owner), &status);
    write_key_rotation_nonce(env, &owner, nonce);

    publish_key_rotation_revoked(env, owner, status.new_key, nonce, status.key_epoch);
    Ok(())
}

/// Return the current key-rotation status for an account, including the
/// monotonic `key_epoch` bound to the active key.
pub fn get_key_rotation_status(env: &Env, owner: Address) -> Option<KeyRotationStatus> {
    read_key_rotation(env, &owner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Ledger;
    use soroban_sdk::{Address, Env, Symbol};

    fn setup() -> (Env, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let owner = Address::generate(&env);
        (env, owner)
    }

    #[test]
    fn premature_activation_is_rejected() {
        let (env, owner) = setup();
        let key = Symbol::new(&env, "new_key");
        announce_key_rotation(&env, owner.clone(), key, 1).unwrap();

        let result = activate_key_rotation(&env, owner.clone(), 2);
        assert_eq!(result, Err(QuickexError::KeyRotationCooldownActive));
    }

    #[test]
    fn revocation_during_cooldown_clears_pending_state() {
        let (env, owner) = setup();
        let key = Symbol::new(&env, "new_key");
        announce_key_rotation(&env, owner.clone(), key, 1).unwrap();

        revoke_key_rotation(&env, owner.clone(), 2).unwrap();

        let status = get_key_rotation_status(&env, owner.clone()).unwrap();
        assert!(status.revoked);
        assert!(!status.activated);
        assert_eq!(status.key_epoch, 0);

        let result = activate_key_rotation(&env, owner.clone(), 3);
        assert_eq!(result, Err(QuickexError::KeyRotationRevoked));
    }

    #[test]
    fn key_epoch_increments_monotonically() {
        let (env, owner) = setup();
        let key = Symbol::new(&env, "new_key");

        announce_key_rotation(&env, owner.clone(), key.clone(), 1).unwrap();
        env.ledger().set_sequence_number(KEY_ROTATION_COOLDOWN_LEDGERS + 1);
        activate_key_rotation(&env, owner.clone(), 2).unwrap();
        assert_eq!(get_key_rotation_status(&env, owner.clone()).unwrap().key_epoch, 1);

        announce_key_rotation(&env, owner.clone(), key, 3).unwrap();
        env.ledger()
            .set_sequence_number(KEY_ROTATION_COOLDOWN_LEDGERS * 2 + 2);
        activate_key_rotation(&env, owner.clone(), 4).unwrap();
        assert_eq!(get_key_rotation_status(&env, owner.clone()).unwrap().key_epoch, 2);
    }
//! Canonical privacy state (Issue #862 / SC-W8-01).
//!
//! `contracts/quickex` historically exposed two independent privacy APIs that
//! could disagree about the same account: a numeric level (`enable_privacy` /
//! `privacy_status`) and a boolean flag (`set_privacy` / `get_privacy`). The
//! boolean flag is the one actually consulted by contract logic elsewhere
//! (e.g. the privacy-aware escrow view), so it is chosen here as the single
//! authoritative representation, stored under [`DataKey::PrivacyEnabled`].
//!
//! `enable_privacy` / `privacy_status` are kept as thin shims that read and
//! write through the exact same functions as `set_privacy` / `get_privacy`
//! (`0` = disabled, `1` = enabled), so the two call styles can never observe
//! contradictory state. Legacy data written before this change (either the
//! pre-typed-key boolean, or the deprecated numeric level) is transparently
//! migrated: reads fall back to it when the canonical key is unset, and any
//! write through this module clears it so the account converges permanently
//! onto the canonical key.
use crate::errors::QuickexError;
use crate::events::publish_privacy_toggled;
use crate::storage::{self, DataKey, PRIVACY_ENABLED_KEY};
use soroban_sdk::{Address, Env, Symbol, Vec};

fn legacy_privacy_key(env: &Env, owner: &Address) -> (Symbol, Address) {
    (Symbol::new(env, PRIVACY_ENABLED_KEY), owner.clone())
}

fn typed_privacy_key(owner: &Address) -> DataKey {
    DataKey::PrivacyEnabled(owner.clone())
}

/// Resolve the current privacy flag for an account, falling back through
/// every legacy representation in priority order. Never mutates storage.
fn read_privacy_flag(env: &Env, owner: &Address) -> bool {
    let typed_key = typed_privacy_key(owner);
    if let Some(enabled) = env.storage().persistent().get(&typed_key) {
        return enabled;
    }

    if let Some(enabled) = env
        .storage()
        .persistent()
        .get(&legacy_privacy_key(env, owner))
    {
        return enabled;
    }

    storage::get_privacy_level(env, owner)
        .map(|level| level > 0)
        .unwrap_or(false)
}

/// Whether the account has ever touched any privacy representation
/// (canonical, legacy boolean, or deprecated numeric level).
fn has_any_privacy_state(env: &Env, owner: &Address) -> bool {
    env.storage().persistent().has(&typed_privacy_key(owner))
        || env
            .storage()
            .persistent()
            .has(&legacy_privacy_key(env, owner))
        || storage::get_privacy_level(env, owner).is_some()
}

/// Write the canonical flag and migrate away every legacy representation for
/// this account, so a later read can never fall back to stale data.
fn write_canonical(env: &Env, owner: &Address, enabled: bool) {
    env.storage()
        .persistent()
        .set(&typed_privacy_key(owner), &enabled);

    let legacy_key = legacy_privacy_key(env, owner);
    if env.storage().persistent().has(&legacy_key) {
        env.storage().persistent().remove(&legacy_key);
    }
    storage::clear_privacy_level(env, owner);
}

/// Enable or disable privacy for an account (canonical entrypoint).
///
/// Reads the current state first and returns [`QuickexError::PrivacyAlreadySet`]
/// if the requested value matches the current value. Otherwise persists the new
/// state and publishes a [`crate::events::publish_privacy_toggled`] event.
pub fn set_privacy(env: &Env, owner: Address, enabled: bool) -> Result<(), QuickexError> {
    owner.require_auth();

    let current = read_privacy_flag(env, &owner);
    if current == enabled {
        return Err(QuickexError::PrivacyAlreadySet);
    }

    write_canonical(env, &owner, enabled);
    publish_privacy_toggled(env, owner, enabled);
    Ok(())
}

/// Return the current boolean privacy state for an account.
///
/// Defaults to `false` if never set.
pub fn get_privacy(env: &Env, owner: Address) -> bool {
    read_privacy_flag(env, &owner)
}

/// Deprecated numeric-level shim over the canonical boolean state.
///
/// `privacy_level` must be `0` (disabled) or `1` (enabled); any other value
/// returns [`QuickexError::InvalidPrivacyLevel`]. Delegates entirely to
/// [`set_privacy`], so it shares its auth requirement, idempotency error, and
/// event — the two entrypoints can never disagree. Also appends the
/// requested level to the account's audit history for callers still relying
/// on [`privacy_history`].
pub fn enable_privacy(
    env: &Env,
    account: Address,
    privacy_level: u32,
) -> Result<bool, QuickexError> {
    let enabled = match privacy_level {
        0 => false,
        1 => true,
        _ => return Err(QuickexError::InvalidPrivacyLevel),
    };

    set_privacy(env, account.clone(), enabled)?;
    storage::add_privacy_history(env, &account, privacy_level);
    Ok(enabled)
}

/// Deprecated numeric-level shim over the canonical boolean state.
///
/// Returns `None` if the account has never touched any privacy entrypoint,
/// otherwise projects the canonical flag back into `{0, 1}` so it can never
/// disagree with [`get_privacy`].
pub fn privacy_status(env: &Env, account: Address) -> Option<u32> {
    if !has_any_privacy_state(env, &account) {
        return None;
    }
    Some(read_privacy_flag(env, &account) as u32)
}

/// Deprecated audit log of the latest 64 levels requested via [`enable_privacy`].
///
/// Newest first, bounded by [`storage::MAX_PRIVACY_HISTORY`] on both reads and
/// writes. Older entries are discarded; this log never determines privacy state.
pub fn privacy_history(env: &Env, account: Address) -> Vec<u32> {
    storage::get_privacy_history(env, &account)
}

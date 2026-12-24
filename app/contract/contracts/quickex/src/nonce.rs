//! # Signature Replay Protection & Nonce Registry (Domain Separation v2)
//!
//! Provides replay protection for any signature-based flow by enforcing:
//!
//! 1. **Per-(signer, action) nonce uniqueness** — each `(signer, nonce, action)`
//!    tuple can only be consumed once. Replaying the same nonce for the same
//!    action fails with [`QuickexError::NonceAlreadyUsed`].
//!
//! 2. **Expiry window** — the signed message carries a `valid_until` ledger
//!    timestamp. Submitting after that timestamp fails with
//!    [`QuickexError::SignatureExpired`].
//!
//! 3. **Domain separation v2** — the canonical payload that callers sign
//!    includes the contract address, network passphrase, **and action type**,
//!    so a signature produced for one method / contract / network cannot be
//!    replayed on another.
//!
//! ## Canonical Signed Payload Envelope (v2)
//!
//! Off-chain signers MUST construct the payload as:
//!
//! ```text
//! payload = concat(
//!     DOMAIN_TAG,                       // 28 bytes: "QUICKEX::SIGNED_PAYLOAD::v2"
//!     be32(len(contract_id_xdr)),       // 4 bytes
//!     contract_id_xdr,                  // variable (currently 52 bytes for Address)
//!     be32(len(network_passphrase)),    // 4 bytes
//!     network_passphrase_bytes,         // variable
//!     be32(len(action_type)),           // 4 bytes
//!     action_type_bytes,                // variable (e.g. "WITHDRAW")
//!     be64(nonce),                      // 8 bytes
//!     be64(valid_until),                // 8 bytes
//! )
//! signed_hash = SHA256(payload)
//! ```
//!
//! ## Usage
//!
//! ```rust,ignore
//! // Off-chain: build payload per the spec above, sign signed_hash with ed25519.
//!
//! // On-chain, call before processing the signed action:
//! nonce::verify_and_consume(
//!     &env,
//!     &signer,
//!     nonce,
//!     valid_until,
//!     ActionType::Withdraw,
//! )?;
//! ```
//!
//! ## Storage
//!
//! Consumed nonces are stored under [`NonceKey::Used`]`(signer, nonce, action)`
//! in **persistent** storage with a 6-month TTL. This prevents the registry
//! from growing unboundedly while still covering any realistic replay window.
//!
//! ## Migration (v1 → v2)
//!
//! - The old [`NonceKey::UsedV1`]`(signer, nonce)` key format is retained for
//!   backward-compatible reads during the transition period.
//! - The legacy [`domain_prefix_v1`] helper is still exported for test fixtures
//!   that may contain v1 signatures.
//! - New code MUST use [`build_canonical_payload`] and [`verify_and_consume`]
//!   with an explicit [`ActionType`].

use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env};

use crate::errors::QuickexError;
use crate::storage::{LEDGER_THRESHOLD, SIX_MONTHS_IN_LEDGERS};

// ---------------------------------------------------------------------------
// Domain separation constants
// ---------------------------------------------------------------------------

/// Domain separation tag for v2 signed payloads.
///
/// Bump the version suffix if the canonical payload encoding ever changes
/// to guarantee that old and new signatures cannot collide.
pub const SIGNED_PAYLOAD_DOMAIN_TAG: &[u8] = b"QUICKEX::SIGNED_PAYLOAD::v2";

// ---------------------------------------------------------------------------
// Action type — method-level domain separation
// ---------------------------------------------------------------------------

/// Identifies which contract method a signature is bound to.
///
/// Each variant corresponds to a unique action tag, preventing a signature
/// produced for one method from being accepted by another.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum ActionType {
    Withdraw,
    Refund,
    Dispute,
    ResolveDispute,
    VoteForDispute,
    ResolveDisputeMultiSig,
    Deposit,
    DepositWithCommitment,
    DepositPartial,
    PartialPayment,
    StealthDeposit,
    StealthWithdraw,
    SetPrivacy,
    Upgrade,
    /// Multi-sig deposit (`lib.rs::deposit_multi_sig`).
    DepositMultiSig,
    /// Batch deposit (`lib.rs::batch_create`).
    BatchCreate,
    /// Batch release / withdraw (`lib.rs::batch_release`).
    BatchRelease,
    /// Batch refund (`lib.rs::batch_refund`).
    BatchRefund,
}

// NOTE ON VARIANT ORDER
// The enum's XDR discriminants are part of the persistent
// `NonceKey::Used(signer, nonce, action)` key, so a new variant MUST be
// appended last. Inserting one anywhere else would silently re-map nonces that
// were already consumed under the old numbering and re-open their replay
// window for every signature ever issued. Append only — never reorder, never
// insert.

impl ActionType {
    /// Returns the byte-encoded action tag used in the canonical payload.
    pub fn as_bytes(&self) -> &'static [u8] {
        match self {
            ActionType::Withdraw => b"WITHDRAW",
            ActionType::Refund => b"REFUND",
            ActionType::Dispute => b"DISPUTE",
            ActionType::ResolveDispute => b"RESOLVE_DISPUTE",
            ActionType::VoteForDispute => b"VOTE_FOR_DISPUTE",
            ActionType::ResolveDisputeMultiSig => b"RESOLVE_DISPUTE_MULTI_SIG",
            ActionType::Deposit => b"DEPOSIT",
            ActionType::DepositWithCommitment => b"DEPOSIT_WITH_COMMITMENT",
            ActionType::DepositPartial => b"DEPOSIT_PARTIAL",
            ActionType::PartialPayment => b"PARTIAL_PAYMENT",
            ActionType::StealthDeposit => b"STEALTH_DEPOSIT",
            ActionType::StealthWithdraw => b"STEALTH_WITHDRAW",
            ActionType::SetPrivacy => b"SET_PRIVACY",
            ActionType::Upgrade => b"UPGRADE",
            ActionType::DepositMultiSig => b"DEPOSIT_MULTI_SIG",
            ActionType::BatchCreate => b"BATCH_CREATE",
            ActionType::BatchRelease => b"BATCH_RELEASE",
            ActionType::BatchRefund => b"BATCH_REFUND",
        }
    }
}

// ---------------------------------------------------------------------------
// Storage key
// ---------------------------------------------------------------------------

/// Storage key for a consumed nonce.
///
/// Stored as `(signer_address, nonce_value, action_type) → true` in
/// persistent storage.
///
/// # Migration
///
/// [`UsedV1`] retains the legacy `(signer, nonce)` key layout so that any
/// nonces consumed before the v2 upgrade are still recognised.  All new
/// writes use [`Used`].
#[contracttype]
#[derive(Clone)]
pub enum NonceKey {
    /// Marks that `signer` has consumed `nonce` for `action` (v2 layout).
    Used(Address, u64, ActionType),
    /// Marks that `signer` has consumed `nonce` (legacy v1 layout).
    UsedV1(Address, u64),
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Verify that `nonce` has not been used by `signer` for `action` and that
/// the current ledger timestamp is strictly before `valid_until`, then mark
/// the nonce as consumed.
///
/// # Errors
///
/// | Error | Condition |
/// |-------|-----------|
/// | [`QuickexError::NonceAlreadyUsed`] | `(signer, nonce, action)` already consumed |
/// | [`QuickexError::SignatureExpired`] | `env.ledger().timestamp() >= valid_until` |
pub fn verify_and_consume(
    env: &Env,
    signer: &Address,
    nonce: u64,
    valid_until: u64,
    action: ActionType,
) -> Result<(), QuickexError> {
    if env.ledger().timestamp() >= valid_until {
        return Err(QuickexError::SignatureExpired);
    }

    let legacy_key = NonceKey::UsedV1(signer.clone(), nonce);
    if env.storage().persistent().has(&legacy_key) {
        return Err(QuickexError::NonceAlreadyUsed);
    }

    let key = NonceKey::Used(signer.clone(), nonce, action);
    if env.storage().persistent().has(&key) {
        return Err(QuickexError::NonceAlreadyUsed);
    }

    env.storage().persistent().set(&key, &true);
    env.storage()
        .persistent()
        .extend_ttl(&key, LEDGER_THRESHOLD, SIX_MONTHS_IN_LEDGERS);

    Ok(())
}

/// Returns `true` if `(signer, nonce, action)` has already been consumed.
///
/// Legacy v1 `(signer, nonce)` records are also treated as consumed so replay
/// protection remains effective across contract upgrades.
pub fn is_nonce_used(env: &Env, signer: &Address, nonce: u64, action: ActionType) -> bool {
    let legacy_key = NonceKey::UsedV1(signer.clone(), nonce);
    if env.storage().persistent().has(&legacy_key) {
        return true;
    }

    let key = NonceKey::Used(signer.clone(), nonce, action);
    env.storage().persistent().has(&key)
}

// ---------------------------------------------------------------------------
// Domain-separation helpers
// ---------------------------------------------------------------------------

/// Build the canonical v2 signed payload envelope.
///
/// Returns the full byte payload that off-chain signers MUST hash with SHA256
/// to obtain the digest they sign. The encoding is:
///
/// ```text
/// DOMAIN_TAG ("QUICKEX::SIGNED_PAYLOAD::v2")
/// || be32(len(contract_id_xdr)) || contract_id_xdr
/// || be32(len(network_id))      || network_id
/// || be32(len(action_type))     || action_type
/// || be64(nonce)
/// || be64(valid_until)
/// ```
///
/// `contract_id_xdr` is the XDR encoding of `env.current_contract_address()`
/// and `network_id` is `env.ledger().network_id()` (the 32-byte network
/// passphrase hash). Binding both values guarantees that a signature
/// authorized on one network or contract cannot be replayed on another.
pub fn build_canonical_payload(
    env: &Env,
    action: ActionType,
    nonce: u64,
    valid_until: u64,
) -> Bytes {
    let mut payload = Bytes::new(env);

    // Domain tag
    payload.append_slice(SIGNED_PAYLOAD_DOMAIN_TAG);

    // Contract address (chain-ID binding)
    let contract_id = env.current_contract_address().to_xdr(env);
    payload.append_slice(&(contract_id.len() as u32).to_be_bytes());
    payload.append(&contract_id);

    // Network ID (network passphrase binding)
    let network_id = env.ledger().network_id();
    payload.append_slice(&(network_id.len() as u32).to_be_bytes());
    payload.append_slice(&network_id.to_array());

    // Action type
    let action_bytes = action.as_bytes();
    payload.append_slice(&(action_bytes.len() as u32).to_be_bytes());
    payload.append_slice(action_bytes);

    // Nonce and expiry
    payload.append_slice(&nonce.to_be_bytes());
    payload.append_slice(&valid_until.to_be_bytes());

    payload
}

/// Hash the canonical v2 payload with SHA256.
///
/// This is the digest that off-chain signers sign and that on-chain
/// verification compares against.
pub fn hash_canonical_payload(
    env: &Env,
    action: ActionType,
    nonce: u64,
    valid_until: u64,
) -> BytesN<32> {
    let payload = build_canonical_payload(env, action, nonce, valid_until);
    env.crypto().sha256(&payload).into()
}

/// Legacy v1 domain prefix retained for backward compatibility with existing
/// test fixtures. New code MUST use [`build_canonical_payload`].
pub fn domain_prefix_v1(env: &Env) -> Bytes {
    let mut prefix = Bytes::new(env);
    prefix.append_slice(b"QUICKEX::SIGNED_PAYLOAD::v1");
    prefix
}

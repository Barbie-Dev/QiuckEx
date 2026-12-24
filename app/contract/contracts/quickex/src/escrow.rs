//! Escrow core logic: deposit, withdraw, and refund.
//!
//! # State Machine
//!
//! ```text
//! [*] --> Pending  : deposit() / deposit_with_commitment() / deposit_multi_sig()
//! Pending --> Spent    : withdraw(proof)  [current_time < expires_at OR no expiry]
//! Pending --> Refunded : refund(owner)    [current_time >= expires_at]
//! Pending --> Disputed : dispute()        [any participant can call]
//! Disputed --> Spent   : resolve_dispute() [arbiter decides for recipient]
//! Disputed --> Refunded: resolve_dispute() [arbiter decides for owner]
//!
//! Multi-sig escrow (created by deposit_multi_sig, arbiter_threshold > 0):
//! Disputed --> Spent/Refunded: resolve_dispute_multi_sig()  [fresh votes >= quorum]
//! Disputed --> Refunded: resolve_dispute_timeout()         [deadline passed, quorum missed]
//! ```
//!
//! # Time-lock Invariants
//!
//! These invariants are strictly enforced and must hold at all times:
//!
//! **INV-1 (No early withdrawal):**
//!   If `expires_at > 0` and `env.ledger().timestamp() >= expires_at`,
//!   `withdraw` MUST fail with `EscrowExpired`. There is no override.
//!
//! **INV-2 (No early refund):**
//!   `refund` MUST fail with `EscrowNotExpired` unless BOTH:
//!   - `expires_at > 0` (escrow was created with a timeout), AND
//!   - `env.ledger().timestamp() >= expires_at` (timeout has been reached).
//!
//!  A non-expiring escrow (`expires_at == 0`) can NEVER be refunded via `refund`.
//!
//! **INV-3 (Overflow-safe expiry):**
//!   `expires_at` is always computed via `saturating_add` to prevent u64 overflow.
//!   An `expires_at` of `u64::MAX` is treated as effectively non-expiring for
//!   withdrawal but will never satisfy the `>= expires_at` refund condition in
//!   practice, as the ledger timestamp cannot reach `u64::MAX`.
//!
//! **INV-4 (Disputed funds are locked):**
//!   Neither `withdraw` nor `refund` may succeed while status is `Disputed`.
//!   Only `resolve_dispute` (arbiter-gated) can move funds out of `Disputed`.
//!
//! **INV-5 (Terminal states are final):**
//!   Once status is `Spent` or `Refunded`, no further state transitions are
//!   permitted. All entry points check this before any other logic.
//!
//! **INV-6 (Multi-sig is quorum-only):**
//!   An escrow with `arbiter_threshold > 0` can only leave `Disputed` through
//!   `resolve_dispute_multi_sig` or `resolve_dispute_timeout`. `resolve_dispute`
//!   refuses it even for a caller holding the global `Arbiter` role, so no
//!   single address can settle a dispute the depositor required a quorum for.
//!
//! ## Asset Type Handling
//!
//! This module supports both Native XLM and Stellar Asset Contract (SAC) tokens:
//! - **Native XLM**: Uses the native lumens asset. The token address will be the stellar
//!   network's native asset identifier.
//! - **SAC Tokens**: Uses wrapped tokens via Stellar Asset Contracts (e.g., USDC, custom tokens).
//!
//! The contract uses the standardized `soroban_sdk::token::Client` which works uniformly across
//! both asset types. No special wrap/unwrap logic is needed as Soroban handles this transparently.
//!
//! Guard rails:
//! - `withdraw` fails with [`EscrowExpired`] if `expires_at > 0` and `now >= expires_at`.
//! - `withdraw` fails with [`AlreadySpent`] if status is not `Pending`.
//! - `withdraw` fails if escrow is `Disputed` (funds locked during dispute).
//! - `refund` fails with [`EscrowNotExpired`] if `expires_at == 0` or `now < expires_at`.
//! - Both fail with [`AlreadySpent`] if status is not `Pending`.
//! - `refund` fails with [`InvalidOwner`] if caller ≠ `entry.owner`.
//! - `dispute` requires an assigned arbitration authority: a single `arbiter`,
//!   or a non-empty `arbiters` set in multi-sig mode (`arbiter_threshold > 0`).
//! - `resolve_dispute` can only be called by the assigned arbiter, and never
//!   for a multi-sig escrow (INV-6).
//!
//! # Arbiter fee on dispute resolution
//!
//! A dispute resolved *for the recipient* pays a fee, and when the escrow's
//! token has a per-asset `arbiter_bps > 0` config, part of that fee is owed to
//! the arbiters. Resolving *for the owner* is a refund and always charges no
//! fee, on both the single- and multi-sig paths (as does
//! `resolve_dispute_timeout`, which only ever resolves for the owner).
//!
//! Who is owed differs only because the two resolution paths have different
//! authority models:
//!
//! | Path | Authority model | Arbiter fee recipient |
//! |------|-----------------|-----------------------|
//! | [`resolve_dispute`] | Arbiter-gated; caller is necessarily the authorized arbiter | The calling arbiter, whole share |
//! | [`resolve_dispute_multi_sig`] | Permissionless; any address may submit once quorum is met | The arbiters whose fresh votes decided the outcome, split equally |
//!
//! In both cases the rule is the same: the fee goes to the arbiters that
//! decided the case. It cannot be the submitting caller in the multi-sig case —
//! there is no arbiter behind that address, so paying it would let anyone
//! front-run a resolution to collect the fee.

use soroban_sdk::{token, Address, Bytes, BytesN, Env, Vec};

use crate::{
    admin, commitment, dispute_quorum,
    errors::QuickexError,
    escrow_id, events, fee_router, hook,
    nonce::{self, ActionType},
    storage::{
        count_dispute_votes, extend_escrow_storage_ttl, get_asset_compatibility, get_dispute_vote,
        get_escrow, get_escrow_id_mapping, has_dispute_vote, has_escrow, put_dispute_vote,
        put_escrow, put_escrow_id_mapping, remove_escrow,
        count_dispute_votes, get_dispute_vote, get_escrow, get_escrow_id_mapping, has_dispute_vote,
        has_escrow, put_dispute_vote, put_escrow, put_escrow_id_mapping, remove_escrow,
    },
    types::{
        AssetCompatibility, DisputeVote, EscrowEntry, EscrowStatus, HookEventKind,
        RefundEligibility, RefundEligibilityReason, Role,
    },
};

/// Maximum supported decimal precision for SAC assets.
pub const MAX_ASSET_DECIMALS: u32 = 18;
/// Minimum supported decimal precision for SAC assets.
pub const MIN_ASSET_DECIMALS: u32 = 0;
=======

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Returns `true` when an escrow has expired according to the ledger clock.
///
/// Enforces INV-2: an escrow with `expires_at == 0` is considered non-expiring
/// and will NEVER return `true` here, making it ineligible for `refund`.
///
/// Enforces INV-1: once this returns `true`, `withdraw` is permanently blocked.
fn is_expired(env: &Env, entry: &EscrowEntry) -> bool {
    // expires_at == 0 means no timeout was set — never expired
    if entry.expires_at == 0 {
        return false;
    }
    env.ledger().timestamp() >= entry.expires_at
}

/// Returns `true` when an escrow is still within its valid withdrawal window.
///
/// Enforces INV-1: withdrawal is only valid if the escrow has NOT expired.
/// A non-expiring escrow (`expires_at == 0`) is always within its window.
fn is_within_window(env: &Env, entry: &EscrowEntry) -> bool {
    !is_expired(env, entry)
}

/// Validates the asset against the SAC compatibility matrix and enforces
/// per-asset deposit bounds.
///
/// Returns the compatibility record on success. Rejects assets that are not
/// registered, disabled, have out-of-range decimal precision, or whose deposit
/// amount falls outside the configured `[min_deposit, max_deposit]` bounds.
fn validate_asset_compatibility(
    env: &Env,
    token: &Address,
    amount_paid: i128,
) -> Result<AssetCompatibility, QuickexError> {
    let compat = get_asset_compatibility(env, token).ok_or(QuickexError::UnsupportedAsset)?;

    if !compat.allowed {
        return Err(QuickexError::AssetNotAllowed);
    }

    if compat.decimals < MIN_ASSET_DECIMALS || compat.decimals > MAX_ASSET_DECIMALS {
        return Err(QuickexError::UnsupportedAsset);
    }

    if compat.min_deposit > 0 && amount_paid < compat.min_deposit {
        return Err(QuickexError::InvalidAmount);
    }

    if compat.max_deposit > 0 && amount_paid > compat.max_deposit {
        return Err(QuickexError::InvalidAmount);
    }

    Ok(compat)
}

/// Performs a token transfer from `from` to the contract while verifying that
/// the contract's balance delta equals `amount` (rejecting fee-on-transfer or
/// rebasing tokens unless the asset is marked `fee_exempt`).
///
/// Enforces INV-01 (Conservation of Value): if the received delta differs from
/// `amount` and the asset is not fee-exempt, the deposit is rejected before any
/// state is persisted.
fn transfer_and_verify(
    env: &Env,
    token_client: &token::Client,
    from: &Address,
    amount: i128,
    compat: &AssetCompatibility,
) -> Result<(), QuickexError> {
    let contract = env.current_contract_address();
    let balance_before = token_client.balance(&contract);

    token_client.transfer(from, &contract, &amount);

    let balance_after = token_client.balance(&contract);
    let delta = balance_after.saturating_sub(balance_before);

    if delta != amount && !compat.fee_exempt {
        return Err(QuickexError::FeeOnTransferNotSupported);
    }

    Ok(())
}

/// Validates and computes `expires_at` from `timeout_secs`.
///
/// Enforces INV-3: uses `saturating_add` to prevent u64 overflow. If the
/// result saturates to `u64::MAX`, we reject it explicitly — a timeout so
/// large it overflows is almost certainly a caller error, and allowing
/// `u64::MAX` as `expires_at` would create an escrow that can never be
/// refunded (timestamp can never reach `u64::MAX`) while also permanently
/// blocking withdrawal (INV-1 check: `now >= u64::MAX` is always false for
/// any real ledger). We surface this as `InvalidTimeout` instead of
/// silently creating a broken escrow.
fn compute_expires_at(env: &Env, timeout_secs: u64) -> Result<u64, QuickexError> {
    if timeout_secs == 0 {
        return Ok(0); // non-expiring
    }
    let now = env.ledger().timestamp();
    let expires_at = now.saturating_add(timeout_secs);

    // Guard against saturated overflow: if the result is u64::MAX it means
    // timeout_secs was unreasonably large — reject it explicitly.
    if expires_at == u64::MAX {
        return Err(QuickexError::InvalidTimeout);
    }

    Ok(expires_at)
}

/// Whether the caller has already satisfied `require_auth` for an address
/// within the current invocation frame.
///
/// Soroban authorizes an `(address, contract)` pair at most once per frame and
/// fails the second attempt with `Auth(ExistingValue)` ("frame is already
/// authorized"). A batch therefore cannot simply call `require_auth` per item:
/// two items owned by the same address would abort. The batch entry points
/// instead authorize every *distinct* address exactly once, up front — before
/// any state is mutated — and then run each item with [`AuthMode::Recorded`].
///
/// Collecting authorization up front also means a missing signature fails the
/// whole transaction before any token has moved, rather than part-way through.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AuthMode {
    /// The shared body must call `require_auth` for this address.
    Required,
    /// The enclosing entry point already recorded auth for this address in
    /// this frame.
    Recorded,
}

// ---------------------------------------------------------------------------
// deposit
// ---------------------------------------------------------------------------

/// Shared tail for every deposit variant: write the entry, pull the funds,
/// emit `EscrowDeposited`, and fire the `Create` hook.
///
/// All four deposit entrypoints funnel through here so the storage write,
/// the token transfer, the event payload, and the hook call can never drift
/// apart between the single-arbiter and multi-sig paths.
///
/// `transfer_amount` is the amount actually pulled from `owner` (the initial
/// payment for a partially funded escrow); `entry.amount_due` and
/// `entry.amount_paid` carry the amounts the event reports.
fn commit_new_escrow(
    env: &Env,
    entry: EscrowEntry,
    commitment: &BytesN<32>,
    owner: Address,
    transfer_amount: i128,
) {
    let token_address = entry.token.clone();
    let commitment_bytes: Bytes = commitment.clone().into();

    put_escrow(env, &commitment_bytes, &entry);

    let token_client = token::Client::new(env, &token_address);
    token_client.transfer(&owner, env.current_contract_address(), &transfer_amount);

    events::publish_escrow_deposited(
        env,
        commitment.clone(),
        owner.clone(),
        token_address.clone(),
        entry.amount_due,
        entry.amount_paid,
        entry.expires_at,
    );

    hook::invoke_hooks(
        env,
        HookEventKind::Create,
        commitment,
        owner,
        token_address,
        transfer_amount,
        0,
    );
}

/// Shared per-item body for every deposit variant — the single source of truth
/// for "validate → derive commitment → write entry → pull funds → emit → hook".
///
/// Both the single-item [`deposit`] and the batched `batch::batch_create` call
/// this, so the storage write, the token transfer, the event payload, and the
/// hook invocation can never drift apart between the two. `action` supplies the
/// domain-separation tag for the replay-protection nonce, so a signature minted
/// for a single deposit can never be replayed against a batch (or vice versa).
///
/// Returns the escrow commitment on success.
#[allow(clippy::too_many_arguments)]
pub(crate) fn deposit_item(
    env: &Env,
    token: Address,
    amount: i128,
    owner: Address,
    salt: Bytes,
    timeout_secs: u64,
    arbiter: Option<Address>,
    nonce_val: u64,
    valid_until: u64,
    action: ActionType,
    auth: AuthMode,
) -> Result<BytesN<32>, QuickexError> {
    if amount <= 0 {
        return Err(QuickexError::InvalidAmount);
    }

    if auth == AuthMode::Required {
        owner.require_auth();
    }

    nonce::verify_and_consume(env, &owner, nonce_val, valid_until, action)?;

    // INV-3: validated, overflow-safe expiry computation
    let expires_at = compute_expires_at(env, timeout_secs)?;

    // SAC compatibility matrix: validate asset + per-asset deposit bounds
    // before any state mutation.
    let compat = validate_asset_compatibility(env, &token, amount)?;

    // Issue #304: deterministic escrow id over the full creation payload.
    // If an identical request has already been recorded, return the
    // existing commitment instead of creating a duplicate escrow.
    let escrow_id =
        escrow_id::derive_escrow_id(env, &token, amount, &owner, &salt, timeout_secs, &arbiter)?;
    if let Some(existing) = get_escrow_id_mapping(env, &escrow_id) {
        return Ok(existing);
    }

    let (commitment, legacy_commitment) =
        commitment::amount_commitment_hashes(env, &owner, amount, &salt)?;
    let now = env.ledger().timestamp();

    let commitment_bytes: Bytes = commitment.clone().into();
    if has_escrow(env, &commitment_bytes) {
        return Err(QuickexError::CommitmentAlreadyExists);
    }
    if legacy_commitment != commitment {
        let legacy_commitment_bytes: Bytes = legacy_commitment.into();
        if has_escrow(env, &legacy_commitment_bytes) {
            return Err(QuickexError::CommitmentAlreadyExists);
        }
    }
    // Atomicity: perform the token transfer BEFORE any storage write so a
    // failed transfer leaves no escrow entry or id mapping behind. Also verify
    // the received balance delta to reject fee-on-transfer tokens (INV-01).
    transfer_and_verify(env, &token_client, &owner, amount, &compat)?;

    let entry = EscrowEntry {
        token, // moved
        amount_due: amount,
        amount_paid: amount, // Initial payment is the full amount
        owner: owner.clone(),
        status: EscrowStatus::Pending,
        created_at: now,
        expires_at,
        arbiter,
        arbiters: Vec::new(env),
        arbiter_threshold: 0,
        disputed_at: 0,
    };

    put_escrow_id_mapping(env, &escrow_id, &commitment);
    commit_new_escrow(env, entry, &commitment, owner, amount);

    Ok(commitment)
}

/// Deposit funds and create an escrow entry keyed by `SHA256(owner || amount_due || salt)`.
///
/// - Transfers `amount` from `owner` to the contract.
/// - Sets `amount_due` to the target amount and `amount_paid` to the initial payment.
/// - Sets status to `Pending`.
/// - If `timeout_secs > 0`, the escrow expires `timeout_secs` seconds after creation.
///   Pass `0` for a non-expiring escrow.
/// - Optionally sets an `arbiter` who can resolve disputes.
/// - Optionally stores a memo (max 1024 bytes).
///
/// # Errors
/// - [`InvalidAmount`] – amount ≤ 0.
/// - [`InvalidSalt`] – salt > 1024 bytes.
/// - [`InvalidToken`] – `token` is not a valid contract address.
/// - [`Overflow`] – arithmetic overflow while computing amounts.
///
/// # Atomicity
/// The token transfer is performed before any storage write. If the transfer
/// fails, no escrow entry, id mapping, or event is produced.
#[allow(clippy::too_many_arguments)]
pub fn deposit(
    env: &Env,
    token: Address,
    amount: i128,
    owner: Address,
    salt: Bytes,
    timeout_secs: u64,
    arbiter: Option<Address>,
    memo: Option<soroban_sdk::String>,
    nonce_val: u64,
    valid_until: u64,
) -> Result<BytesN<32>, QuickexError> {
    deposit_item(
        env,
        token,
        amount,
        owner,
        salt,
        timeout_secs,
        arbiter,
        nonce_val,
        valid_until,
        ActionType::Deposit,
        AuthMode::Required,
    )
}

// ---------------------------------------------------------------------------
// deposit_with_commitment
// ---------------------------------------------------------------------------

/// Deposit using a pre-generated 32-byte commitment hash.
///
/// - Validates commitment uniqueness.
/// - If `timeout_secs > 0`, the escrow expires after that many seconds.
/// - Optionally sets an `arbiter` who can resolve disputes.
/// - Optionally stores a memo (max 1024 bytes).
///
/// # Errors
/// - [`InvalidAmount`] – amount ≤ 0.
/// - [`CommitmentAlreadyExists`] – commitment already in storage.
/// - [`InvalidTimeout`] – timeout_secs would overflow u64 when added to now.
/// - [`InvalidToken`] – `token` is not a valid contract address.
///
/// # Atomicity
/// The token transfer is performed before any storage write. If the transfer
/// fails, no escrow entry or event is produced.
#[allow(clippy::too_many_arguments)]
pub fn deposit_with_commitment(
    env: &Env,
    from: Address,
    token: Address,
    amount: i128,
    commitment: BytesN<32>,
    timeout_secs: u64,
    arbiter: Option<Address>,
    memo: Option<soroban_sdk::String>,
    nonce_val: u64,
    valid_until: u64,
) -> Result<(), QuickexError> {
    if amount <= 0 {
        return Err(QuickexError::InvalidAmount);
    }

    from.require_auth();

    nonce::verify_and_consume(
        env,
        &from,
        nonce_val,
        valid_until,
        ActionType::DepositWithCommitment,
    )?;

    // INV-3: validated, overflow-safe expiry computation
    let expires_at = compute_expires_at(env, timeout_secs)?;

    // SAC compatibility matrix: validate asset + per-asset deposit bounds
    // before any state mutation.
    let compat = validate_asset_compatibility(env, &token, amount)?;

    // optimized: convert commitment once, move args into entry
    let commitment_bytes: Bytes = commitment.clone().into();
    if has_escrow(env, &commitment_bytes) {
        return Err(QuickexError::CommitmentAlreadyExists);
    }

    let token_client = token::Client::new(env, &token);
    transfer_and_verify(env, &token_client, &from, amount, &compat)?;

    let now = env.ledger().timestamp();

    let entry = EscrowEntry {
        token, // moved
        amount_due: amount,
        amount_paid: amount, // Initial payment is the full amount
        owner: from.clone(),
        status: EscrowStatus::Pending,
        created_at: now,
        expires_at,
        arbiter,
        arbiters: Vec::new(env),
        arbiter_threshold: 0,
        disputed_at: 0,
        memo,
        milestones: Vec::new(env),
    };

    commit_new_escrow(env, entry, &commitment, from, amount);

    Ok(())
}

// ---------------------------------------------------------------------------
// deposit_partial
// ---------------------------------------------------------------------------

/// Deposit funds and create an escrow entry with a target amount higher than the initial payment.
///
/// - Transfers `initial_payment` from `owner` to the contract.
/// - Sets `amount_due` to the target amount and `amount_paid` to the initial payment.
/// - Sets status to `Pending`.
/// - If `timeout_secs > 0`, the escrow expires `timeout_secs` seconds after creation.
///   Pass `0` for a non-expiring escrow.
/// - Optionally sets an `arbiter` who can resolve disputes.
/// - Optionally stores a memo (max 1024 bytes).
/// - Tracks milestones for partial payment progress.
///
/// # Errors
/// - [`InvalidAmount`] – initial_payment ≤ 0 or amount_due ≤ 0.
/// - [`Overpayment`] – initial_payment exceeds amount_due.
/// - [`InvalidSalt`] – salt > 1024 bytes.
/// - [`InvalidToken`] – `token` is not a valid contract address.
///
/// # Atomicity
/// The token transfer is performed before any storage write. If the transfer
/// fails, no escrow entry or event is produced.
#[allow(clippy::too_many_arguments)]
pub fn deposit_partial(
    env: &Env,
    token: Address,
    amount_due: i128,
    initial_payment: i128,
    owner: Address,
    salt: Bytes,
    timeout_secs: u64,
    arbiter: Option<Address>,
    memo: Option<soroban_sdk::String>,
    milestones: Vec<crate::types::Milestone>,
    nonce_val: u64,
    valid_until: u64,
) -> Result<BytesN<32>, QuickexError> {
    if initial_payment <= 0 {
        return Err(QuickexError::InvalidAmount);
    }
    if amount_due <= 0 {
        return Err(QuickexError::InvalidAmount);
    }
    if initial_payment > amount_due {
        return Err(QuickexError::Overpayment);
    }

    owner.require_auth();

    nonce::verify_and_consume(
        env,
        &owner,
        nonce_val,
        valid_until,
        ActionType::DepositPartial,
    )?;

    // INV-3: validated, overflow-safe expiry computation
    let expires_at = compute_expires_at(env, timeout_secs)?;

    // SAC compatibility matrix: validate asset + per-asset deposit bounds
    // before any state mutation.
    let compat = validate_asset_compatibility(env, &token, initial_payment)?;

    let commitment = commitment::create_amount_commitment(env, owner.clone(), amount_due, salt)?;
    let now = env.ledger().timestamp();

    let token_client = token::Client::new(env, &token);
    let commitment_bytes: Bytes = commitment.clone().into();

    // Atomicity: transfer first so a failed transfer leaves no escrow entry.
    // Also verify the received balance delta to reject fee-on-transfer tokens.
    transfer_and_verify(env, &token_client, &owner, initial_payment, &compat)?;

    let entry = EscrowEntry {
        token, // moved
        amount_due,
        amount_paid: initial_payment,
        owner: owner.clone(),
        status: EscrowStatus::Pending,
        created_at: now,
        expires_at,
        arbiter,
        arbiters: Vec::new(env),
        arbiter_threshold: 0,
        disputed_at: 0,
        memo,
        milestones,
    };

    commit_new_escrow(env, entry, &commitment, owner, initial_payment);

    Ok(commitment)
}

// ---------------------------------------------------------------------------
// deposit_multi_sig
// ---------------------------------------------------------------------------

/// Deposit funds and create an escrow arbitrated by a set of arbiters
/// (M-of-N), the only entrypoint that puts an escrow into multi-sig mode.
///
/// - Transfers `amount` from `owner` to the contract and stores the escrow
///   under the same amount commitment as [`deposit`].
/// - Sets `arbiter_threshold = arbiter_threshold` and `arbiters = arbiters`;
///   the legacy single `arbiter` field stays `None`, because in multi-sig
///   mode the threshold — not one named address — is the authority.
/// - If `timeout_secs > 0`, the escrow expires `timeout_secs` seconds after
///   creation. Pass `0` for a non-expiring escrow.
///
/// Multi-sig mode is what makes [`vote_for_dispute`],
/// [`resolve_dispute_multi_sig`], and [`resolve_dispute_timeout`] reachable:
/// they all require `arbiter_threshold > 0`, and this is the only path that
/// can set it.
///
/// # Arbiter-set validation
///
/// [`dispute_quorum::validate_arbiter_set`] runs before any state is written
/// and rejects an empty or oversized set, a threshold outside
/// `1..=arbiters.len()`, and duplicate addresses (a duplicate would let one
/// arbiter's single vote be counted twice and meet the quorum alone). All of
/// those surface as [`QuorumOutOfBounds`].
///
/// # Idempotency
///
/// Like [`deposit`], a repeated request returns the existing commitment
/// instead of erroring. The deterministic escrow id binds the arbiter set and
/// threshold ([`escrow_id::derive_multi_sig_escrow_id`]), so a request that
/// names *different* arbiters is a different escrow rather than a silent
/// re-submission of the earlier one.
///
/// # Errors
/// - [`InvalidAmount`] – amount ≤ 0.
/// - [`InvalidSalt`] – salt > 1024 bytes.
/// - [`QuorumOutOfBounds`] – arbiter set or threshold violates the bounds above.
/// - [`CommitmentAlreadyExists`] – an escrow already exists for this commitment.
#[allow(clippy::too_many_arguments)]
pub fn deposit_multi_sig(
    env: &Env,
    token: Address,
    amount: i128,
    owner: Address,
    salt: Bytes,
    timeout_secs: u64,
    arbiters: Vec<Address>,
    arbiter_threshold: u32,
    nonce_val: u64,
    valid_until: u64,
) -> Result<BytesN<32>, QuickexError> {
    if amount <= 0 {
        return Err(QuickexError::InvalidAmount);
    }

    // Reject a malformed arbiter set before spending a nonce or touching the
    // token balance, so a bad call can never leave a half-created escrow.
    dispute_quorum::validate_arbiter_set(&arbiters, arbiter_threshold)?;

    owner.require_auth();

    nonce::verify_and_consume(
        env,
        &owner,
        nonce_val,
        valid_until,
        ActionType::DepositMultiSig,
    )?;

    // INV-3: validated, overflow-safe expiry computation
    let expires_at = compute_expires_at(env, timeout_secs)?;

    // Issue #304: deterministic escrow id over the full creation payload,
    // including the arbiter set — otherwise a re-submission with different
    // arbiters would resolve to the earlier escrow's commitment.
    let escrow_id = escrow_id::derive_multi_sig_escrow_id(
        env,
        &token,
        amount,
        &owner,
        &salt,
        timeout_secs,
        &arbiters,
        arbiter_threshold,
    )?;
    if let Some(existing) = get_escrow_id_mapping(env, &escrow_id) {
        return Ok(existing);
    }

    let (commitment, legacy_commitment) =
        commitment::amount_commitment_hashes(env, &owner, amount, &salt)?;
    let commitment_bytes: Bytes = commitment.clone().into();
    if has_escrow(env, &commitment_bytes) {
        return Err(QuickexError::CommitmentAlreadyExists);
    }
    if legacy_commitment != commitment {
        let legacy_commitment_bytes: Bytes = legacy_commitment.into();
        if has_escrow(env, &legacy_commitment_bytes) {
            return Err(QuickexError::CommitmentAlreadyExists);
        }
    }

    let now = env.ledger().timestamp();
    let entry = EscrowEntry {
        token, // moved
        amount_due: amount,
        amount_paid: amount,
        owner: owner.clone(),
        status: EscrowStatus::Pending,
        created_at: now,
        expires_at,
        // Multi-sig authority lives in `arbiters` + `arbiter_threshold`.
        arbiter: None,
        arbiters,
        arbiter_threshold,
        disputed_at: 0,
    };

    put_escrow_id_mapping(env, &escrow_id, &commitment);
    commit_new_escrow(env, entry, &commitment, owner, amount);

    Ok(commitment)
}

// ---------------------------------------------------------------------------
// partial_payment
// ---------------------------------------------------------------------------

/// Make a partial payment towards an existing escrow.
///
/// - Transfers `payment_amount` from `payer` to the contract.
/// - Increments `amount_paid` by the payment amount.
/// - Updates milestone completion status based on cumulative payment.
/// - Rejects overpayment (payment_amount > remaining amount due).
/// - Emits a `PartialPayment` event.
/// - Emits `MilestoneCompleted` events for milestones that are now complete.
/// - If payment completes the escrow (amount_paid == amount_due), emits `EscrowFinalized`.
///
/// # Errors
/// - [`InvalidAmount`] – payment_amount ≤ 0.
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`AlreadySpent`] – escrow already in a terminal state.
/// - [`EscrowExpired`] – escrow has passed its expiry.
/// - [`Overpayment`] – payment_amount exceeds the remaining amount due.
/// - [`Overflow`] – arithmetic overflow while accumulating `amount_paid`.
///
/// # Atomicity
/// The token transfer is performed before mutating `amount_paid` or emitting
/// events. If the transfer fails, the escrow is left unchanged.
pub fn partial_payment(
    env: &Env,
    commitment: BytesN<32>,
    payer: Address,
    payment_amount: i128,
    nonce_val: u64,
    valid_until: u64,
) -> Result<(), QuickexError> {
    if payment_amount <= 0 {
        return Err(QuickexError::InvalidAmount);
    }

    payer.require_auth();

    nonce::verify_and_consume(
        env,
        &payer,
        nonce_val,
        valid_until,
        ActionType::PartialPayment,
    )?;

    let commitment_bytes: Bytes = commitment.clone().into();
    let mut entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // INV-5: terminal states are final
    if entry.status != EscrowStatus::Pending {
        return Err(QuickexError::AlreadySpent);
    }

    if is_expired(env, &entry) {
        return Err(QuickexError::EscrowExpired);
    }

    // Calculate remaining amount due
    let remaining = entry.amount_due.saturating_sub(entry.amount_paid);

    // Reject overpayment
    if payment_amount > remaining {
        return Err(QuickexError::Overpayment);
    }

    // Checked arithmetic: reject overflow instead of wrapping.
    let new_amount_paid = entry
        .amount_paid
        .checked_add(payment_amount)
        .ok_or(QuickexError::Overflow)?;

    // SAC compatibility matrix: validate asset + per-asset deposit bounds
    // before any state mutation.
    let compat = validate_asset_compatibility(env, &entry.token, payment_amount)?;

    // Transfer payment to contract (before mutating state for atomicity),
    // verifying the received balance delta to reject fee-on-transfer tokens.
    let token_client = token::Client::new(env, &entry.token);
    transfer_and_verify(env, &token_client, &payer, payment_amount, &compat)?;

    // Update amount_paid
    entry.amount_paid = new_amount_paid;

    // Track milestone completion
    let milestone_count = entry.milestones.len();
    for idx in 0..milestone_count {
        if let Some(mut milestone) = entry.milestones.get(idx) {
            if !milestone.completed && entry.amount_paid >= milestone.amount {
                milestone.completed = true;
                entry.milestones.set(idx, milestone.clone());
                events::publish_milestone_completed(
                    env,
                    commitment.clone(),
                    milestone.id,
                    milestone.amount,
                    entry.amount_paid,
                );
            }
        }
    }

    // Check if escrow is now fully paid
    let is_fully_paid = entry.amount_paid >= entry.amount_due;

    put_escrow(env, &commitment_bytes, &entry);

    // Emit partial payment event
    events::publish_partial_payment(
        env,
        commitment.clone(),
        payer.clone(),
        entry.token.clone(),
        payment_amount,
        entry.amount_paid,
        entry.amount_due,
    );

    // If fully paid, emit finalization event
    if is_fully_paid {
        events::publish_escrow_finalized(
            env,
            commitment,
            entry.owner,
            entry.token,
            entry.amount_paid,
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// withdraw – authorization matrix enforced (SC‑W6‑03)
// ---------------------------------------------------------------------------

/// Shared per-item body for withdrawal — the single source of truth for
/// "recompute commitment → validate state → mark spent → route payout → emit → hook".
///
/// Both the single-item [`withdraw`] and the batched `batch::batch_release` call
/// this, so the INV-1/INV-4/INV-5 checks, the fee-aware payout, the event
/// payload, and the hook invocation can never drift apart between the two.
/// `action` supplies the domain-separation tag for the replay-protection nonce.
///
/// Returns the resolved escrow commitment on success.
pub(crate) fn withdraw_item(
    env: &Env,
    amount: i128,
    to: Address,
    salt: Bytes,
    nonce_val: u64,
    valid_until: u64,
    action: ActionType,
    auth: AuthMode,
) -> Result<BytesN<32>, QuickexError> {
    if amount <= 0 {
        return Err(QuickexError::InvalidAmount);
    }

    if auth == AuthMode::Required {
        to.require_auth();
    }

    nonce::verify_and_consume(env, &to, nonce_val, valid_until, action)?;

    let (commitment, legacy_commitment) =
        commitment::amount_commitment_hashes(env, &to, amount, &salt)?;
    let commitment_bytes: Bytes = commitment.clone().into();

    let (commitment, commitment_bytes, entry): (BytesN<32>, Bytes, EscrowEntry) =
        if let Some(entry) = get_escrow(env, &commitment_bytes) {
            (commitment, commitment_bytes, entry)
        } else {
            let legacy_commitment_bytes: Bytes = legacy_commitment.clone().into();
            let entry = get_escrow(env, &legacy_commitment_bytes)
                .ok_or(QuickexError::CommitmentNotFound)?;
            (legacy_commitment, legacy_commitment_bytes, entry)
        };

    // INV-5: terminal states are final
    if entry.status != EscrowStatus::Pending {
        // Distinguish disputed (INV-4) from other terminal states (INV-5)
        if entry.status == EscrowStatus::Disputed {
            return Err(QuickexError::InvalidDisputeState);
        }
        return Err(QuickexError::AlreadySpent);
    }

    // INV-1: strictly enforce the time-lock — no bypass
    if !is_within_window(env, &entry) {
        return Err(QuickexError::EscrowExpired);
    }

    if entry.amount_due != amount {
        return Err(QuickexError::InvalidCommitment);
    }

    // Check if escrow is fully paid
    if entry.amount_paid < entry.amount_due {
        return Err(QuickexError::Overpayment);
    }

    // optimized: destructure what we need, move entry instead of cloning
    let token_ref = entry.token.clone();
    let amount_paid = entry.amount_paid;
    let owner = entry.owner.clone();

    // Atomicity: route the payout (which performs the token transfer) BEFORE
    // mutating status. A failed transfer leaves the escrow `Pending` and emits
    // no success event.
    let (_payout_amount, fee_amount) =
        fee_router::route_payout_price_aware(env, &token_ref, &to, amount_paid, None)?;

    let mut updated = entry;
    updated.status = EscrowStatus::Spent;
    put_escrow(env, &commitment_bytes, &updated);

    events::publish_escrow_withdrawn(
        env,
        commitment.clone(),
        to.clone(),
        token_ref.clone(),
        amount_paid,
        fee_amount,
    );

    hook::invoke_hooks(
        env,
        HookEventKind::Settle,
        &commitment,
        owner,
        token_ref,
        amount_paid,
        fee_amount,
    );

    Ok(commitment)
}

/// Withdraw escrowed funds by proving commitment ownership.
///
/// The caller (`to`) must authorize. The commitment is recomputed from
/// `to`, `amount_due`, and `salt` and must match an existing pending escrow.
/// The escrow must be fully paid (amount_paid >= amount_due).
///
/// # Time-lock enforcement
/// Enforces INV-1: if `expires_at > 0` and ledger timestamp >= `expires_at`,
/// this function MUST fail. There is no admin override or bypass.
///
/// # Errors
/// - [`InvalidAmount`] – amount_due ≤ 0.
/// - [`CommitmentNotFound`] – no escrow for computed commitment.
/// - [`EscrowExpired`] – escrow has passed its expiry.
/// - [`AlreadySpent`] – escrow already spent or refunded.
/// - [`InvalidCommitment`] – stored amount_due ≠ requested amount_due.
/// - [`Overpayment`] – escrow is not fully paid yet.
pub fn withdraw(
    env: &Env,
    amount: i128,
    to: Address,
    salt: Bytes,
    nonce_val: u64,
    valid_until: u64,
) -> Result<bool, QuickexError> {
    withdraw_item(
        env,
        amount,
        to,
        salt,
        nonce_val,
        valid_until,
        ActionType::Withdraw,
        AuthMode::Required,
    )
    .map(|_| true)
}

// ---------------------------------------------------------------------------
// refund
// ---------------------------------------------------------------------------

/// Shared per-item body for refund — the single source of truth for
/// "load entry → validate state → mark refunded → return funds → emit → hook".
///
/// Both the single-item [`refund`] and the batched `batch::batch_refund` call
/// this, so the INV-2/INV-4/INV-5 checks, the owner check, the transfer back to
/// `entry.owner`, the event payload, and the hook invocation can never drift
/// apart between the two. `action` supplies the domain-separation tag for the
/// replay-protection nonce.
pub(crate) fn refund_item(
    env: &Env,
    commitment: BytesN<32>,
    caller: Address,
    nonce_val: u64,
    valid_until: u64,
    action: ActionType,
    auth: AuthMode,
) -> Result<(), QuickexError> {
    if auth == AuthMode::Required {
        caller.require_auth();
    }

    nonce::verify_and_consume(env, &caller, nonce_val, valid_until, action)?;

    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // INV-5: terminal states are final
    if entry.status != EscrowStatus::Pending {
        // INV-4: disputed funds are locked — surface a more specific error
        if entry.status == EscrowStatus::Disputed {
            return Err(QuickexError::InvalidDisputeState);
        }
        return Err(QuickexError::AlreadySpent);
    }

    // INV-2: strictly enforce — both expires_at > 0 AND now >= expires_at must hold
    if !is_expired(env, &entry) {
        return Err(QuickexError::EscrowNotExpired);
    }

    if caller != entry.owner {
        return Err(QuickexError::InvalidOwner);
    }

    let token_ref = entry.token.clone();
    let owner_ref = entry.owner.clone();
    let amount_paid = entry.amount_paid;

    // Atomicity: transfer first so a failed transfer leaves status `Pending`
    // and emits no refund event.
    let token_client = token::Client::new(env, &token_ref);
    token_client.transfer(&env.current_contract_address(), &owner_ref, &amount_paid);

    let mut updated = entry;
    updated.status = EscrowStatus::Refunded;
    put_escrow(env, &commitment_bytes, &updated);

    events::publish_escrow_refunded(
        env,
        owner_ref.clone(),
        commitment.clone(),
        token_ref.clone(),
        amount_paid,
    );

    hook::invoke_hooks(
        env,
        HookEventKind::Refund,
        &commitment,
        owner_ref,
        token_ref,
        amount_paid,
        0,
    );

    Ok(())
}

/// Refund an expired escrow back to its original owner.
///
/// - Only callable after `expires_at` has been reached (and `expires_at > 0`).
/// - Caller must be the original depositor (`entry.owner`).
/// - Escrow must still be `Pending`.
///
/// # Time-lock enforcement
/// Enforces INV-2: both conditions must hold simultaneously —
/// `expires_at > 0` (was set) AND `now >= expires_at` (has elapsed).
/// A non-expiring escrow (`expires_at == 0`) can never be refunded.
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`AlreadySpent`] – escrow already in a terminal state (INV-5).
/// - [`InvalidDisputeState`] – escrow is disputed, funds locked (INV-4).
/// - [`EscrowNotExpired`] – expiry not set or not yet reached (INV-2).
/// - [`InvalidOwner`] – caller is not the original owner.
pub fn refund(
    env: &Env,
    commitment: BytesN<32>,
    caller: Address,
    nonce_val: u64,
    valid_until: u64,
) -> Result<(), QuickexError> {
    refund_item(
        env,
        commitment,
        caller,
        nonce_val,
        valid_until,
        ActionType::Refund,
        AuthMode::Required,
    )
}

// ---------------------------------------------------------------------------
// finalize_expired_escrow — SC-W6-04: deterministic, permissionless finalization
// ---------------------------------------------------------------------------

/// Finalize a refund for an expired escrow, callable by **anyone** — no owner
/// signature required.
///
/// This is the deterministic counterpart to [`refund`]: `refund` requires the
/// owner to authorize and submit the transaction themselves. `finalize_expired_escrow`
/// removes that requirement entirely so that an expired escrow can be swept by
/// any caller (e.g. a keeper, cron job, or another participant) once the
/// timeout has passed, with funds always going to `entry.owner` regardless of
/// who calls. This lets expired flows resolve cleanly on testnet without
/// manual intervention from the original depositor.
///
/// Shares the same eligibility rule as `refund` (INV-2): both
/// `expires_at > 0` and `now >= expires_at` must hold. See [`is_expired`].
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`AlreadySpent`] – escrow already in a terminal state (INV-5), including
///   an escrow that has already been refunded — this call is not repeatable.
/// - [`InvalidDisputeState`] – escrow is disputed, funds locked (INV-4).
/// - [`EscrowNotExpired`] – expiry not set or not yet reached (INV-2).
///
/// # Atomicity
/// The refund transfer is performed before the status is set to `Refunded`. If
/// the transfer fails, the escrow remains `Pending` and no event is emitted.
pub fn finalize_expired_escrow(env: &Env, commitment: BytesN<32>) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // INV-5: terminal states are final (also catches a prior finalize_expired_escrow
    // or refund call — makes this function safe to call more than once).
    if entry.status != EscrowStatus::Pending {
        // INV-4: disputed funds are locked — surface a more specific error
        if entry.status == EscrowStatus::Disputed {
            return Err(QuickexError::InvalidDisputeState);
        }
        return Err(QuickexError::AlreadySpent);
    }

    // INV-2: strictly enforce — both expires_at > 0 AND now >= expires_at must hold
    if !is_expired(env, &entry) {
        return Err(QuickexError::EscrowNotExpired);
    }

    let token_ref = entry.token.clone();
    let owner_ref = entry.owner.clone();
    let amount_paid = entry.amount_paid;
    let expires_at = entry.expires_at;

    // Atomicity: transfer first so a failed transfer leaves status `Pending`
    // and emits no finalization event.
    let token_client = token::Client::new(env, &token_ref);
    token_client.transfer(&env.current_contract_address(), &owner_ref, &amount_paid);

    let mut updated = entry;
    updated.status = EscrowStatus::Refunded;
    put_escrow(env, &commitment_bytes, &updated);

    events::publish_refund_finalized(
        env,
        commitment.clone(),
        owner_ref.clone(),
        token_ref.clone(),
        amount_paid,
        expires_at,
    );

    hook::invoke_hooks(
        env,
        HookEventKind::Refund,
        &commitment,
        owner_ref,
        token_ref,
        amount_paid,
        0,
    );

    Ok(())
}

/// Read-only refund eligibility view.
///
/// Returns whether the escrow is eligible to be finalized and a normalized
/// machine-readable reason without mutating state or emitting events.
pub fn is_refund_eligible(env: &Env, commitment: BytesN<32>) -> RefundEligibility {
    let commitment_bytes: Bytes = commitment.into();
    let Some(entry) = get_escrow(env, &commitment_bytes) else {
        return RefundEligibility {
            eligible: false,
            reason: RefundEligibilityReason::CommitmentNotFound,
        };
    };

    if entry.status == EscrowStatus::Pending && is_expired(env, &entry) {
        return RefundEligibility {
            eligible: true,
            reason: RefundEligibilityReason::Eligible,
        };
    }

    let reason = match entry.status {
        EscrowStatus::Disputed => RefundEligibilityReason::InvalidDisputeState,
        EscrowStatus::Pending => RefundEligibilityReason::EscrowNotExpired,
        _ => RefundEligibilityReason::AlreadySpent,
    };

    RefundEligibility {
        eligible: false,
        reason,
    }
}

/// Alias for the read-only eligibility view; keepers and backends can call either
/// name depending on their preferred API style.
pub fn get_refund_eligibility(env: &Env, commitment: BytesN<32>) -> RefundEligibility {
    is_refund_eligible(env, commitment)
}

// ---------------------------------------------------------------------------
// TTL & Cleanup
// ---------------------------------------------------------------------------

/// Cleanup terminal escrow entries to reclaim storage deposits.
///
/// Only escrows in `Spent` or `Refunded` status can be removed.
/// Clean up a terminal escrow entry to reclaim storage.
///
/// Only escrows in `Spent` or `Refunded` status can be removed. This operation
/// reclaims the storage deposit that was reserved for the escrow entry.
///
/// # Storage Deposit Refund
///
/// When an escrow is cleaned up, Soroban's ledger automatically handles the storage
/// deposit refund to the contract account. The contract does not need to manually
/// transfer funds; the refund is applied at the ledger level during `remove_escrow`.
///
/// # Gas Cost
///
/// Cleanup cost: ~1,000-2,000 stroops (varies with ledger state).
/// - Storage read: 100 stroops
/// - Storage removal: 500-1,000 stroops (ledger-dependent)
/// - Event emission: 200-300 stroops
///
/// # Arguments
/// * `env` - The contract environment
/// * `commitment` - 32-byte commitment hash identifying the escrow
///
/// # Errors
/// * `CommitmentNotFound` - No escrow exists for the commitment
/// * `InvalidDisputeState` - Escrow is not in a terminal state (Spent/Refunded)
///
/// # Events
/// Emits `EscrowCleaned` event with commitment and cleaned status.
pub fn cleanup_escrow(env: &Env, commitment: BytesN<32>) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    match entry.status {
        EscrowStatus::Spent | EscrowStatus::Refunded => {
            let status = entry.status;
            remove_escrow(env, &commitment_bytes);
            events::publish_escrow_cleaned(env, commitment, status);
            Ok(())
        }
        EscrowStatus::Pending | EscrowStatus::Disputed | EscrowStatus::Expired => {
            Err(QuickexError::InvalidDisputeState)
        }
    }
}

/// Batch cleanup multiple terminal escrow entries in a single call.
///
/// Attempts to clean up each commitment in the vector. Non-terminal escrows are
/// skipped and do not cause the entire operation to fail. Returns the count of
/// successfully cleaned escrows.
///
/// # Gas Cost
///
/// Approximately 1,000-2,000 stroops per escrow cleaned, plus 200 stroops overhead.
/// Calling `cleanup_escrow_batch(&[c1, c2, c3])` costs roughly 3X the cost of a single
/// cleanup plus overhead.
///
/// # Arguments
/// * `env` - The contract environment
/// * `commitments` - Vector of commitment hashes to clean up
///
/// # Returns
/// Number of escrows successfully cleaned up.
///
/// # Errors
/// - [`InvalidAmount`] – batch exceeds the maximum size.
/// - [`Overflow`] – arithmetic overflow while counting cleaned escrows.
///
/// # Events
/// Emits `EscrowCleaned` event for each successfully cleaned escrow.
pub fn cleanup_escrow_batch(env: &Env, commitments: Vec<BytesN<32>>) -> Result<u32, QuickexError> {
    const MAX_CLEANUP_BATCH_SIZE: u32 = 20;

    if commitments.len() > MAX_CLEANUP_BATCH_SIZE {
        return Err(QuickexError::InvalidAmount);
    }

    let mut cleaned_count = 0u32;

    for commitment in commitments.iter() {
        let commitment_bytes: Bytes = commitment.clone().into();

        // Try to get the escrow; skip if not found
        if let Some(entry) = get_escrow(env, &commitment_bytes) {
            // Only clean if in terminal state
            if matches!(entry.status, EscrowStatus::Spent | EscrowStatus::Refunded) {
                remove_escrow(env, &commitment_bytes);
                events::publish_escrow_cleaned(env, commitment.clone(), entry.status);
                cleaned_count = cleaned_count
                    .checked_add(1)
                    .ok_or(QuickexError::Overflow)?;
            }
        }
    }

    Ok(cleaned_count)
}

// ---------------------------------------------------------------------------
// dispute
// ---------------------------------------------------------------------------

/// Initiate a dispute for a pending escrow, locking the funds.
///
/// - Any participant can call this function.
/// - Requires an arbitration authority: a single `arbiter`, or — in multi-sig
///   mode — a non-empty `arbiters` set. Escrows created by
///   [`deposit_multi_sig`] carry only the latter.
/// - Escrow must be in `Pending` status.
/// - Changes status to `Disputed`, locking funds until resolution(INV4)
/// - In multi-sig mode (`arbiter_threshold > 0`), freezes a
///   [`dispute_quorum::DisputeQuorumSnapshot`] from the *current* admin
///   quorum policy (Issue #865 / SC-W8-04). Later changes to that policy
///   never affect this dispute. Single-arbiter disputes keep emitting
///   [`events::EscrowDisputedEvent`]; multi-sig disputes emit
///   [`events::MultiSigEscrowDisputedEvent`], which carries the whole set
///   instead of one address.
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`NoArbiter`] – no arbiter assigned to the escrow, or multi-sig mode is
///   flagged (`arbiter_threshold > 0`) with no arbiters assigned.
/// - [`InvalidDisputeState`] – escrow is not in `Pending` status.
pub fn dispute(env: &Env, commitment: BytesN<32>) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // Guard: the escrow must name an arbitration authority. `arbiter_threshold
    // > 0` is the mode switch, so a multi-sig escrow is authorized by
    // `arbiters` and a single-arbiter escrow by `arbiter`. An escrow carrying
    // neither can never be resolved and must not be disputable.
    let multi_sig = entry.arbiter_threshold > 0;
    let single_arbiter: Option<Address> = entry.arbiter.clone();
    if multi_sig {
        if entry.arbiters.is_empty() {
            return Err(QuickexError::NoArbiter);
        }
    } else if single_arbiter.is_none() {
        return Err(QuickexError::NoArbiter);
    }

    // Guard: escrow must be in Pending state
    if entry.status != EscrowStatus::Pending {
        return Err(QuickexError::InvalidDisputeState);
    }

    let mut updated = entry.clone();
    updated.status = EscrowStatus::Disputed;
    // Record when the dispute opened so the timeout fallback can compute its
    // deadline (Issue #700).
    updated.disputed_at = env.ledger().timestamp();
    put_escrow(env, &commitment_bytes, &updated);

    match (multi_sig, single_arbiter) {
        // Freeze the quorum requirement from the live policy so later admin
        // changes cannot alter this dispute (Issue #865 / SC-W8-04).
        (true, _) => {
            let disputed_at = env.ledger().timestamp();
            dispute_quorum::open_snapshot(
                env,
                &commitment_bytes,
                disputed_at,
                entry.arbiters.len(),
            );
            events::publish_multi_sig_escrow_disputed(
                env,
                commitment,
                entry.arbiters,
                entry.arbiter_threshold,
            );
        }
        (false, Some(arbiter)) => events::publish_escrow_disputed(env, commitment, arbiter),
        // Unreachable: the guard above already returned `NoArbiter`.
        (false, None) => return Err(QuickexError::NoArbiter),
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// resolve_dispute
// ---------------------------------------------------------------------------

/// Resolve a disputed escrow by determining the recipient of funds.
///
/// - Only callable by the assigned arbiter (or a globally authorized Arbiter role).
/// - Escrow must be in `Disputed` status (INV4).
/// - Arbiter decides whether funds go to owner (refund) or recipient (spend).
/// - Refuses multi-sig escrows (`arbiter_threshold > 0`) outright, including
///   for a global Arbiter: those are resolved by quorum through
///   [`resolve_dispute_multi_sig`] (or [`resolve_dispute_timeout`]), so
///   honouring a single-caller resolution here would let one address bypass
///   the M-of-N requirement the depositor configured.
///
/// # Arguments
/// - `commitment`: The escrow commitment hash
/// - `resolve_for_owner`: If `true`, funds go to owner; if `false`, funds go to recipient
/// - `recipient`: Address to receive funds when `resolve_for_owner` is `false`
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`NotArbiter`] – caller is not the assigned arbiter.
/// - [`InvalidDisputeState`] – escrow is not in `Disputed` status, or the
///   escrow is in multi-sig mode and must be resolved by quorum.
pub fn resolve_dispute(
    env: &Env,
    caller: Address,
    commitment: BytesN<32>,
    resolve_for_owner: bool,
    recipient: Address,
    nonce_val: u64,
    valid_until: u64,
) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // Guard: a multi-sig escrow is only ever resolved by quorum. Checked
    // before `require_auth`/nonce consumption so a doomed call fails fast
    // without burning the caller's nonce, and so the mode check cannot be
    // ordered behind the global-Arbiter bypass below.
    if entry.arbiter_threshold > 0 {
        return Err(QuickexError::InvalidDisputeState);
    }

    // Guard: caller must be either the assigned arbiter OR have the global Arbiter role.
    caller.require_auth();

    nonce::verify_and_consume(
        env,
        &caller,
        nonce_val,
        valid_until,
        ActionType::ResolveDispute,
    )?;
    let mut is_authorized = admin::has_role(env, &caller, Role::Arbiter);

    if !is_authorized {
        if let Some(assigned_arbiter) = &entry.arbiter {
            if *assigned_arbiter == caller {
                is_authorized = true;
            }
        }
    }

    if !is_authorized {
        return Err(QuickexError::NotArbiter);
    }

    // Guard: escrow must be in Disputed state
    if entry.status != EscrowStatus::Disputed {
        return Err(QuickexError::InvalidDisputeState);
    }

    let (final_status, recipient_address) = if resolve_for_owner {
        (EscrowStatus::Refunded, entry.owner.clone())
    } else {
        (EscrowStatus::Spent, recipient)
    };

    // Atomicity: perform the transfer BEFORE mutating status so a failed
    // transfer leaves the escrow `Disputed` and emits no success event.
    let fee_amount = if final_status == EscrowStatus::Spent {
        let (_payout_amount, fee) = fee_router::route_payout_price_aware(
            env,
            &entry.token,
            &recipient_address,
            entry.amount_paid,
            Some(&caller),
        )?;
        fee
    } else {
        // Refund path — no fee, direct transfer to owner.
        let token_client = token::Client::new(env, &entry.token);
        token_client.transfer(
            &env.current_contract_address(),
            &recipient_address,
            &entry.amount_paid,
        );
        0
    };

    let mut updated = entry.clone();
    updated.status = final_status;
    put_escrow(env, &commitment_bytes, &updated);

    if resolve_for_owner {
        events::publish_escrow_refunded(
            env,
            entry.owner.clone(),
            commitment.clone(),
            entry.token.clone(),
            entry.amount_paid,
        );
        hook::invoke_hooks(
            env,
            HookEventKind::Refund,
            &commitment,
            entry.owner.clone(),
            entry.token.clone(),
            entry.amount_paid,
            0,
        );
    } else {
        events::publish_escrow_withdrawn(
            env,
            commitment.clone(),
            recipient_address.clone(),
            entry.token.clone(),
            entry.amount_paid,
            fee_amount,
        );
        hook::invoke_hooks(
            env,
            HookEventKind::Settle,
            &commitment,
            entry.owner.clone(),
            entry.token,
            entry.amount_paid,
            fee_amount,
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// vote_for_dispute (multi-sig)
// ---------------------------------------------------------------------------

/// Get a dispute's frozen quorum snapshot, lazily computing one from the
/// current policy if this dispute predates the SC-W8-04 quorum feature.
///
/// A lazily-created snapshot is itself frozen from that point on — this only
/// bridges disputes opened by an older contract version; it never re-reads
/// the live config for a dispute that already has a snapshot.
fn ensure_quorum_snapshot(
    env: &Env,
    commitment_bytes: &Bytes,
    entry: &EscrowEntry,
) -> dispute_quorum::DisputeQuorumSnapshot {
    if let Some(snapshot) = dispute_quorum::get_snapshot(env, commitment_bytes) {
        return snapshot;
    }
    dispute_quorum::open_snapshot(
        env,
        commitment_bytes,
        env.ledger().timestamp(),
        entry.arbiters.len(),
    );
    dispute_quorum::get_snapshot(env, commitment_bytes)
        .expect("snapshot was just written unconditionally")
}

/// Cast a vote on a disputed escrow (multi-sig mode).
///
/// - Only callable by one of the assigned arbiters.
/// - Escrow must be in `Disputed` status.
/// - Each arbiter can only vote once per dispute.
/// - Does not resolve the dispute immediately; only records the vote.
/// - When quorum is reached, the dispute can be resolved via `resolve_dispute_multi_sig`.
/// - Voting closes at the dispute's frozen quorum-snapshot deadline
///   (Issue #865 / SC-W8-04); once quorum is missed past that point, see
///   `resolve_dispute_timeout`.
///
/// # Arguments
/// - `caller`: The arbiter casting the vote
/// - `commitment`: The escrow commitment hash
/// - `resolve_for_owner`: If `true`, voting to refund to owner; if `false`, voting to pay recipient
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`InvalidDisputeState`] – escrow is not in `Disputed` status.
/// - [`NotAnArbiter`] – caller is not one of the assigned arbiters.
/// - [`ArbiterAlreadyVoted`] – caller has already voted on this dispute.
/// - [`InvalidDisputeState`] – also returned once the dispute's voting
///   deadline has passed (Issue #865 / SC-W8-04); reuses this code rather
///   than a dedicated variant to stay under Soroban's 50-case error-enum cap.
pub fn vote_for_dispute(
    env: &Env,
    caller: Address,
    commitment: BytesN<32>,
    resolve_for_owner: bool,
    nonce_val: u64,
    valid_until: u64,
) -> Result<(), QuickexError> {
    caller.require_auth();

    nonce::verify_and_consume(
        env,
        &caller,
        nonce_val,
        valid_until,
        ActionType::VoteForDispute,
    )?;

    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // Guard: escrow must be in Disputed state
    if entry.status != EscrowStatus::Disputed {
        return Err(QuickexError::InvalidDisputeState);
    }

    // Guard: must be in multi-sig mode (threshold > 0)
    if entry.arbiter_threshold == 0 {
        return Err(QuickexError::NoArbiter);
    }

    // Guard: caller must be one of the assigned arbiters
    let mut is_arbiter = false;
    for arbiter in entry.arbiters.iter() {
        if arbiter == caller {
            is_arbiter = true;
            break;
        }
    }

    // Also check global Arbiter role
    if !is_arbiter {
        is_arbiter = admin::has_role(env, &caller, Role::Arbiter);
    }

    if !is_arbiter {
        return Err(QuickexError::NotAnArbiter);
    }

    // Guard: arbiter must not have already voted
    if has_dispute_vote(env, &commitment_bytes, &caller) {
        return Err(QuickexError::ArbiterAlreadyVoted);
    }

    // Guard: voting closes at the dispute's frozen quorum deadline (SC-W8-04)
    let snapshot = ensure_quorum_snapshot(env, &commitment_bytes, &entry);
    if env.ledger().timestamp() > snapshot.deadline {
        return Err(QuickexError::InvalidDisputeState);
    }

    // Record the vote
    let vote = DisputeVote {
        arbiter: caller.clone(),
        resolve_for_owner,
        voted_at: env.ledger().timestamp(),
    };

    put_dispute_vote(env, &commitment_bytes, &caller, &vote);

    // Count fresh (non-expired) votes
    let vote_count = count_dispute_votes(
        env,
        &commitment_bytes,
        &entry.arbiters,
        snapshot.vote_ttl_secs,
    );

    // Emit vote cast event
    events::publish_arbiter_vote_cast(
        env,
        commitment,
        caller,
        resolve_for_owner,
        vote_count,
        snapshot.required_votes,
    );

    Ok(())
}

// ---------------------------------------------------------------------------
// resolve_dispute_multi_sig
// ---------------------------------------------------------------------------

/// Fresh votes for a dispute, bucketed by the side each arbiter voted for.
///
/// The voter lists mirror the counts exactly, and are drawn from the same
/// `entry.arbiters` set the counts are tallied over — so an address outside the
/// escrow's arbiter set can never reach the fee split any more than it can
/// reach quorum. `recipient_voters` is the recipient-side set that
/// [`resolve_dispute_multi_sig`] pays the arbiter fee to.
struct FreshVoteTally {
    for_owner: u32,
    for_recipient: u32,
    recipient_voters: Vec<Address>,
}

/// Tally fresh (non-expired) votes for each side of a dispute, recording which
/// arbiters voted on the recipient side.
fn tally_fresh_votes(
    env: &Env,
    commitment_bytes: &Bytes,
    arbiters: &Vec<Address>,
    vote_ttl_secs: u64,
) -> FreshVoteTally {
    let now = env.ledger().timestamp();
    let mut tally = FreshVoteTally {
        for_owner: 0,
        for_recipient: 0,
        recipient_voters: Vec::new(env),
    };

    for arbiter in arbiters.iter() {
        if let Some(vote) = get_dispute_vote(env, commitment_bytes, &arbiter) {
            if now > vote.voted_at.saturating_add(vote_ttl_secs) {
                continue; // expired; does not count toward quorum or the outcome
            }
            if vote.resolve_for_owner {
                tally.for_owner += 1;
            } else {
                tally.for_recipient += 1;
                tally.recipient_voters.push_back(arbiter);
            }
        }
    }

    tally
}

/// Resolve a disputed escrow using multi-sig arbitration.
///
/// - Can be called by anyone once quorum is met.
/// - Escrow must be in `Disputed` status.
/// - Requires that the number of *fresh* votes >= the dispute's frozen quorum
///   snapshot (Issue #865 / SC-W8-04); expired votes count toward neither
///   quorum nor the outcome.
/// - Determines the outcome based on majority among fresh votes cast.
/// - If quorum cannot be reached before the snapshot's deadline, see
///   `resolve_dispute_timeout` for the fallback resolution path.
///
/// # Arbiter fee
///
/// When the escrow's token has a per-asset config with `arbiter_bps > 0`, the
/// arbiter share of the fee is paid on the `Spent` path (i.e. when the majority
/// voted for the recipient). The refund path charges no fee at all.
///
/// It is split **equally across the arbiters who cast a fresh vote for the
/// winning (recipient) side**, drawn from `entry.arbiters` — the same set the
/// outcome is tallied over, so an address outside the escrow's arbiter set
/// cannot receive any of it. Each receives
/// `floor(arbiter_portion / winner_count)`; the division remainder stays with
/// the platform collector, so the split never overpays.
///
/// The resolving caller is deliberately *not* the beneficiary. Unlike
/// [`resolve_dispute`], this function is permissionless — it takes no `caller`
/// argument and anyone may submit it once quorum is met — so paying the
/// submitting caller would hand the arbiter fee to an arbitrary address that
/// could simply front-run a resolution it had no part in. The arbiters whose
/// votes produced the outcome are the parties actually owed.
///
/// This mirrors the single-arbiter rule in [`resolve_dispute`], which pays
/// `Some(&caller)` because there the caller is necessarily the authorized
/// arbiter. Both paths are the same policy — the fee goes to the arbiters that
/// decided the case — specialised to each resolution path's authority model.
///
/// # Arguments
/// - `commitment`: The escrow commitment hash
/// - `recipient`: Address to receive funds when resolving for recipient
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`InvalidDisputeState`] – escrow is not in `Disputed` status.
/// - [`InsufficientVotes`] – quorum has not been reached yet.
pub fn resolve_dispute_multi_sig(
    env: &Env,
    commitment: BytesN<32>,
    recipient: Address,
) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // Guard: escrow must be in Disputed state
    if entry.status != EscrowStatus::Disputed {
        return Err(QuickexError::InvalidDisputeState);
    }

    // Guard: must be in multi-sig mode
    if entry.arbiter_threshold == 0 {
        return Err(QuickexError::NoArbiter);
    }

    let snapshot = ensure_quorum_snapshot(env, &commitment_bytes, &entry);

    // Count fresh votes
    let vote_count = count_dispute_votes(
        env,
        &commitment_bytes,
        &entry.arbiters,
        snapshot.vote_ttl_secs,
    );

    // Guard: quorum must be met
    if vote_count < snapshot.required_votes {
        return Err(QuickexError::InsufficientVotes);
    }

    // Tally fresh votes for each side
    let tally = tally_fresh_votes(
        env,
        &commitment_bytes,
        &entry.arbiters,
        snapshot.vote_ttl_secs,
    );

    // Determine outcome by majority
    let resolve_for_owner = tally.for_owner >= tally.for_recipient;

    let (final_status, recipient_address) = if resolve_for_owner {
        (EscrowStatus::Refunded, entry.owner.clone())
    } else {
        (EscrowStatus::Spent, recipient)
    };

    // Atomicity: perform the transfer BEFORE mutating status so a failed
    // transfer leaves the escrow `Disputed` and emits no success event.
    let fee_amount = if final_status == EscrowStatus::Spent {
        // Issue #1005: the arbiter share is split across the arbiters whose
        // fresh votes decided the outcome, not across whoever submitted this
        // transaction. See the "Arbiter fee" section of this function's docs.
        let (_payout_amount, fee) = fee_router::route_payout_price_aware_split(
            env,
            &entry.token,
            &recipient_address,
            entry.amount_paid,
            &tally.recipient_voters,
        )?;
        fee
    } else {
        let token_client = token::Client::new(env, &entry.token);
        token_client.transfer(
            &env.current_contract_address(),
            &recipient_address,
            &entry.amount_paid,
        );
        0
    };

    let mut updated = entry.clone();
    updated.status = final_status;
    put_escrow(env, &commitment_bytes, &updated);

    // Emit dispute resolved event
    events::publish_dispute_resolved(
        env,
        commitment.clone(),
        resolve_for_owner,
        vote_count,
        snapshot.required_votes,
        entry.amount_paid,
    );

    if resolve_for_owner {
        events::publish_escrow_refunded(
            env,
            entry.owner.clone(),
            commitment.clone(),
            entry.token.clone(),
            entry.amount_paid,
        );
        hook::invoke_hooks(
            env,
            HookEventKind::Refund,
            &commitment,
            entry.owner.clone(),
            entry.token.clone(),
            entry.amount_paid,
            0,
        );
    } else {
        events::publish_escrow_withdrawn(
            env,
            commitment.clone(),
            recipient_address.clone(),
            entry.token.clone(),
            entry.amount_paid,
            fee_amount,
        );
        hook::invoke_hooks(
            env,
            HookEventKind::Settle,
            &commitment,
            entry.owner.clone(),
            entry.token,
            entry.amount_paid,
            fee_amount,
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// resolve_dispute_timeout (quorum fallback)
// ---------------------------------------------------------------------------

/// Fallback resolution for a multi-sig dispute that missed quorum before its
/// voting deadline (Issue #865 / SC-W8-04 AC3).
///
/// Callable by anyone once the dispute's frozen quorum-snapshot deadline has
/// passed with too few fresh votes to resolve normally. Deterministically
/// refunds the owner — the same fail-closed default this contract uses
/// elsewhere (e.g. the oracle aggregator) when it cannot safely determine an
/// alternative outcome — so funds are never permanently stuck behind a
/// quorum arbiters failed to reach in time.
///
/// # Arguments
/// - `commitment`: The escrow commitment hash
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`InvalidDisputeState`] – escrow is not in `Disputed` status; also
///   returned when the voting deadline has not passed yet, or when fresh
///   votes already meet quorum (call `resolve_dispute_multi_sig` instead).
///   These share one code rather than dedicated variants to stay under
///   Soroban's 50-case error-enum cap (Issue #865 / SC-W8-04).
/// - [`NoArbiter`] – not a multi-sig dispute.
pub fn resolve_dispute_timeout(env: &Env, commitment: BytesN<32>) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    if entry.status != EscrowStatus::Disputed {
        return Err(QuickexError::InvalidDisputeState);
    }
    if entry.arbiter_threshold == 0 {
        return Err(QuickexError::NoArbiter);
    }

    let snapshot = ensure_quorum_snapshot(env, &commitment_bytes, &entry);

    // Fallback only applies past the deadline (SC-W8-04).
    if env.ledger().timestamp() <= snapshot.deadline {
        return Err(QuickexError::InvalidDisputeState);
    }

    let vote_count = count_dispute_votes(
        env,
        &commitment_bytes,
        &entry.arbiters,
        snapshot.vote_ttl_secs,
    );
    // If quorum is still reachable with fresh votes, the caller should use
    // `resolve_dispute_multi_sig` instead of forcing the owner-refund default.
    if vote_count >= snapshot.required_votes {
        return Err(QuickexError::InvalidDisputeState);
    }

    let mut updated = entry.clone();
    updated.status = EscrowStatus::Refunded;
    put_escrow(env, &commitment_bytes, &updated);

    let token_client = token::Client::new(env, &entry.token);
    token_client.transfer(
        &env.current_contract_address(),
        &entry.owner,
        &entry.amount_paid,
    );

    events::publish_dispute_quorum_timeout(
        env,
        commitment.clone(),
        vote_count,
        snapshot.required_votes,
        snapshot.deadline,
        entry.amount_paid,
    );
    events::publish_escrow_refunded(
        env,
        entry.owner.clone(),
        commitment.clone(),
        entry.token.clone(),
        entry.amount_paid,
    );
    hook::invoke_hooks(
        env,
        HookEventKind::Refund,
        &commitment,
        entry.owner.clone(),
        entry.token.clone(),
        entry.amount_paid,
        0,
    );

    Ok(())
}

// ---------------------------------------------------------------------------
// resolve_timed_out_dispute (arbiter-unresponsive fallback, Issue #700)
// ---------------------------------------------------------------------------

/// Fallback resolution for a disputed escrow whose arbiter never resolved it
/// before the governance-configured dispute timeout elapsed (Issue #700).
///
/// Callable by anyone once `now >= disputed_at + dispute_timeout_secs`. The
/// arbiter keeps exclusive resolution authority before that deadline: this
/// entrypoint rejects any call made earlier, so it can never be used to
/// front-run an arbiter decision.
///
/// On success the escrow is refunded to `entry.owner` in full (no fee, so
/// INV-01 zero value loss holds) and moved to the terminal `Refunded` status
/// (INV-04 / INV-05). A second call — or any other settlement attempt — fails
/// because the status is no longer `Disputed`.
///
/// # Errors
/// - [`CommitmentNotFound`] – no escrow for the given commitment.
/// - [`InvalidDisputeState`] – escrow is not in `Disputed` status (including
///   an already-settled escrow), or the dispute timeout has not yet elapsed.
/// - [`InvalidTimeout`] – the governance `dispute_timeout_secs` parameter is
///   not configured (zero), so no deadline can be derived.
pub fn resolve_timed_out_dispute(env: &Env, commitment: BytesN<32>) -> Result<(), QuickexError> {
    let commitment_bytes: Bytes = commitment.clone().into();
    let entry: EscrowEntry =
        get_escrow(env, &commitment_bytes).ok_or(QuickexError::CommitmentNotFound)?;

    // INV-05: terminal states are final — a settled escrow can never be
    // settled a second time through this path.
    if entry.status != EscrowStatus::Disputed {
        return Err(QuickexError::InvalidDisputeState);
    }

    let timeout_secs = admin::get_dispute_timeout_secs(env);
    if timeout_secs == 0 {
        return Err(QuickexError::InvalidTimeout);
    }

    let now = env.ledger().timestamp();
    let deadline = entry.disputed_at.saturating_add(timeout_secs);

    // Arbiter retains exclusive authority until the deadline is reached.
    if now < deadline {
        return Err(QuickexError::InvalidDisputeState);
    }

    let elapsed = now.saturating_sub(entry.disputed_at);
    let token_ref = entry.token.clone();
    let owner_ref = entry.owner.clone();
    let amount_paid = entry.amount_paid;

    // Atomicity: transfer first so a failed transfer leaves the escrow
    // `Disputed` and emits no timeout event.
    let token_client = token::Client::new(env, &token_ref);
    token_client.transfer(&env.current_contract_address(), &owner_ref, &amount_paid);

    let mut updated = entry;
    updated.status = EscrowStatus::Refunded;
    put_escrow(env, &commitment_bytes, &updated);

    events::publish_dispute_timed_out(
        env,
        commitment.clone(),
        owner_ref.clone(),
        amount_paid,
        elapsed,
    );
    events::publish_escrow_refunded(
        env,
        owner_ref.clone(),
        commitment.clone(),
        token_ref.clone(),
        amount_paid,
    );
    hook::invoke_hooks(
        env,
        HookEventKind::Refund,
        &commitment,
        owner_ref,
        token_ref,
        amount_paid,
        0,
    );

    Ok(())
}

// ---------------------------------------------------------------------------
// SAC asset compatibility matrix management (governance-gated)
// ---------------------------------------------------------------------------

/// Register or update an asset's SAC compatibility record.
///
/// Governance-gated: only an admin can call this. Controls the allowlist flag,
/// decimal precision, per-asset deposit bounds, and fee-exempt status.
pub fn set_asset_compatibility(
    env: &Env,
    caller: Address,
    token: Address,
    compat: AssetCompatibility,
) -> Result<(), QuickexError> {
    caller.require_auth();
    admin::require_admin(env, &caller)?;

    if compat.decimals < MIN_ASSET_DECIMALS || compat.decimals > MAX_ASSET_DECIMALS {
        return Err(QuickexError::UnsupportedAsset);
    }

    if compat.min_deposit < 0 || compat.max_deposit < 0 {
        return Err(QuickexError::InvalidAmount);
    }

    if compat.max_deposit > 0 && compat.min_deposit > compat.max_deposit {
        return Err(QuickexError::InvalidAmount);
    }

    storage::put_asset_compatibility(env, &token, &compat);
    Ok(())
}

/// Read an asset's SAC compatibility record, if registered.
pub fn get_asset_compatibility_record(
    env: &Env,
    token: Address,
) -> Option<AssetCompatibility> {
    get_asset_compatibility(env, &token)
}

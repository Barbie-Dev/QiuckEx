//! Batch entry points for gas-efficient multi-escrow operations.
//!
//! Each function processes a `Vec` of inputs and returns a `Vec` of per-item
//! results so callers can distinguish individual failures from successes.
//! Best-effort operations are non-atomic: a failure on item N does not roll
//! back items that already succeeded.  Atomic variants validate every item
//! before performing any storage writes, so a failure on item N leaves zero
//! mutations across items `0..N-1`.  A hard cap (`MAX_BATCH_SIZE`) prevents
//! runaway instruction or storage usage.

use soroban_sdk::{contracttype, Address, Env, Vec};

use crate::errors::QuickexError;
use crate::storage::{get_escrow, store_escrow};
use crate::types::{EscrowEntry, EscrowStatus};

/// Maximum number of items allowed in a single batch call.
const MAX_BATCH_SIZE: u32 = 20;

/// Per-item outcome returned by every batch function.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BatchItemResult {
    pub index: u32,
    pub success: bool,
    /// Non-zero on failure; maps to `QuickexError` discriminant.
    pub error_code: u32,
}

// ────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ────────────────────────────────────────────────────────────────────────────

/// Deterministically reject duplicate escrow IDs within a single batch call.
/// Returns `Err(QuickexError::InvalidAmount)` if any ID appears more than once.
fn ensure_unique_ids(
    env: &Env,
    escrow_ids: &Vec<soroban_sdk::Bytes>,
) -> Result<(), QuickexError> {
    let len = escrow_ids.len();
    for i in 0..len {
        let a = escrow_ids.get(i).unwrap();
        for j in (i + 1)..len {
            let b = escrow_ids.get(j).unwrap();
            if a == b {
                return Err(QuickexError::InvalidAmount);
            }
        }
    }
    Ok(())
}

// ────────────────────────────────────────────────────────────────────────────
// Batch create
// ────────────────────────────────────────────────────────────────────────────

/// Parameters for a single escrow to be created inside a batch.
#[contracttype]
#[derive(Clone, Debug)]
pub struct BatchCreateItem {
    pub escrow_id: soroban_sdk::Bytes,
    pub owner: Address,
    pub token: Address,
    pub amount: i128,
    /// Unix timestamp; 0 means no expiry.
    pub expires_at: u64,
}

/// Create up to `MAX_BATCH_SIZE` escrows in one call.
///
/// Returns one `BatchItemResult` per input item.  The caller (owner) must
/// authorise the call once; individual escrow amounts are validated per item.
pub fn batch_create(
    env: &Env,
    caller: &Address,
    items: Vec<BatchCreateItem>,
) -> Result<Vec<BatchItemResult>, QuickexError> {
    caller.require_auth();

    if items.len() > MAX_BATCH_SIZE {
        return Err(QuickexError::InvalidAmount);
    }

    let mut results: Vec<BatchItemResult> = Vec::new(env);

    for (i, item) in items.iter().enumerate() {
        let idx = i as u32;

        if item.amount <= 0 {
            results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::InvalidAmount as u32 });
            continue;
        }

        if get_escrow(env, &item.escrow_id).is_some() {
            results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::EscrowExists as u32 });
            continue;
        }

        let entry = EscrowEntry {
            owner: item.owner.clone(),
            token: item.token.clone(),
            amount_due: item.amount,
            amount_paid: item.amount,
            status: EscrowStatus::Pending,
            created_at: env.ledger().timestamp(),
            expires_at: item.expires_at,
            arbiter: None,
        };

        store_escrow(env, &item.escrow_id, &entry);
        results.push_back(BatchItemResult { index: idx, success: true, error_code: 0 });
    }

    Ok(results)
}

// ────────────────────────────────────────────────────────────────────────────
// Batch release (withdraw)
// ────────────────────────────────────────────────────────────────────────────

/// Release funds for multiple escrows.  Each escrow must be in `Pending` state
/// and must not have expired.  Best-effort: per-item failures do not roll back
/// earlier successes.
pub fn batch_release(
    env: &Env,
    caller: &Address,
    escrow_ids: Vec<soroban_sdk::Bytes>,
) -> Result<Vec<BatchItemResult>, QuickexError> {
    caller.require_auth();

    if escrow_ids.len() > MAX_BATCH_SIZE {
        return Err(QuickexError::InvalidAmount);
    }

    ensure_unique_ids(env, &escrow_ids)?;

    let now = env.ledger().timestamp();
    let mut results: Vec<BatchItemResult> = Vec::new(env);

    for (i, id) in escrow_ids.iter().enumerate() {
        let idx = i as u32;

        let mut entry = match get_escrow(env, &id) {
            Some(e) => e,
            None => {
                results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::EscrowNotFound as u32 });
                continue;
            }
        };

        if entry.status != EscrowStatus::Pending {
            results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::AlreadySpent as u32 });
            continue;
        }

        if entry.expires_at > 0 && now >= entry.expires_at {
            results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::EscrowExpired as u32 });
            continue;
        }

        entry.status = EscrowStatus::Spent;
        store_escrow(env, &id, &entry);
        results.push_back(BatchItemResult { index: idx, success: true, error_code: 0 });
    }

    Ok(results)
}

/// Atomic release: validates every escrow before performing any storage write.
/// If any item is invalid, returns `Err` and leaves zero mutations across the
/// entire batch.
pub fn batch_release_atomic(
    env: &Env,
    caller: &Address,
    escrow_ids: Vec<soroban_sdk::Bytes>,
) -> Result<Vec<BatchItemResult>, QuickexError> {
    caller.require_auth();

    if escrow_ids.len() > MAX_BATCH_SIZE {
        return Err(QuickexError::InvalidAmount);
    }

    ensure_unique_ids(env, &escrow_ids)?;

    let now = env.ledger().timestamp();

    // Pass 1: validate all items without mutating storage.
    for id in escrow_ids.iter() {
        let entry = match get_escrow(env, &id) {
            Some(e) => e,
            None => return Err(QuickexError::EscrowNotFound),
        };

        if entry.status != EscrowStatus::Pending {
            return Err(QuickexError::AlreadySpent);
        }

        if entry.expires_at > 0 && now >= entry.expires_at {
            return Err(QuickexError::EscrowExpired);
        }
    }

    // Pass 2: all items valid — apply mutations.
    let mut results: Vec<BatchItemResult> = Vec::new(env);
    for (i, id) in escrow_ids.iter().enumerate() {
        let idx = i as u32;
        let mut entry = get_escrow(env, &id).unwrap();
        entry.status = EscrowStatus::Spent;
        store_escrow(env, &id, &entry);
        results.push_back(BatchItemResult { index: idx, success: true, error_code: 0 });
    }

    Ok(results)
}

// ────────────────────────────────────────────────────────────────────────────
// Batch refund
// ────────────────────────────────────────────────────────────────────────────

/// Refund expired escrows back to their owners.  Each escrow must have expired
/// and still be in `Pending` state.  Best-effort: per-item failures do not roll
/// back earlier successes.
pub fn batch_refund(
    env: &Env,
    caller: &Address,
    escrow_ids: Vec<soroban_sdk::Bytes>,
) -> Result<Vec<BatchItemResult>, QuickexError> {
    caller.require_auth();

    if escrow_ids.len() > MAX_BATCH_SIZE {
        return Err(QuickexError::InvalidAmount);
    }

    ensure_unique_ids(env, &escrow_ids)?;

    let now = env.ledger().timestamp();
    let mut results: Vec<BatchItemResult> = Vec::new(env);

    for (i, id) in escrow_ids.iter().enumerate() {
        let idx = i as u32;

        let mut entry = match get_escrow(env, &id) {
            Some(e) => e,
            None => {
                results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::EscrowNotFound as u32 });
                continue;
            }
        };

        if entry.status != EscrowStatus::Pending {
            results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::AlreadySpent as u32 });
            continue;
        }

        if entry.expires_at == 0 || now < entry.expires_at {
            results.push_back(BatchItemResult { index: idx, success: false, error_code: QuickexError::EscrowNotExpired as u32 });
            continue;
        }

        entry.status = EscrowStatus::Refunded;
        store_escrow(env, &id, &entry);
        results.push_back(BatchItemResult { index: idx, success: true, error_code: 0 });
    }

    Ok(results)
}

/// Atomic refund: validates every escrow before performing any storage write.
/// If any item is invalid, returns `Err` and leaves zero mutations across the
/// entire batch.
pub fn batch_refund_atomic(
    env: &Env,
    caller: &Address,
    escrow_ids: Vec<soroban_sdk::Bytes>,
) -> Result<Vec<BatchItemResult>, QuickexError> {
    caller.require_auth();

    if escrow_ids.len() > MAX_BATCH_SIZE {
        return Err(QuickexError::InvalidAmount);
    }

    ensure_unique_ids(env, &escrow_ids)?;

    let now = env.ledger().timestamp();

    // Pass 1: validate all items without mutating storage.
    for id in escrow_ids.iter() {
        let entry = match get_escrow(env, &id) {
            Some(e) => e,
            None => return Err(QuickexError::EscrowNotFound),
        };

        if entry.status != EscrowStatus::Pending {
            return Err(QuickexError::AlreadySpent);
        }

        if entry.expires_at == 0 || now < entry.expires_at {
            return Err(QuickexError::EscrowNotExpired);
        }
    }

    // Pass 2: all items valid — apply mutations.
    let mut results: Vec<BatchItemResult> = Vec::new(env);
    for (i, id) in escrow_ids.iter().enumerate() {
        let idx = i as u32;
        let mut entry = get_escrow(env, &id).unwrap();
        entry.status = EscrowStatus::Refunded;
        store_escrow(env, &id, &entry);
        results.push_back(BatchItemResult { index: idx, success: true, error_code: 0 });
    }

    Ok(results)
}

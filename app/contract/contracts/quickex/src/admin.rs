use crate::errors::QuickexError;
use crate::events::{
    publish_admin_changed, publish_admin_transfer_accepted, publish_admin_transfer_cancelled,
    publish_admin_transfer_proposed, publish_contract_initialized, publish_contract_migrated,
    publish_fee_collector_rotated, publish_fee_withdrawn, publish_per_asset_fee_set,
    publish_upgrade_completed, publish_upgrade_started,
};
use crate::fee;
use crate::fee_router;
use crate::storage;
use crate::types::{FeeConfig, PendingAdminProposal, PerAssetFeeConfig, Role};
use soroban_sdk::{token, Address, Env, Vec};

/// Initialize the contract with an admin address.
///
/// This is a one-time operation; subsequent calls fail with [`AlreadyInitialized`].
/// The initial admin is assigned the [`Role::Admin`] role.
pub fn initialize(env: &Env, admin: Address) -> Result<(), QuickexError> {
    if storage::is_initialized(env) || has_admin(env) {
        return Err(QuickexError::AlreadyInitialized);
    }

    // Set initial admin address (singleton for compatibility).
    storage::set_admin(env, &admin);
    let mut signers = Vec::new(env);
    signers.push_back(admin.clone());
    storage::set_admin_signers(env, &signers);
    storage::set_admin_threshold(env, 1);
    storage::set_admin_approval_round(env, 0);
    storage::set_admin_approval_count(env, 0);
    storage::set_admin_approval_ready(env, false);
    storage::set_paused(env, false, 0);
    storage::set_schema_version(env, storage::SCHEMA_VERSION);

    // Grant Admin role to the initial administrator.
    let mut roles = Vec::new(env);
    roles.push_back(Role::Admin);
    storage::set_roles(env, &admin, &roles);

    // Mark the contract initialized only after all initialization writes succeed.
    storage::set_initialized(env, true);

    // Emit the initialization snapshot for indexers.
    publish_contract_initialized(
        env,
        admin,
        storage::CURRENT_CONTRACT_VERSION,
        crate::events::EVENT_SCHEMA_VERSION,
        false,
    );

    Ok(())
}

/// Check if admin has been initialized.
pub fn has_admin(env: &Env) -> bool {
    storage::get_admin(env).is_some()
}

/// Require that one-time contract initialization has completed.
pub fn require_initialized(env: &Env) -> Result<(), QuickexError> {
    if storage::is_initialized(env) {
        Ok(())
    } else {
        Err(QuickexError::Unauthorized)
    }
}

/// Get the current primary admin address.
pub fn get_admin(env: &Env) -> Option<Address> {
    storage::get_admin(env)
}

/// Initialize the contract with a threshold of signatures from `signers`.
pub fn initialize_multisig(
    env: &Env,
    signers: Vec<Address>,
    threshold: u32,
) -> Result<(), QuickexError> {
    if storage::is_initialized(env) || has_admin(env) {
        return Err(QuickexError::AlreadyInitialized);
    }
    validate_signers(env, &signers, threshold)?;

    let primary = signers.get(0).ok_or(QuickexError::Unauthorized)?;
    storage::set_admin(env, &primary);
    storage::set_admin_signers(env, &signers);
    storage::set_admin_threshold(env, threshold);
    storage::set_admin_approval_round(env, 0);
    storage::set_admin_approval_count(env, 0);
    storage::set_admin_approval_ready(env, false);
    storage::set_paused(env, false, 0);
    storage::set_schema_version(env, storage::SCHEMA_VERSION);

    for signer in signers.iter() {
        let mut roles = storage::get_roles(env, &signer);
        if !roles.contains(Role::Admin) {
            roles.push_back(Role::Admin);
            storage::set_roles(env, &signer, &roles);
        }
    }
    storage::set_initialized(env, true);
    publish_contract_initialized(
        env,
        primary,
        storage::CURRENT_CONTRACT_VERSION,
        crate::events::EVENT_SCHEMA_VERSION,
        false,
    );
    Ok(())
}

fn validate_signers(
    env: &Env,
    signers: &Vec<Address>,
    threshold: u32,
) -> Result<(), QuickexError> {
    if signers.len() == 0 || threshold == 0 || threshold > signers.len() {
        return Err(QuickexError::InvalidAmount);
    }
    let mut seen = Vec::new(env);
    for signer in signers.iter() {
        if seen.contains(&signer) {
            return Err(QuickexError::InvalidAmount);
        }
        seen.push_back(signer);
    }
    Ok(())
}

pub fn get_admin_signers(env: &Env) -> Vec<Address> {
    storage::get_admin_signers(env).unwrap_or_else(|| {
        let mut signers = Vec::new(env);
        if let Some(admin) = storage::get_admin(env) {
            signers.push_back(admin);
        }
        signers
    })
}

pub fn get_admin_threshold(env: &Env) -> u32 {
    storage::get_admin_threshold(env).unwrap_or(1)
}

/// Approve the next privileged admin action. A quorum is consumed by the next
/// successful Admin-only mutation.
pub fn approve_admin_action(env: &Env, caller: &Address) -> Result<u32, QuickexError> {
    require_initialized(env)?;
    caller.require_auth();
    let signers = get_admin_signers(env);
    if !signers.contains(caller) {
        return Err(QuickexError::InsufficientRole);
    }

    let round = storage::get_admin_approval_round(env);
    if storage::get_signer_approval_round(env, caller) == round {
        return Err(QuickexError::AdminActionAlreadyApproved);
    }
    storage::set_signer_approval_round(env, caller, round);
    let count = storage::get_admin_approval_count(env).saturating_add(1);
    storage::set_admin_approval_count(env, count);
    if count >= get_admin_threshold(env) {
        storage::set_admin_approval_ready(env, true);
    }
    Ok(count)
}

fn consume_admin_approval(env: &Env, caller: &Address) -> Result<(), QuickexError> {
    if get_admin_threshold(env) == 1 {
        return Ok(());
    }
    if !get_admin_signers(env).contains(caller) {
        return Err(QuickexError::InsufficientRole);
    }
    if !storage::is_admin_approval_ready(env) {
        return Err(QuickexError::InsufficientVotes);
    }
    let next_round = storage::get_admin_approval_round(env)
        .checked_add(1)
        .ok_or(QuickexError::InternalError)?;
    storage::set_admin_approval_round(env, next_round);
    storage::set_admin_approval_count(env, 0);
    storage::set_admin_approval_ready(env, false);
    Ok(())
}

pub fn configure_multisig(
    env: &Env,
    caller: &Address,
    signers: Vec<Address>,
    threshold: u32,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    validate_signers(env, &signers, threshold)?;

    let old_signers = get_admin_signers(env);
    for old_signer in old_signers.iter() {
        if !signers.contains(&old_signer) {
            let roles = storage::get_roles(env, &old_signer);
            let mut new_roles = Vec::new(env);
            for role in roles {
                if role != Role::Admin {
                    new_roles.push_back(role);
                }
            }
            storage::set_roles(env, &old_signer, &new_roles);
        }
    }
    storage::set_admin_signers(env, &signers);
    storage::set_admin_threshold(env, threshold);
    storage::set_admin_approval_round(env, 0);
    storage::set_admin_approval_count(env, 0);
    storage::set_admin_approval_ready(env, false);
    for signer in signers.iter() {
        let mut roles = storage::get_roles(env, &signer);
        if !roles.contains(Role::Admin) {
            roles.push_back(Role::Admin);
            storage::set_roles(env, &signer, &roles);
        }
    }
    Ok(())
}

/// Check if an address has a specific role.
pub fn has_role(env: &Env, address: &Address, role: Role) -> bool {
    let roles = storage::get_roles(env, address);
    roles.iter().any(|granted| role_includes(granted, role))
}

/// Return whether a granted role includes the requested permission role.
/// Admin inherits operational permissions; dispute arbitration stays separate.
fn role_includes(granted: Role, requested: Role) -> bool {
    matches!(
        (granted, requested),
        (Role::Admin, Role::Admin)
            | (Role::Admin, Role::Operator)
            | (Role::Operator, Role::Operator)
            | (Role::Arbiter, Role::Arbiter)
    )
}

/// Require that the caller holds the Admin role.
pub fn require_admin(env: &Env, caller: &Address) -> Result<(), QuickexError> {
    require_initialized(env)?;
    caller.require_auth();
    if !has_role(env, caller, Role::Admin) {
        return Err(QuickexError::InsufficientRole);
    }
    Ok(())
}

/// Require that the caller holds the Operator (or Admin) role.
pub fn require_operator(env: &Env, caller: &Address) -> Result<(), QuickexError> {
    require_initialized(env)?;
    caller.require_auth();
    if !has_role(env, caller, Role::Operator) {
        return Err(QuickexError::InsufficientRole);
    }
    Ok(())
}

/// Require that the caller holds the Arbiter role.
pub fn require_arbiter(env: &Env, caller: &Address) -> Result<(), QuickexError> {
    require_initialized(env)?;
    caller.require_auth();
    if !has_role(env, caller, Role::Arbiter) {
        return Err(QuickexError::InsufficientRole);
    }
    Ok(())
}

/// Grant a role to an address. Admin-only.
pub fn grant_role(
    env: &Env,
    caller: &Address,
    grantee: &Address,
    role: Role,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    let mut roles = storage::get_roles(env, grantee);
    if !roles.contains(role) {
        roles.push_back(role);
        storage::set_roles(env, grantee, &roles);
    }
    Ok(())
}

/// Revoke a role from an address. Admin-only.
pub fn revoke_role(
    env: &Env,
    caller: &Address,
    grantee: &Address,
    role: Role,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    let roles = storage::get_roles(env, grantee);
    let mut new_roles = Vec::new(env);
    for granted in roles.iter() {
        if granted != role {
            new_roles.push_back(granted);
        }
    }
    storage::set_roles(env, grantee, &new_roles);
    Ok(())
}

/// Transfer the primary admin address. Admin-only.
pub fn transfer_admin(
    env: &Env,
    caller: &Address,
    new_admin: Address,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    let old_admin = storage::get_admin(env).ok_or(QuickexError::Unauthorized)?;
// ─────────────────────────────────────────────────────────────────────────
// Timelocked Two-Step Admin Transfer (Issue #870)
// ─────────────────────────────────────────────────────────────────────────
//
// The contract previously exposed an instant, single-call `set_admin` that
// let a compromised admin key hand over control immediately and
// irreversibly, with no window for anyone to notice or intervene. That
// entrypoint has been removed. Admin transfer now ALWAYS goes through this
// propose -> (wait out the timelock) -> accept flow, with cancellation
// available to the current admin at any point before acceptance. There is
// no faster path left that bypasses the delay.

/// Propose a new admin, subject to a caller-chosen timelock (**Admin only**).
///
/// `delay_secs` must be at least [`storage::MIN_ADMIN_TRANSFER_DELAY`]; shorter
/// values are rejected so the timelock can't be trivially bypassed. Overwrites
/// any existing pending proposal. Emits `AdminTransferProposed`.
pub fn propose_admin_transfer(
    env: &Env,
    caller: Address,
    new_admin: Address,
    delay_secs: u64,
) -> Result<(), QuickexError> {
    require_admin(env, &caller)?;

    if delay_secs < storage::MIN_ADMIN_TRANSFER_DELAY {
        return Err(QuickexError::InvalidTimeout);
    }

    let eligible_at = env.ledger().timestamp().saturating_add(delay_secs);
    let proposal = PendingAdminProposal {
        proposed_admin: new_admin.clone(),
        proposed_by: caller.clone(),
        eligible_at,
    };
    storage::set_pending_admin_proposal(env, &proposal);

    publish_admin_transfer_proposed(env, caller, new_admin, eligible_at);
    Ok(())
}

/// Accept a pending admin-transfer proposal once its timelock has elapsed.
///
/// Must be called by the exact address named in the proposal. Performs the
/// admin/role handover in a single atomic step and clears the proposal.
/// Emits `AdminTransferAccepted`.
pub fn accept_admin_transfer(env: &Env, caller: Address) -> Result<(), QuickexError> {
    caller.require_auth();

    let proposal =
        storage::get_pending_admin_proposal(env).ok_or(QuickexError::NoPendingAdminProposal)?;

    if proposal.proposed_admin != caller {
        return Err(QuickexError::InvalidAcceptor);
    }

    if env.ledger().timestamp() < proposal.eligible_at {
        return Err(QuickexError::AdminTimelockNotElapsed);
    }

    let old_admin = storage::get_admin(env).ok_or(QuickexError::Unauthorized)?;
    let new_admin = proposal.proposed_admin;

    storage::set_admin(env, &new_admin);
    let mut roles = storage::get_roles(env, &new_admin);
    if !roles.contains(Role::Admin) {
        roles.push_back(Role::Admin);
        storage::set_roles(env, &new_admin, &roles);
    }

    storage::clear_pending_admin_proposal(env);

    publish_admin_transfer_accepted(env, old_admin.clone(), new_admin.clone());
    // Also emit the general AdminChanged event so existing indexers built
    // around `set_admin` keep working for this path too.
    publish_admin_changed(env, old_admin, new_admin);
    Ok(())
}

/// Pause the contract. Admin-only.
pub fn pause(env: &Env, caller: &Address) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    storage::set_paused(env, true, env.ledger().timestamp());
    publish_contract_paused(env, caller.clone(), true);
    Ok(())
}

/// Unpause the contract. Admin-only.
pub fn unpause(env: &Env, caller: &Address) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    storage::set_paused(env, false, env.ledger().timestamp());
    publish_contract_paused(env, caller.clone(), false);
    Ok(())
/// Cancel a pending admin-transfer proposal (**current Admin only**).
///
/// Any admin may cancel, not just the original proposer — this matters if
/// role membership changed since the proposal was made. Emits
/// `AdminTransferCancelled`.
pub fn cancel_admin_transfer(env: &Env, caller: Address) -> Result<(), QuickexError> {
    require_admin(env, &caller)?;

    let proposal =
        storage::get_pending_admin_proposal(env).ok_or(QuickexError::NoPendingAdminProposal)?;

    storage::clear_pending_admin_proposal(env);

    publish_admin_transfer_cancelled(env, caller, proposal.proposed_admin);
    Ok(())
}

/// Get the currently pending admin-transfer proposal, if any.
pub fn get_pending_admin_transfer(env: &Env) -> Option<PendingAdminProposal> {
    storage::get_pending_admin_proposal(env)
}

/// Check if the contract is paused.
pub fn is_paused(env: &Env) -> bool {
    storage::is_paused(env)
}

pub fn get_version(env: &Env) -> u32 {
    storage::get_contract_version(env).unwrap_or(storage::LEGACY_CONTRACT_VERSION)
}

/// Get the stored schema version (`0` for legacy deployments prior to schema tracking).
pub fn get_schema_version(env: &Env) -> u32 {
    storage::get_schema_version(env).unwrap_or(storage::LEGACY_SCHEMA_VERSION)
}

/// Validate that the incoming schema version is a sequential single-step upgrade
/// (`new_version == old_version + 1`).
///
/// Rejects version skips (`new_version > old_version + 1`), same-version re-upgrades,
/// and downgrades (`new_version <= old_version`) with [`QuickexError::InvalidContractVersion`].
pub fn validate_schema_version(old_version: u32, new_version: u32) -> Result<(), QuickexError> {
    match old_version.checked_add(1) {
        Some(expected) if new_version == expected => Ok(()),
        _ => Err(QuickexError::InvalidContractVersion),
    }
}

/// Rotate the fee collector address. Admin-only.
pub fn set_fee_collector(
    env: &Env,
    caller: &Address,
    new_collector: Address,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    let old_collector = storage::get_fee_collector(env);
    storage::set_fee_collector(env, &new_collector);
    publish_fee_collector_rotated(env, old_collector, new_collector);
    Ok(())
}

/// Configure the global fee. Admin-only.
pub fn set_fee_config(
    env: &Env,
    caller: &Address,
    config: FeeConfig,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    fee::set_fee_config(env, &config)?;
    Ok(())
}

/// Configure a per-asset fee. Admin-only.
pub fn set_per_asset_fee(
    env: &Env,
    caller: &Address,
    asset: Address,
    config: PerAssetFeeConfig,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    fee_router::set_per_asset_fee(env, &asset, &config)?;
    publish_per_asset_fee_set(env, asset, config);
    Ok(())
}

/// Configure the TTL extension fee. Admin-only.
pub fn set_ttl_extension_fee_config(
    env: &Env,
    caller: &Address,
    config: TtlExtensionFeeConfig,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    storage::set_ttl_extension_fee_config(env, &config);
    Ok(())
}

/// Schedule the upgrade window. Admin-only.
/// Transform contract storage sequentially from the stored `schema_version`
/// to [`storage::SCHEMA_VERSION`] (**Admin only**).
///
/// Idempotent: safe to call multiple times. When storage is already at
/// `SCHEMA_VERSION`, this function validates post-upgrade invariants and
/// returns `Ok(SCHEMA_VERSION)` without mutating state or re-emitting events.
pub fn migrate_schema(env: &Env, caller: &Address) -> Result<u32, QuickexError> {
    if storage::governance_is_initialized(env) && !storage::governance_execution_in_progress(env) {
        return Err(QuickexError::GovernanceRequired);
    }

    let from_version = get_schema_version(env);
    if from_version == storage::LEGACY_SCHEMA_VERSION {
        let admin = storage::get_admin(env).ok_or(QuickexError::Unauthorized)?;
        if !storage::governance_execution_in_progress(env) {
            caller.require_auth();
            if admin != *caller {
                return Err(QuickexError::InsufficientRole);
            }
        }

        // Legacy deployments may not have role assignments. Seed Admin role so
        // post-migration admin checks continue to work.
        let mut roles = storage::get_roles(env, &admin);
        if !roles.contains(Role::Admin) {
            roles.push_back(Role::Admin);
            storage::set_roles(env, &admin, &roles);
        }
    } else {
        require_admin(env, caller)?;
    }

    if from_version > storage::SCHEMA_VERSION {
        return Err(QuickexError::InvalidContractVersion);
    }

    // SC-W8-10 (Issue #871): apply every registered step from `from_version`
    // up to `CURRENT_CONTRACT_VERSION`, in order, via the versioned
    // migration registry. `?` propagates a mid-chain step failure as-is —
    // Soroban rolls back every write this invocation made (including any
    // earlier steps that already ran), so state is left at `from_version`,
    // never partially migrated. See `migration.rs` for the registry and
    // `upgrade_harness_failed_migration_leaves_version_at_prior_value` in
    // `upgrade_test.rs` for the end-to-end proof.
    let version = crate::migration::run(env, from_version, storage::CURRENT_CONTRACT_VERSION)?;

    // Ensure both ContractVersion and SchemaVersion keys are synchronized.
    storage::set_schema_version(env, version);

    if version != from_version {
        publish_contract_migrated(env, caller, from_version, version);
    }

    // Post-upgrade invariant checks (Issue #432 + #450)
    if let Err(_msg) = storage::assert_post_upgrade_invariants(env) {
        env.panic_with_error(QuickexError::InternalError);
    }

    Ok(version)
}

// ─────────────────────────────────────────────────────────────────────────
// Upgrade Gating (Issue #432)
// ─────────────────────────────────────────────────────────────────────────

/// Set the upgrade window during which upgrades are permitted.
///
/// **Admin only**. Define `[start, end)` epoch seconds:
/// - `start` = 0: no window set (upgrades blocked)
/// - `end` = 0: no upper bound (upgrades allowed from start onwards)
/// - Validates that start < end (when end != 0)
pub fn set_upgrade_window(
    env: &Env,
    caller: &Address,
    start: u64,
    end: u64,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    storage::set_upgrade_window(env, start, end);
    Ok(())
}

/// Set or clear the explicit emergency governance override that permits an
/// upgrade outside the scheduled upgrade window. Admin-only.
pub fn set_emergency_upgrade_override(
    env: &Env,
    caller: &Address,
    enabled: bool,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;
    storage::set_emergency_upgrade_override(env, enabled);
    Ok(())
}

/// Upgrade the contract WASM. Admin-only.
///
/// Enforces that the scheduled upgrade window is active (unless an explicit
/// emergency governance override is set) and that no upgrade is already in
/// progress. Marks the upgrade as in progress and emits `UpgradeStarted`.
pub fn upgrade(
    env: &Env,
    caller: &Address,
    new_wasm_hash: BytesN<32>,
    new_schema_version: u32,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;

    if storage::is_upgrade_in_progress(env) {
        return Err(QuickexError::UpgradeInProgress);
    }

    let emergency = storage::is_emergency_upgrade_override(env);
    if !emergency && !storage::is_upgrade_window_active(env) {
        return Err(QuickexError::UpgradeWindowNotActive);
    }

    let old_wasm_hash = env.current_contract_address();
    let old_schema_version = storage::get_schema_version(env);

    storage::set_upgrade_in_progress(env, true);
    publish_upgrade_started(
        env,
        caller.clone(),
        old_schema_version,
        new_schema_version,
        new_wasm_hash.clone(),
    );

    env.deployer()
        .update_current_contract_wasm(new_wasm_hash.clone());

    let _ = old_wasm_hash;
    Ok(())
}

/// Finalize an in-progress upgrade by running schema migration and clearing
/// the upgrade-in-progress lock. Admin-only.
pub fn finalize_upgrade(
    env: &Env,
    caller: &Address,
    new_schema_version: u32,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;
    consume_admin_approval(env, caller)?;

    if !storage::is_upgrade_in_progress(env) {
        return Err(QuickexError::UpgradeNotInProgress);
    }

    let old_schema_version = storage::get_schema_version(env);
    storage::set_schema_version(env, new_schema_version);
    storage::set_upgrade_in_progress(env, false);

    publish_contract_migrated(env, old_schema_version, new_schema_version);
    publish_upgrade_completed(env, caller.clone(), new_schema_version);
    Ok(())
}

/// Guard used by escrow mutations to block non-admin operations while an
/// upgrade is in progress.
pub fn require_not_upgrading(env: &Env) -> Result<(), QuickexError> {
    if storage::is_upgrade_in_progress(env) {
        return Err(QuickexError::UpgradeInProgress);
    }
    Ok(())
}

/// Emit a contract-upgraded event for indexers.
pub fn emit_contract_upgraded(
    env: &Env,
    caller: Address,
    new_wasm_hash: BytesN<32>,
    new_schema_version: u32,
) {
    publish_contract_upgraded(env, caller, new_wasm_hash, new_schema_version);
}

/// Return the current schema version.
pub fn get_schema_version(env: &Env) -> u32 {
    storage::get_schema_version(env)
}

/// Return whether an upgrade is currently in progress.
pub fn is_upgrade_in_progress(env: &Env) -> bool {
    storage::is_upgrade_in_progress(env)
}

/// Return whether the scheduled upgrade window is currently active.
pub fn is_upgrade_window_active(env: &Env) -> bool {
    storage::is_upgrade_window_active(env)
}

/// Return the current upgrade window bounds, if scheduled.
pub fn get_upgrade_window(env: &Env) -> Option<(u64, u64)> {
    storage::get_upgrade_window(env)
}

/// Return whether the emergency upgrade override is enabled.
pub fn is_emergency_upgrade_override(env: &Env) -> bool {
    storage::is_emergency_upgrade_override(env)
}
/// Withdraw accrued protocol fees for `token` to `recipient` (**Admin only**;
/// Issue #866 / SC-W8-05).
///
/// Draws exclusively from the accrued-fee treasury ledger
/// (`storage::AccruedFees`), which is only ever credited from the
/// platform-fee portion of a settlement that had no configured collector to
/// forward to (see `fee_router::route_payout*`). Escrowed principal is never
/// credited to this ledger, so a withdrawal can never touch it — enforced
/// structurally, not just by convention.
///
/// # Errors
/// - [`QuickexError::InvalidAmount`] – `amount` is zero or negative.
/// - [`QuickexError::Overpayment`] – `amount` exceeds the token's accrued
///   balance (reused here rather than a dedicated variant — see the
///   capacity note on [`QuickexError`]).
/// - [`QuickexError::InsufficientRole`] – caller is not admin.
pub fn withdraw_fees(
    env: &Env,
    caller: &Address,
    token: Address,
    amount: i128,
    recipient: Address,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;

    if amount <= 0 {
        return Err(QuickexError::InvalidAmount);
    }

    storage::subtract_accrued_fee(env, &token, amount)?;

    let token_client = token::Client::new(env, &token);
    token_client.transfer(&env.current_contract_address(), &recipient, &amount);

    publish_fee_withdrawn(env, token, caller.clone(), amount, recipient);
    Ok(())
}

/// Set whether a hook contract is allowed to be registered (**Admin only**).
pub fn set_hook_allowed(
    env: &Env,
    caller: &Address,
    hook_contract: Address,
    allowed: bool,
) -> Result<(), QuickexError> {
    require_admin(env, caller)?;

/// Return the contract's current version symbol.
pub fn get_contract_version(env: &Env) -> Symbol {
    storage::get_contract_version(env)
}

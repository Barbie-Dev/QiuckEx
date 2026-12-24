use crate::errors::QuickexError;
use crate::events;
use crate::storage;
use crate::types::{GovernanceAction, GovernanceConfig, GovernanceProposal};
use soroban_sdk::{Address, Env, Vec};

pub const MIN_TIMELOCK_SECS: u64 = 86_400;
pub const DEFAULT_GRACE_PERIOD_SECS: u64 = 604_800;
pub const MIN_DISPUTE_TIMEOUT_SECS: u64 = 3_600;
pub const MAX_DISPUTE_TIMEOUT_SECS: u64 = 30 * 86_400;
const MIN_SIGNERS: u32 = 2;
const MAX_SIGNERS: u32 = 16;

fn validate_dispute_timeout(timeout_secs: u64) -> Result<(), QuickexError> {
    if timeout_secs < MIN_DISPUTE_TIMEOUT_SECS || timeout_secs > MAX_DISPUTE_TIMEOUT_SECS {
        return Err(QuickexError::InvalidGovernanceConfig);
    }
    Ok(())
}

fn validate_signers(signers: &Vec<Address>, threshold: u32) -> Result<(), QuickexError> {
    let count = signers.len();
    if count < MIN_SIGNERS || count > MAX_SIGNERS || threshold < 2 || threshold > count {
        return Err(QuickexError::InvalidGovernanceConfig);
    }

    let mut left = 0;
    while left < count {
        let signer = signers
            .get(left)
            .ok_or(QuickexError::InvalidGovernanceConfig)?;
        let mut right = left + 1;
        while right < count {
            if signers.get(right).as_ref() == Some(&signer) {
                return Err(QuickexError::InvalidGovernanceConfig);
            }
            right += 1;
        }
        left += 1;
    }
    Ok(())
}

fn require_signer<'a>(
    env: &'a Env,
    caller: &'a Address,
) -> Result<GovernanceConfig, QuickexError> {
    let config = storage::get_governance_config(env)
        .ok_or(QuickexError::InvalidGovernanceConfig)?;
    if !config.signers.contains(caller) {
        return Err(QuickexError::NotGovernanceSigner);
    }
    caller.require_auth();
    Ok(config)
}

fn without_signer(env: &Env, signers: &Vec<Address>, excluded: &Address) -> Vec<Address> {
    let mut filtered = Vec::new(env);
    for signer in signers.clone() {
        if signer != *excluded {
            filtered.push_back(signer);
        }
    }
    filtered
}

fn current_signers(signers: &Vec<Address>, config: &GovernanceConfig, env: &Env) -> Vec<Address> {
    let mut filtered = Vec::new(env);
    for signer in signers.clone() {
        if config.signers.contains(&signer) {
            filtered.push_back(signer);
        }
    }
    filtered
}

fn is_expired(env: &Env, proposal: &GovernanceProposal, config: &GovernanceConfig) -> bool {
    let expiry = proposal
        .execute_after
        .saturating_add(config.grace_period_secs);
    env.ledger().timestamp() > expiry
}

pub fn initialize(
    env: &Env,
    caller: &Address,
    signers: Vec<Address>,
    threshold: u32,
    timelock_secs: u64,
) -> Result<(), QuickexError> {
    if storage::governance_is_initialized(env) {
        return Err(QuickexError::GovernanceAlreadyInitialized);
    }
    crate::admin::require_admin(env, caller)?;
    validate_signers(&signers, threshold)?;
    if timelock_secs < MIN_TIMELOCK_SECS {
        return Err(QuickexError::InvalidGovernanceConfig);
    }

    let config = GovernanceConfig {
        signers,
        threshold,
        timelock_secs,
        grace_period_secs: DEFAULT_GRACE_PERIOD_SECS,
    };
    storage::set_governance_config(env, &config);
    events::publish_governance_config_changed(env, &config);
    Ok(())
}

pub fn get_config(env: &Env) -> Option<GovernanceConfig> {
    storage::get_governance_config(env)
}

pub fn get_proposal(env: &Env, proposal_id: u64) -> Option<GovernanceProposal> {
    storage::get_governance_proposal(env, proposal_id)
}

fn validate_action(env: &Env, action: &GovernanceAction) -> Result<(), QuickexError> {
    match action {
        GovernanceAction::SetUpgradeWindow(start, end) if *end != 0 && *end <= *start => {
            Err(QuickexError::InvalidUpgradeWindow)
        }
        GovernanceAction::RotateSigners(signers, threshold) => validate_signers(signers, *threshold),
        GovernanceAction::SetTimelock(seconds) if *seconds < MIN_TIMELOCK_SECS => {
            Err(QuickexError::InvalidGovernanceConfig)
        }
        GovernanceAction::SetDisputeTimeout(seconds) => validate_dispute_timeout(*seconds),
        GovernanceAction::Upgrade(_, version) => {
            if storage::is_upgrade_in_progress(env) {
                return Err(QuickexError::UpgradeAlreadyInProgress);
            }
            let old_version = crate::admin::get_schema_version(env);
            if *version == 0
                || *version < old_version
                || *version > old_version.saturating_add(1)
            {
                return Err(QuickexError::InvalidContractVersion);
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub fn propose(
    env: &Env,
    proposer: &Address,
    action: GovernanceAction,
) -> Result<u64, QuickexError> {
    let config = require_signer(env, proposer)?;
    validate_action(env, &action)?;
    let proposal_id = storage::next_governance_proposal_id(env)
        .ok_or(QuickexError::InternalError)?;
    let execute_after = env
        .ledger()
        .timestamp()
        .checked_add(config.timelock_secs)
        .ok_or(QuickexError::InvalidTimeout)?;
    let mut approvals = Vec::new(env);
    approvals.push_back(proposer.clone());
    let proposal = GovernanceProposal {
        action,
        proposer: proposer.clone(),
        approvals,
        cancellation_votes: Vec::new(env),
        execute_after,
        executed: false,
        canceled: false,
    };
    storage::set_governance_proposal(env, proposal_id, &proposal);
    events::publish_governance_proposal_created(
        env,
        proposal_id,
        proposer.clone(),
        proposal.action.clone(),
        execute_after,
    );
    Ok(proposal_id)
}

pub fn approve(
    env: &Env,
    signer: &Address,
    proposal_id: u64,
) -> Result<u32, QuickexError> {
    let config = require_signer(env, signer)?;
    let mut proposal = storage::get_governance_proposal(env, proposal_id)
        .ok_or(QuickexError::ProposalNotFound)?;
    if proposal.executed {
        return Err(QuickexError::ProposalAlreadyExecuted);
    }
    if proposal.canceled {
        return Err(QuickexError::ProposalCanceled);
    }
    if is_expired(env, &proposal, &config) {
        return Err(QuickexError::ProposalExpired);
    }
    proposal.approvals = current_signers(&proposal.approvals, &config, env);
    proposal.cancellation_votes = current_signers(&proposal.cancellation_votes, &config, env);
    if proposal.approvals.contains(signer) {
        return Err(QuickexError::ProposalAlreadyApproved);
    }
    if proposal.cancellation_votes.contains(signer) {
        proposal.cancellation_votes = without_signer(env, &proposal.cancellation_votes, signer);
    }
    proposal.approvals.push_back(signer.clone());
    let count = proposal.approvals.len();
    storage::set_governance_proposal(env, proposal_id, &proposal);
    events::publish_governance_proposal_approved(env, proposal_id, signer.clone(), count);
    Ok(count)
}

pub fn vote_to_cancel(
    env: &Env,
    signer: &Address,
    proposal_id: u64,
) -> Result<bool, QuickexError> {
    let config = require_signer(env, signer)?;
    let mut proposal = storage::get_governance_proposal(env, proposal_id)
        .ok_or(QuickexError::ProposalNotFound)?;
    if proposal.executed {
        return Err(QuickexError::ProposalAlreadyExecuted);
    }
    if proposal.canceled {
        return Err(QuickexError::ProposalCanceled);
    }
    proposal.approvals = current_signers(&proposal.approvals, &config, env);
    proposal.cancellation_votes = current_signers(&proposal.cancellation_votes, &config, env);
    if proposal.cancellation_votes.contains(signer) {
        return Err(QuickexError::InvalidProposal);
    }
    proposal.approvals = without_signer(env, &proposal.approvals, signer);
    proposal.cancellation_votes.push_back(signer.clone());
    let vote_count = proposal.cancellation_votes.len();
    let canceled = vote_count >= config.threshold;
    proposal.canceled = canceled;
    storage::set_governance_proposal(env, proposal_id, &proposal);
    events::publish_governance_cancellation_vote(
        env,
        proposal_id,
        signer.clone(),
        vote_count,
        config.threshold,
    );
    if canceled {
        events::publish_governance_proposal_canceled(env, proposal_id, signer.clone());
    }
    Ok(canceled)
}

pub fn execute(env: &Env, proposal_id: u64) -> Result<(), QuickexError> {
    let config = storage::get_governance_config(env)
        .ok_or(QuickexError::InvalidGovernanceConfig)?;
    let mut proposal = storage::get_governance_proposal(env, proposal_id)
        .ok_or(QuickexError::ProposalNotFound)?;
    if proposal.executed {
        return Err(QuickexError::ProposalAlreadyExecuted);
    }
    if proposal.canceled {
        return Err(QuickexError::ProposalCanceled);
    }
    if is_expired(env, &proposal, &config) {
        return Err(QuickexError::ProposalExpired);
    }
    if env.ledger().timestamp() < proposal.execute_after {
        return Err(QuickexError::TimelockNotElapsed);
    }
    proposal.approvals = current_signers(&proposal.approvals, &config, env);
    if proposal.approvals.len() < config.threshold {
        return Err(QuickexError::InsufficientApprovals);
    }
    proposal.executed = true;
    storage::set_governance_proposal(env, proposal_id, &proposal);
    events::publish_governance_proposal_executed(env, proposal_id, proposal.action.clone());
    Ok(())
}

pub fn prune_expired_proposal(env: &Env, proposal_id: u64) -> Result<(), QuickexError> {
    let config = storage::get_governance_config(env)
        .ok_or(QuickexError::InvalidGovernanceConfig)?;
    let proposal = storage::get_governance_proposal(env, proposal_id)
        .ok_or(QuickexError::ProposalNotFound)?;
    if proposal.executed {
        return Err(QuickexError::ProposalAlreadyExecuted);
    }
    if !is_expired(env, &proposal, &config) {
        return Err(QuickexError::ProposalNotExpired);
    }
    storage::remove_governance_proposal(env, proposal_id);
    Ok(())
}

    match &proposal.action {
        GovernanceAction::SetUpgradeWindow(start, end) => {
            storage::set_upgrade_window(env, *start, *end);
        }
        GovernanceAction::RotateSigners(signers, threshold) => {
            validate_signers(signers, *threshold)?;
            let new_config = GovernanceConfig {
                signers: signers.clone(),
                threshold: *threshold,
                timelock_secs: config.timelock_secs,
            };
            storage::set_governance_config(env, &new_config);
            events::publish_governance_config_changed(env, &new_config);
        }
        GovernanceAction::SetTimelock(seconds) => {
            if *seconds < MIN_TIMELOCK_SECS {
                return Err(QuickexError::InvalidGovernanceConfig);
            }
            let new_config = GovernanceConfig {
                signers: config.signers.clone(),
                threshold: config.threshold,
                timelock_secs: *seconds,
            };
            storage::set_governance_config(env, &new_config);
            events::publish_governance_config_changed(env, &new_config);
        }
        GovernanceAction::SetDisputeTimeout(timeout_secs) => {
            validate_dispute_timeout(*timeout_secs)?;
            storage::set_dispute_timeout_secs(env, *timeout_secs);
            let updated_config = GovernanceConfig {
                signers: current_config.signers.clone(),
                threshold: current_config.threshold,
                timelock_secs: current_config.timelock_secs,
            };
            events::publish_governance_config_changed(env, &updated_config);
            Ok(())
        }
        GovernanceAction::Upgrade(wasm_hash, version) => {
            if storage::is_upgrade_in_progress(env) {
                return Err(QuickexError::UpgradeAlreadyInProgress);
            }
            let old_version = crate::admin::get_schema_version(env);
            if *version == 0
                || *version < old_version
                || *version > old_version.saturating_add(1)
            {
                return Err(QuickexError::InvalidContractVersion);
            }
            if !storage::is_upgrade_window_active(env) {
                return Err(QuickexError::UpgradeWindowNotActive);
            }
            let old_wasm_hash = env.deployer().current_contract_wasm_hash();
            storage::set_upgrade_in_progress(env, true);
            events::publish_upgrade_started(
                env,
                &old_wasm_hash,
                wasm_hash,
                old_version,
                *version,
            );
            env.deployer().update_current_contract_wasm(wasm_hash.clone());
        }
        _ => {}
    }

    proposal.executed = true;
    storage::set_governance_proposal(env, proposal_id, &proposal);
    events::publish_governance_proposal_executed(env, proposal_id);
    Ok(())
}

pub fn finalize_upgrade(env: &Env, new_schema_version: u32) -> Result<(), QuickexError> {
    if !storage::is_upgrade_in_progress(env) {
        return Err(QuickexError::UpgradeNotInProgress);
    }
    let old_version = crate::admin::get_schema_version(env);
    if new_schema_version == 0 || new_schema_version < old_version {
        return Err(QuickexError::InvalidContractVersion);
    }
    crate::admin::set_schema_version(env, new_schema_version);
    storage::set_upgrade_in_progress(env, false);
    let wasm_hash = env.deployer().current_contract_wasm_hash();
    events::publish_upgrade_finalized(env, &wasm_hash, old_version, new_schema_version);
    Ok(())
}
pub fn is_active_signer(env: &Env, signer: &Address) -> bool {
    storage::get_governance_config(env)
        .map(|config| config.signers.contains(signer))
        .unwrap_or(false)
}

/// Returns the configured dispute arbitration timeout in seconds.
/// Falls back to `MAX_DISPUTE_TIMEOUT_SECS` when unset so disputed escrows
/// always remain resolvable without an emergency upgrade.
pub fn get_dispute_timeout_secs(env: &Env) -> u64 {
    storage::get_dispute_timeout_secs(env).unwrap_or(MAX_DISPUTE_TIMEOUT_SECS)
}

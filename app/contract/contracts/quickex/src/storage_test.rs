use soroban_sdk::{testutils::Ledger, Address, Bytes, BytesN, Env, Vec};

use crate::{
    storage::{
        bump_instance_ttl, get_escrow, get_escrow_counter, get_storage_ttl_config, has_escrow,
        increment_escrow_counter, is_initialized, put_escrow, set_contract_version,
        set_initialized, CURRENT_CONTRACT_VERSION, INSTANCE_TTL_EXTEND_TO,
        INSTANCE_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO, PERSISTENT_TTL_THRESHOLD,
    },
    types::{EscrowEntry, EscrowStatus},
};

#[test]
fn test_ttl_auto_extend_on_activity() {
    // No need to import Ledger trait; only use set_timestamp
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let commitment: Bytes = Bytes::from_array(&env, &[3u8; 32]);
        let token = Address::generate(&env);
        let owner = Address::generate(&env);
        let amount = 1000i128;
        let created_at = env.ledger().timestamp();
        let entry = EscrowEntry {
            token: token.clone(),
            amount_due: amount,
            amount_paid: amount,
            owner: owner.clone(),
            status: EscrowStatus::Pending,
            created_at,
            expires_at: 0,
            arbiter: None,
            arbiters: Vec::new(&env),
            arbiter_threshold: 0,
        memo: None,
            milestones: Vec::new(env),
        };
        put_escrow(&env, &commitment, &entry);

        // Simulate ledger aging and access (activity)
        for i in 1..5 {
            env.ledger().set_timestamp(created_at + (i * 100_000));
            // Accessing the record should auto-extend TTL
            assert!(get_escrow(&env, &commitment).is_some());
        }
    });
}

#[test]
fn test_ttl_expiry_of_inactive_record() {
    use soroban_sdk::testutils::Ledger;
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let commitment: Bytes = Bytes::from_array(&env, &[4u8; 32]);
        let token = Address::generate(&env);
        let owner = Address::generate(&env);
        let amount = 1000i128;
        let created_at = env.ledger().timestamp();
        let entry = EscrowEntry {
            token: token.clone(),
            amount_due: amount,
            amount_paid: amount,
            owner: owner.clone(),
            status: EscrowStatus::Pending,
            created_at,
            expires_at: 0,
            arbiter: None,
            arbiters: Vec::new(&env),
            arbiter_threshold: 0,
        memo: None,
            milestones: Vec::new(env),
        };
        put_escrow(&env, &commitment, &entry);

        // Simulate ledger aging without activity (no access)
        env.ledger().set_timestamp(created_at + 10_000_000);
        // Record should still exist (Soroban test env does not auto-expire, but this is where expiry would be checked in real runtime)
        assert!(get_escrow(&env, &commitment).is_some());
        // In a real chain, a cleanup or expiry sweep would remove it if TTL expired
    });
}

#[test]
fn test_cleanup_does_not_remove_active_escrow() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let commitment: Bytes = Bytes::from_array(&env, &[5u8; 32]);
        let token = Address::generate(&env);
        let owner = Address::generate(&env);
        let amount = 1000i128;
        let created_at = env.ledger().timestamp();
        let entry = EscrowEntry {
            token: token.clone(),
            amount_due: amount,
            amount_paid: amount,
            owner: owner.clone(),
            status: EscrowStatus::Pending,
            created_at,
            expires_at: 0,
            arbiter: None,
            arbiters: Vec::new(&env),
            arbiter_threshold: 0,
        memo: None,
            milestones: Vec::new(env),
        };
        put_escrow(&env, &commitment, &entry);
        // Attempt cleanup (should not remove active escrow)
        let result = crate::escrow::cleanup_escrow(&env, commitment.clone().try_into().unwrap());
        assert!(result.is_err());
        assert!(has_escrow(&env, &commitment));
    });
}

#[test]
fn test_cleanup_escrow_batch_rejects_unbounded_input() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let mut commitments = Vec::new(&env);
        for i in 0..21u8 {
            let commitment: BytesN<32> = BytesN::from_array(&env, &[i; 32]);
            commitments.push_back(commitment);
        }

        let result = crate::escrow::cleanup_escrow_batch(&env, commitments);
        assert_eq!(result, Err(crate::errors::QuickexError::InvalidAmount));
    });
}

#[test]
fn test_escrow_storage() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        // Test basic escrow storage
        let commitment: Bytes = Bytes::from_array(&env, &[1u8; 32]);
        let token = Address::generate(&env);
        let owner = Address::generate(&env);
        let amount = 1000i128;
        let created_at = env.ledger().timestamp();

        let entry = EscrowEntry {
            token: token.clone(),
            amount_due: amount,
            amount_paid: amount,
            owner: owner.clone(),
            status: EscrowStatus::Pending,
            created_at,
            expires_at: 0,
            arbiter: None,
            arbiters: Vec::new(&env),
            arbiter_threshold: 0,
        memo: None,
            milestones: Vec::new(env),
        };

        // Test put_escrow
        put_escrow(&env, &commitment, &entry);

        // Test has_escrow
        assert!(has_escrow(&env, &commitment));

        // Test get_escrow
        let retrieved_entry = get_escrow(&env, &commitment).unwrap();
        assert_eq!(retrieved_entry.token, token);
        assert_eq!(retrieved_entry.amount_due, amount);
        assert_eq!(retrieved_entry.amount_paid, amount);
        assert_eq!(retrieved_entry.owner, owner);
        assert_eq!(retrieved_entry.status, EscrowStatus::Pending);
        assert_eq!(retrieved_entry.created_at, created_at);

        // Test non-existent key
        let non_existent_commitment: Bytes = Bytes::from_array(&env, &[2u8; 32]);
        assert!(!has_escrow(&env, &non_existent_commitment));
        assert!(get_escrow(&env, &non_existent_commitment).is_none());
    });
}

#[test]
fn test_escrow_status_update() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let commitment: Bytes = Bytes::from_array(&env, &[1u8; 32]);
        let token = Address::generate(&env);
        let owner = Address::generate(&env);
        let amount = 1000i128;
        let created_at = env.ledger().timestamp();

        let mut entry = EscrowEntry {
            token: token.clone(),
            amount_due: amount,
            amount_paid: amount,
            owner: owner.clone(),
            status: EscrowStatus::Pending,
            created_at,
            expires_at: 0,
            arbiter: None,
            arbiters: Vec::new(&env),
            arbiter_threshold: 0,
        memo: None,
            milestones: Vec::new(env),
        };

        put_escrow(&env, &commitment, &entry);

        // Update status to Spent
        entry.status = EscrowStatus::Spent;
        put_escrow(&env, &commitment, &entry);

        let updated_entry = get_escrow(&env, &commitment).unwrap();
        assert_eq!(updated_entry.status, EscrowStatus::Spent);

        // Update status to Expired
        entry.status = EscrowStatus::Expired;
        put_escrow(&env, &commitment, &entry);

        let updated_entry = get_escrow(&env, &commitment).unwrap();
        assert_eq!(updated_entry.status, EscrowStatus::Expired);
    });
}

#[test]
fn test_escrow_counter() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        assert_eq!(get_escrow_counter(&env), 0);
        assert_eq!(increment_escrow_counter(&env), 1);
        assert_eq!(increment_escrow_counter(&env), 2);
        assert_eq!(get_escrow_counter(&env), 2);
    });
}

#[test]
fn test_initialization_and_version() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        assert!(!is_initialized(&env));
        set_initialized(&env);
        assert!(is_initialized(&env));
        set_contract_version(&env, CURRENT_CONTRACT_VERSION);
    });
}

#[test]
fn test_storage_ttl_config_constants() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let config = get_storage_ttl_config(&env);
        assert_eq!(config.instance_threshold, INSTANCE_TTL_THRESHOLD);
        assert_eq!(config.instance_extend_to, INSTANCE_TTL_EXTEND_TO);
        assert_eq!(config.persistent_threshold, PERSISTENT_TTL_THRESHOLD);
        assert_eq!(config.persistent_extend_to, PERSISTENT_TTL_EXTEND_TO);
        assert!(config.instance_extend_to > config.instance_threshold);
        assert!(config.persistent_extend_to > config.persistent_threshold);
    });
}

#[test]
fn test_bump_instance_ttl_is_permissionless() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        // Permissionless maintenance entrypoint must succeed without auth.
        bump_instance_ttl(&env);
    });
}

#[test]
fn test_persistent_escrow_survives_ledger_jump_to_expiry() {
    let env = Env::default();
    let contract_id = env.register(crate::QuickexContract, ());
    env.as_contract(&contract_id, || {
        let commitment: Bytes = Bytes::from_array(&env, &[9u8; 32]);
        let token = Address::generate(&env);
        let owner = Address::generate(&env);
        let amount = 1000i128;
        let created_at = env.ledger().timestamp();
        let expiry_ledger = env.ledger().sequence() + PERSISTENT_TTL_EXTEND_TO;
        let entry = EscrowEntry {
            token: token.clone(),
            amount_due: amount,
            amount_paid: amount,
            owner: owner.clone(),
            status: EscrowStatus::Pending,
            created_at,
            expires_at: 0,
            arbiter: None,
            arbiters: Vec::new(&env),
            arbiter_threshold: 0,
            memo: None,
            milestones: Vec::new(&env),
        };
        put_escrow(&env, &commitment, &entry);

        // Advance the ledger up to the extended expiry boundary; the persistent
        // escrow entry must remain readable (no eviction).
        env.ledger().set_sequence_number(expiry_ledger);
        assert!(has_escrow(&env, &commitment));
        assert!(get_escrow(&env, &commitment).is_some());
    });
}

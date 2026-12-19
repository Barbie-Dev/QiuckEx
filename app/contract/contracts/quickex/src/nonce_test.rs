//! Tests for the nonce / replay-protection module (Domain Separation v2).
//!
//! All tests run inside a deployed contract context via `env.as_contract`
//! so that persistent storage and `current_contract_address()` are available.
//!
//! # Migration compatibility
//!
//! The legacy [`domain_prefix_v1`] function is still exported for existing
//! test fixtures.  The new [`build_canonical_payload`] / [`verify_and_consume`]
//! with an explicit [`ActionType`] should be used for all new code.
//!
//! # v2 canonical payload encoding
//!
//! `build_canonical_payload` binds the payload to the executing network and
//! contract instance so that a signature authorized on one network (e.g.
//! Testnet) is cryptographically invalid on another (e.g. Mainnet):
//!
//! ```text
//! domain_prefix_v2 = b"QUICKEX_NONCE_V2"
//! payload = domain_prefix_v2
//!         || network_id            (32 bytes, env.ledger().network_id())
//!         || contract_address      (env.current_contract_address())
//!         || signer                (Address)
//!         || nonce                 (u64, big-endian)
//!         || expires_at            (u64, big-endian)
//!         || action_type           (u32, big-endian)
//! ```
//!
//! `hash_canonical_payload` returns `env.crypto().sha256(&payload)`.

#[cfg(test)]
mod tests {
    use soroban_sdk::testutils::{Address as _, Ledger};

    use crate::{
        errors::QuickexError,
        nonce::{
            self, build_canonical_payload, domain_prefix_v1, hash_canonical_payload, is_nonce_used,
            verify_and_consume, ActionType,
        },
        test_context::TestContext,
    };

    // ── Happy path ────────────────────────────────────────────────────────────

    #[test]
    fn fresh_nonce_within_window_succeeds() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            let result = verify_and_consume(&ctx.env, &signer, 1, 2_000_000, ActionType::Withdraw);
            assert!(result.is_ok());
        });
    }

    #[test]
    fn nonce_is_marked_used_after_consumption() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            assert!(!is_nonce_used(&ctx.env, &signer, 42, ActionType::Withdraw));
            verify_and_consume(&ctx.env, &signer, 42, 2_000_000, ActionType::Withdraw).unwrap();
            assert!(is_nonce_used(&ctx.env, &signer, 42, ActionType::Withdraw));
        });
    }

    // ── Cross-network / cross-contract replay protection (v2) ─────────────────

    #[test]
    fn identical_payload_under_different_network_ids_yields_distinct_digests() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        // Testnet network id (32 bytes).
        let testnet_id = soroban_sdk::BytesN::from_array(&ctx.env, &[0xce; 32]);
        // Mainnet network id (32 bytes).
        let mainnet_id = soroban_sdk::BytesN::from_array(&ctx.env, &[0x01; 32]);

        ctx.env.as_contract(&contract_id, || {
            ctx.env.ledger().set_network_id(testnet_id.clone());
            let testnet_payload =
                build_canonical_payload(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw);
            let testnet_hash = hash_canonical_payload(&ctx.env, &testnet_payload);

            ctx.env.ledger().set_network_id(mainnet_id.clone());
            let mainnet_payload =
                build_canonical_payload(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw);
            let mainnet_hash = hash_canonical_payload(&ctx.env, &mainnet_payload);

            assert_ne!(
                testnet_hash, mainnet_hash,
                "identical nonce payloads must hash differently across networks"
            );
        });
    }

    #[test]
    fn identical_payload_under_different_contract_addresses_yields_distinct_digests() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_a = ctx.client.address.clone();
        let contract_b = soroban_sdk::Address::generate(&ctx.env);

        let hash_a = ctx.env.as_contract(&contract_a, || {
            let payload =
                build_canonical_payload(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw);
            hash_canonical_payload(&ctx.env, &payload)
        });

        let hash_b = ctx.env.as_contract(&contract_b, || {
            let payload =
                build_canonical_payload(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw);
            hash_canonical_payload(&ctx.env, &payload)
        });

        assert_ne!(
            hash_a, hash_b,
            "identical nonce payloads must hash differently across contract addresses"
        );
    }

    // ── Replay protection ─────────────────────────────────────────────────────

    #[test]
    fn replay_same_nonce_fails_with_nonce_already_used() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            verify_and_consume(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw).unwrap();
            let result = verify_and_consume(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw);
            assert_eq!(result, Err(QuickexError::NonceAlreadyUsed));
        });
    }

    #[test]
    fn different_signers_same_nonce_are_independent() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer_a = soroban_sdk::Address::generate(&ctx.env);
        let signer_b = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            verify_and_consume(&ctx.env, &signer_a, 1, 2_000_000, ActionType::Withdraw).unwrap();
            assert!(
                verify_and_consume(&ctx.env, &signer_b, 1, 2_000_000, ActionType::Withdraw).is_ok()
            );
        });
    }

    // ── Cross-method replay protection (NEW for v2) ───────────────────────────

    #[test]
    fn same_nonce_different_actions_are_independent() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            // Same nonce, different actions — both must succeed because the
            // NonceKey includes the ActionType.
            verify_and_consume(&ctx.env, &signer, 7, 2_000_000, ActionType::Withdraw).unwrap();
            verify_and_consume(&ctx.env, &signer, 7, 2_000_000, ActionType::Refund).unwrap();
            verify_and_consume(&ctx.env, &signer, 7, 2_000_000, ActionType::Deposit).unwrap();
        });
    }

    #[test]
    fn same_nonce_same_action_rejected_across_methods() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            verify_and_consume(&ctx.env, &signer, 42, 2_000_000, ActionType::Withdraw).unwrap();
            let result = verify_and_consume(&ctx.env, &signer, 42, 2_000_000, ActionType::Withdraw);
            assert_eq!(result, Err(QuickexError::NonceAlreadyUsed));
        });
    }

    #[test]
    fn all_action_types_are_distinct() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();
        let nonce = 99u64;

        ctx.env.as_contract(&contract_id, || {
            let actions = [
                ActionType::Withdraw,
                ActionType::Refund,
                ActionType::Dispute,
                ActionType::ResolveDispute,
                ActionType::VoteForDispute,
                ActionType::ResolveDisputeMultiSig,
                ActionType::Deposit,
                ActionType::DepositWithCommitment,
                ActionType::DepositPartial,
                ActionType::PartialPayment,
                ActionType::StealthDeposit,
                ActionType::StealthWithdraw,
                ActionType::SetPrivacy,
                ActionType::Upgrade,
            ];
            for action in &actions {
                assert!(
                    verify_and_consume(&ctx.env, &signer, nonce, 2_000_000, *action).is_ok(),
                    "action {:?} should accept nonce {nonce}",
                    action,
                );
            }
        });
    }

    // ── Expiry enforcement ────────────────────────────────────────────────────

    #[test]
    fn expired_signature_fails_with_signature_expired() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            let result = verify_and_consume(&ctx.env, &signer, 1, 999_999, ActionType::Withdraw);
            assert_eq!(result, Err(QuickexError::SignatureExpired));
        });
    }

    #[test]
    fn signature_at_exact_expiry_boundary_fails() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            let result = verify_and_consume(&ctx.env, &signer, 1, 1_000_000, ActionType::Withdraw);
            assert_eq!(result, Err(QuickexError::SignatureExpired));
        });
    }

    #[test]
    fn signature_one_second_before_expiry_succeeds() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            let result = verify_and_consume(&ctx.env, &signer, 1, 1_000_001, ActionType::Withdraw);
            assert!(result.is_ok());
        });
    }

    // ── Nonce gaps ────────────────────────────────────────────────────────────

    #[test]
    fn non_sequential_nonces_are_independent() {
        let ctx = TestContext::new();
        ctx.env.ledger().set_timestamp(1_000_000);
        let signer = soroban_sdk::Address::generate(&ctx.env);
        let contract_id = ctx.client.address.clone();

        ctx.env.as_contract(&contract_id, || {
            verify_and_consume(&ctx.env, &signer, 1, 2_000_000, ActionType::Withdraw).unwrap();
            verify_and_consume(&ctx.env, &signer, 100, 2_000_000, ActionType::Withdraw).unwrap();
            verify_and_consume(&ctx.env, &signer, 1_000_000, 2_000_000, ActionType::Withdraw)
                .unwrap();
        });
    }

    // ── Legacy v1 domain prefix remains available ─────────────────────────────

    #[test]
    fn legacy_domain_prefix_v1_is_stable() {
        let ctx = TestContext::new();
        let prefix = domain_prefix_v1(&ctx.env);
        assert_eq!(prefix.len(), 16);
    }
}

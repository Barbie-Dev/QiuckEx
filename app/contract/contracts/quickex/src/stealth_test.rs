//! Tests for the stealth address PoC (Issue #157 – Privacy v2).

use crate::{
    errors::QuickexError, stealth, types::StealthDepositParams, EscrowStatus, QuickexContract,
    QuickexContractClient,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Address, BytesN, Env,
};

/// Default nonce and valid_until values for test helper calls.
/// These are passed to functions that now require nonce verification.
/// Each test uses a unique nonce to avoid collisions.
#[allow(dead_code)]
const TEST_NONCE_BASE: u64 = 9000;
const TEST_VALID_UNTIL: u64 = 2_000_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn setup<'a>() -> (Env, QuickexContractClient<'a>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(QuickexContract, ());
    let client = QuickexContractClient::new(&env, &contract_id);
    (env, client)
}

fn create_test_token(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

/// Simulate the off-chain DH key derivation so tests can compute the correct
/// stealth address without needing a real EC library.
fn compute_stealth_address(env: &Env, eph_pub: &BytesN<32>, spend_pub: &BytesN<32>) -> BytesN<32> {
    let shared = stealth::derive_shared_secret(env, eph_pub, spend_pub);
    stealth::derive_stealth_address(env, spend_pub, &shared)
}

/// Mint `amount` tokens to `recipient`.
fn mint(env: &Env, token: &Address, recipient: &Address, amount: i128) {
    token::StellarAssetClient::new(env, token).mint(recipient, &amount);
}

/// Build a `StealthDepositParams` with the given fields.
#[allow(clippy::too_many_arguments)]
fn make_params(
    sender: Address,
    token: Address,
    amount_due: i128,
    amount_paid: i128,
    eph_pub: BytesN<32>,
    spend_pub: BytesN<32>,
    stealth_address: BytesN<32>,
    timeout_secs: u64,
) -> StealthDepositParams {
    StealthDepositParams {
        sender,
        token,
        amount_due,
        amount_paid,
        eph_pub,
        spend_pub,
        stealth_address,
        timeout_secs,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// Happy path: sender registers ephemeral key, recipient withdraws.
#[test]
fn test_stealth_full_flow() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 1_000;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[1u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[2u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    let returned_stealth = client.register_ephemeral_key(
        &make_params(
            sender,
            token.clone(),
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            0,
        ),
        &1000,
        &2000000,
    );

    assert_eq!(returned_stealth, stealth_address);
    assert_eq!(
        client.get_stealth_status(&stealth_address),
        Some(EscrowStatus::Pending)
    );

    let ok = client.stealth_withdraw(
        &recipient,
        &eph_pub,
        &spend_pub,
        &stealth_address,
        &1000,
        &TEST_VALID_UNTIL,
    );
    assert!(ok);

    assert_eq!(
        client.get_stealth_status(&stealth_address),
        Some(EscrowStatus::Spent)
    );

    let token_client = token::Client::new(&env, &token);
    assert_eq!(token_client.balance(&recipient), amount);
}

/// Registering with a wrong stealth address must fail.
#[test]
fn test_register_wrong_stealth_address_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 500;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[3u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[4u8; 32]);
    let wrong_stealth: BytesN<32> = BytesN::from_array(&env, &[0u8; 32]);

    mint(&env, &token, &sender, amount);

    let err = client
        .try_register_ephemeral_key(
            &make_params(
                sender,
                token,
                amount,
                amount,
                eph_pub,
                spend_pub,
                wrong_stealth,
                0,
            ),
            &1001,
            &2000000,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressMismatch);
}

/// Registering the same stealth address twice must fail.
#[test]
fn test_register_duplicate_stealth_address_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 200;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[5u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[6u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount * 2);

    client.register_ephemeral_key(
        &make_params(
            sender.clone(),
            token.clone(),
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            0,
        ),
        &1001,
        &TEST_VALID_UNTIL,
    );

    let err = client
        .try_register_ephemeral_key(
            &make_params(
                sender,
                token,
                amount,
                amount,
                eph_pub,
                spend_pub,
                stealth_address,
                0,
            ),
            &1002,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressAlreadyUsed);
}

/// Withdrawing with wrong spend_pub must fail.
#[test]
fn test_stealth_withdraw_wrong_spend_pub_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 300;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[7u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[8u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.register_ephemeral_key(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub.clone(),
            spend_pub,
            stealth_address.clone(),
            0,
        ),
        &1001,
        &TEST_VALID_UNTIL,
    );

    let wrong_spend_pub: BytesN<32> = BytesN::from_array(&env, &[99u8; 32]);

    let err = client
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &wrong_spend_pub,
            &stealth_address,
            &1002,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressMismatch);
}

/// Double withdrawal must fail with AlreadySpent.
#[test]
fn test_stealth_double_withdraw_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 400;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[9u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[10u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.register_ephemeral_key(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            0,
        ),
        &1001,
        &TEST_VALID_UNTIL,
    );

    client.stealth_withdraw(
        &recipient,
        &eph_pub,
        &spend_pub,
        &stealth_address,
        &1002,
        &TEST_VALID_UNTIL,
    );

    let err = client
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &spend_pub,
            &stealth_address,
            &1003,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::AlreadySpent);
}

/// Withdrawal after expiry must fail with EscrowExpired.
#[test]
fn test_stealth_withdraw_after_expiry_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 600;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[11u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[12u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.register_ephemeral_key(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            100,
        ),
        &1001,
        &2000000,
    );

    env.ledger().with_mut(|l| l.timestamp += 200);

    let err = client
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &spend_pub,
            &stealth_address,
            &1002,
            &2000001,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::EscrowExpired);
}

/// Registering with zero amount must fail.
#[test]
fn test_stealth_register_zero_amount_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[13u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[14u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    let err = client
        .try_register_ephemeral_key(
            &make_params(sender, token, 0, 0, eph_pub, spend_pub, stealth_address, 0),
            &1001,
            &2000000,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::InvalidAmount);
}

/// Querying a non-existent stealth address returns None.
#[test]
fn test_get_stealth_status_not_found() {
    let (env, client) = setup();
    let unknown: BytesN<32> = BytesN::from_array(&env, &[0u8; 32]);
    assert_eq!(client.get_stealth_status(&unknown), None);
}

/// When contract is paused, register_ephemeral_key must fail.
#[test]
fn test_stealth_register_fails_when_paused() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let admin = Address::generate(&env);
    let amount: i128 = 100;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[15u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[16u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    client.initialize(&admin);
    client.set_paused(&admin, &true, &1u32);

    mint(&env, &token, &sender, amount);

    let err = client
        .try_register_ephemeral_key(
            &make_params(
                sender,
                token,
                amount,
                amount,
                eph_pub,
                spend_pub,
                stealth_address,
                0,
            ),
            &1001,
            &2000000,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::ContractPaused);
}

// ---------------------------------------------------------------------------
// Announce / Activate / Revoke lifecycle tests
// ---------------------------------------------------------------------------

/// Happy path: announce a stealth payment, then activate it.
#[test]
fn test_announce_then_activate_happy_path() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 700;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[21u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[22u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.announce_stealth_payment(
        &make_params(
            sender.clone(),
            token.clone(),
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            0,
        ),
        &2001,
        &TEST_VALID_UNTIL,
    );

    assert_eq!(
        client.get_stealth_status(&stealth_address),
        Some(EscrowStatus::Pending)
    );

    client.activate_stealth_payment(&sender, &stealth_address, &2002, &TEST_VALID_UNTIL);

    assert_eq!(
        client.get_stealth_status(&stealth_address),
        Some(EscrowStatus::Pending)
    );
}

/// Announcing the same stealth address twice must fail (replay protection).
#[test]
fn test_announce_duplicate_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 250;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[23u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[24u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount * 2);

    client.announce_stealth_payment(
        &make_params(
            sender.clone(),
            token.clone(),
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            0,
        ),
        &2001,
        &TEST_VALID_UNTIL,
    );

    let err = client
        .try_announce_stealth_payment(
            &make_params(
                sender,
                token,
                amount,
                amount,
                eph_pub,
                spend_pub,
                stealth_address,
                0,
            ),
            &2002,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressAlreadyUsed);
}

/// Revoking before the grace period expires must fail.
#[test]
fn test_revoke_before_grace_expiry_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 350;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[25u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[26u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.announce_stealth_payment(
        &make_params(
            sender.clone(),
            token,
            amount,
            amount,
            eph_pub,
            spend_pub,
            stealth_address.clone(),
            1000,
        ),
        &2001,
        &TEST_VALID_UNTIL,
    );

    let err = client
        .try_revoke_stealth_payment(&sender, &stealth_address, &2002, &TEST_VALID_UNTIL)
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::GracePeriodNotExpired);
}

/// Revoking after the grace period expires must succeed and refund the sender.
#[test]
fn test_revoke_after_grace_expiry_succeeds() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 450;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[27u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[28u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.announce_stealth_payment(
        &make_params(
            sender.clone(),
            token.clone(),
            amount,
            amount,
            eph_pub,
            spend_pub,
            stealth_address.clone(),
            100,
        ),
        &2001,
        &TEST_VALID_UNTIL,
    );

    env.ledger().with_mut(|l| l.timestamp += 200);

    client.revoke_stealth_payment(&sender, &stealth_address, &2002, &TEST_VALID_UNTIL);

    assert_eq!(
        client.get_stealth_status(&stealth_address),
        Some(EscrowStatus::Refunded)
    );

    let token_client = token::Client::new(&env, &token);
    assert_eq!(token_client.balance(&sender), amount);
}

/// Revoking from an unauthorized caller must fail.
#[test]
fn test_revoke_unauthorized_caller_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let attacker = Address::generate(&env);
    let amount: i128 = 550;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[29u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[30u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.announce_stealth_payment(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub,
            spend_pub,
            stealth_address.clone(),
            100,
        ),
        &2001,
        &TEST_VALID_UNTIL,
    );

    env.ledger().with_mut(|l| l.timestamp += 200);

    let err = client
        .try_revoke_stealth_payment(&attacker, &stealth_address, &2002, &TEST_VALID_UNTIL)
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::Unauthorized);
}

/// Announcing with a malformed (mismatched) stealth address must fail.
#[test]
fn test_announce_malformed_stealth_address_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let amount: i128 = 650;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[31u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[32u8; 32]);
    let wrong_stealth: BytesN<32> = BytesN::from_array(&env, &[0u8; 32]);

    mint(&env, &token, &sender, amount);

    let err = client
        .try_announce_stealth_payment(
            &make_params(
                sender,
                token,
                amount,
                amount,
                eph_pub,
                spend_pub,
                wrong_stealth,
                0,
            ),
            &2001,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressMismatch);
}

/// Announcing with a zero amount must fail (malformed input).
#[test]
fn test_announce_zero_amount_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[33u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[34u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    let err = client
        .try_announce_stealth_payment(
            &make_params(sender, token, 0, 0, eph_pub, spend_pub, stealth_address, 0),
            &2001,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::InvalidAmount);
}

// ---------------------------------------------------------------------------
// Issue #698: nullifier registry & double-spend protection tests
// ---------------------------------------------------------------------------

/// Same-escrow replay: after a successful withdrawal, a second withdrawal with
/// a fresh nonce must fail deterministically (nullifier consumed / AlreadySpent).
#[test]
fn test_stealth_withdraw_replay_same_escrow_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 800;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[41u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[42u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.register_ephemeral_key(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            0,
        ),
        &3001,
        &TEST_VALID_UNTIL,
    );

    let ok = client.stealth_withdraw(
        &recipient,
        &eph_pub,
        &spend_pub,
        &stealth_address,
        &3002,
        &TEST_VALID_UNTIL,
    );
    assert!(ok);

    // Replay with a fresh nonce must be rejected by the nullifier registry.
    let err = client
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &spend_pub,
            &stealth_address,
            &3003,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::AlreadySpent);
}

/// Cross-escrow ephemeral key reuse: a proof valid for one escrow must not be
/// accepted against a different escrow's stealth address.
#[test]
fn test_stealth_withdraw_cross_escrow_key_reuse_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 900;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[43u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[44u8; 32]);
    let stealth_a = compute_stealth_address(&env, &eph_pub, &spend_pub);

    // Second escrow uses a distinct spend key so its stealth address differs.
    let spend_pub_b: BytesN<32> = BytesN::from_array(&env, &[45u8; 32]);
    let stealth_b = compute_stealth_address(&env, &eph_pub, &spend_pub_b);

    mint(&env, &token, &sender, amount * 2);

    client.register_ephemeral_key(
        &make_params(
            sender.clone(),
            token.clone(),
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_a.clone(),
            0,
        ),
        &3101,
        &TEST_VALID_UNTIL,
    );

    client.register_ephemeral_key(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub.clone(),
            spend_pub_b.clone(),
            stealth_b.clone(),
            0,
        ),
        &3102,
        &TEST_VALID_UNTIL,
    );

    // Attempt to withdraw escrow B using escrow A's spend key / proof.
    let err = client
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &spend_pub,
            &stealth_b,
            &3103,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressMismatch);
}

/// Cross-contract domain separation: stealth addresses derived under two
/// different contract deployments must differ, and a proof from contract A
/// must not verify under contract B.
#[test]
fn test_stealth_cross_contract_domain_separation() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_a = env.register(QuickexContract, ());
    let contract_b = env.register(QuickexContract, ());
    let client_a = QuickexContractClient::new(&env, &contract_a);
    let client_b = QuickexContractClient::new(&env, &contract_b);

    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 1_000;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[46u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[47u8; 32]);

    // Derive the stealth address in the context of each contract deployment.
    let stealth_a = contract_a.as_contract(&env, || {
        compute_stealth_address(&env, &eph_pub, &spend_pub)
    });
    let stealth_b = contract_b.as_contract(&env, || {
        compute_stealth_address(&env, &eph_pub, &spend_pub)
    });

    assert_ne!(
        stealth_a, stealth_b,
        "stealth derivation must be domain-separated per contract"
    );

    mint(&env, &token, &sender, amount);

    client_a.register_ephemeral_key(
        &make_params(
            sender,
            token,
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_a.clone(),
            0,
        ),
        &3201,
        &TEST_VALID_UNTIL,
    );

    // A proof derived for contract A must not withdraw under contract B.
    let err = client_b
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &spend_pub,
            &stealth_a,
            &3202,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(err, QuickexError::StealthAddressMismatch);
}

/// Post-refund stealth claim: once an escrow has been refunded (terminal
/// state), a stealth withdrawal attempt must fail.
#[test]
fn test_stealth_withdraw_after_refund_fails() {
    let (env, client) = setup();
    let token = create_test_token(&env);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let amount: i128 = 1_100;

    let eph_pub: BytesN<32> = BytesN::from_array(&env, &[48u8; 32]);
    let spend_pub: BytesN<32> = BytesN::from_array(&env, &[49u8; 32]);
    let stealth_address = compute_stealth_address(&env, &eph_pub, &spend_pub);

    mint(&env, &token, &sender, amount);

    client.announce_stealth_payment(
        &make_params(
            sender.clone(),
            token.clone(),
            amount,
            amount,
            eph_pub.clone(),
            spend_pub.clone(),
            stealth_address.clone(),
            100,
        ),
        &3301,
        &TEST_VALID_UNTIL,
    );

    env.ledger().with_mut(|l| l.timestamp += 200);

    client.revoke_stealth_payment(&sender, &stealth_address, &3302, &TEST_VALID_UNTIL);

    assert_eq!(
        client.get_stealth_status(&stealth_address),
        Some(EscrowStatus::Refunded)
    );

    let err = client
        .try_stealth_withdraw(
            &recipient,
            &eph_pub,
            &spend_pub,
            &stealth_address,
            &3303,
            &TEST_VALID_UNTIL,
        )
        .unwrap_err()
        .unwrap();

    assert!(
        matches!(
            err,
            QuickexError::AlreadySpent
                | QuickexError::EscrowExpired
                | QuickexError::InvalidState
        ),
        "unexpected error after refund: {:?}",
        err
    );
}

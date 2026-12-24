//! Invariant tests for the QuickEx escrow contract.
//!
//! These tests are explicitly mapped to the invariants documented in
//! `docs/INVARIANTS.md`:
//!
//! * INV-01 — The server never takes custody of user funds.
//! * INV-02 — No user funds can be lost: every deposit is either withdrawn by
//!   the intended recipient or refunded to the depositor.
//! * INV-03 — Escrow balance consistency: the contract's tracked balance for an
//!   escrow always equals the sum of funds actually held for that escrow.
//!
//! Each test carries a `// Verifies: INV-XX` comment so that the mapping is
//! machine-checkable by tooling.

#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Address, Env,
};

use crate::{QuickExContract, QuickExContractClient};

/// Helper: deploy the contract and return a client plus the contract address.
fn setup_contract(env: &Env) -> (QuickExContractClient<'_>, Address) {
    let contract_id = env.register_contract(None, QuickExContract);
    let client = QuickExContractClient::new(env, &contract_id);
    (client, contract_id)
}

/// Helper: create a Stellar asset contract and mint `amount` to `to`.
fn create_token<'a>(
    env: &'a Env,
    admin: &Address,
    to: &Address,
    amount: i128,
) -> (token::Client<'a>, token::StellarAssetClient<'a>) {
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token_client = token::Client::new(env, &sac.address());
    let token_admin = token::StellarAssetClient::new(env, &sac.address());
    token_admin.mint(to, &amount);
    (token_client, token_admin)
}

// ---------------------------------------------------------------------------
// INV-01 — The server never takes custody of user funds.
// ---------------------------------------------------------------------------

/// Verifies: INV-01
///
/// After a deposit, the funds must live in the escrow contract, never in any
/// server-controlled account. We assert that the depositor's balance decreased
/// by exactly the deposit amount and that the contract holds those funds.
#[test]
fn inv01_deposit_never_moves_funds_to_server() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, contract_id) = setup_contract(&env);

    let amount: i128 = 400;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    // The depositor paid exactly `amount`.
    assert_eq!(token_client.balance(&depositor), 600);

    // The contract (escrow), not any server account, holds the funds.
    assert_eq!(token_client.balance(&contract_id), amount);

    // The escrow is recorded and owned by the depositor/recipient pair.
    let escrow = client.get_escrow(&escrow_id);
    assert_eq!(escrow.depositor, depositor);
    assert_eq!(escrow.recipient, recipient);
    assert_eq!(escrow.amount, amount);
}

/// Verifies: INV-01
///
/// A withdrawal must transfer funds directly from the escrow contract to the
/// recipient. No intermediate server address may ever hold the funds.
#[test]
fn inv01_withdraw_pays_recipient_directly() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, contract_id) = setup_contract(&env);

    let amount: i128 = 250;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    client.withdraw(&escrow_id, &recipient);

    // Recipient received the funds directly.
    assert_eq!(token_client.balance(&recipient), amount);

    // The contract no longer holds the escrowed funds.
    assert_eq!(token_client.balance(&contract_id), 0);
}

/// Verifies: INV-01
///
/// A refund must return funds directly to the depositor, never routing them
/// through a server-controlled account.
#[test]
fn inv01_refund_returns_funds_to_depositor() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, contract_id) = setup_contract(&env);

    let amount: i128 = 300;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    // Advance time past the refund window so the depositor may reclaim funds.
    env.ledger().with_mut(|l| {
        l.timestamp += 60 * 60 * 24 * 30;
    });

    client.refund(&escrow_id, &depositor);

    // Depositor got their funds back in full.
    assert_eq!(token_client.balance(&depositor), 1_000);

    // Contract holds nothing afterwards.
    assert_eq!(token_client.balance(&contract_id), 0);
}

// ---------------------------------------------------------------------------
// INV-02 — No user funds can be lost.
// ---------------------------------------------------------------------------

/// Verifies: INV-02
///
/// Every deposit must be resolvable: either the recipient withdraws it or the
/// depositor refunds it. Here we exercise the happy-path withdrawal and assert
/// the full amount reaches the recipient (no leakage).
#[test]
fn inv02_withdraw_transfers_full_amount_no_loss() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 5_000);

    let (client, _contract_id) = setup_contract(&env);

    let amount: i128 = 1_234;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    client.withdraw(&escrow_id, &recipient);

    // Recipient receives the exact amount; nothing is lost to fees or the server.
    assert_eq!(token_client.balance(&recipient), amount);

    // The escrow is marked resolved and cannot be double-spent.
    let escrow = client.get_escrow(&escrow_id);
    assert!(escrow.resolved);
}

/// Verifies: INV-02
///
/// A refund path must return the full amount to the depositor. No funds may be
/// lost even when the recipient never claims the escrow.
#[test]
fn inv02_refund_transfers_full_amount_no_loss() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 2_000);

    let (client, _contract_id) = setup_contract(&env);

    let amount: i128 = 777;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    env.ledger().with_mut(|l| {
        l.timestamp += 60 * 60 * 24 * 30;
    });

    client.refund(&escrow_id, &depositor);

    // Depositor is made whole: original balance restored.
    assert_eq!(token_client.balance(&depositor), 2_000);

    // Escrow is resolved and cannot be refunded again.
    let escrow = client.get_escrow(&escrow_id);
    assert!(escrow.resolved);
}

/// Verifies: INV-02
///
/// A disputed escrow must still resolve to exactly one party (recipient or
/// depositor) with the full amount. Funds must never be stranded.
#[test]
fn inv02_dispute_resolves_without_fund_loss() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_500);

    let (client, contract_id) = setup_contract(&env);

    let amount: i128 = 500;

    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    // Dispute and resolve in favour of the recipient.
    client.dispute(&escrow_id, &depositor);
    client.resolve_dispute(&escrow_id, &recipient);

    // Recipient received the full amount; nothing stranded in the contract.
    assert_eq!(token_client.balance(&recipient), amount);
    assert_eq!(token_client.balance(&contract_id), 0);

    let escrow = client.get_escrow(&escrow_id);
    assert!(escrow.resolved);
}

// ---------------------------------------------------------------------------
// INV-03 — Escrow balance consistency.
// ---------------------------------------------------------------------------

/// Verifies: INV-03
///
/// The contract's tracked balance for an escrow must always equal the funds
/// actually held for it. After a deposit the contract balance equals the
/// escrow amount; after a full withdrawal it is zero.
#[test]
fn inv03_tracked_balance_matches_held_funds() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, contract_id) = setup_contract(&env);

    let amount: i128 = 600;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    // Tracked amount equals held funds.
    let escrow = client.get_escrow(&escrow_id);
    assert_eq!(escrow.amount, amount);
    assert_eq!(token_client.balance(&contract_id), amount);

    client.withdraw(&escrow_id, &recipient);

    // After withdrawal the contract holds nothing for this escrow.
    assert_eq!(token_client.balance(&contract_id), 0);
}

// ---------------------------------------------------------------------------
// INV-04 — Terminal states are final.
// ---------------------------------------------------------------------------

/// Verifies: INV-04
///
/// Once an escrow is resolved (withdrawn or refunded) it must be terminal and
/// cannot be resolved a second time.
#[test]
fn inv04_resolved_escrow_is_terminal() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, _contract_id) = setup_contract(&env);

    let amount: i128 = 400;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &amount);

    client.withdraw(&escrow_id, &recipient);

    let escrow = client.get_escrow(&escrow_id);
    assert!(escrow.resolved);

    // A second withdrawal must not succeed.
    let second = client.try_withdraw(&escrow_id, &recipient);
    assert!(second.is_err());
}

// ---------------------------------------------------------------------------
// INV-10 — Partial / milestone releases conserve value and prevent overpay.
// ---------------------------------------------------------------------------

/// Verifies: INV-01, INV-03, INV-04, INV-10
///
/// Arbitrary multi-tranche release sequences must never release more than the
/// deposited principal, must conserve value across releases plus refund, and
/// must transition to a terminal state on the final tranche.
#[test]
fn inv10_partial_release_sequence_conserves_value() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 10_000);

    let (client, contract_id) = setup_contract(&env);

    let principal: i128 = 1_000;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &principal);

    // Release a sequence of tranches that sum to the principal.
    let tranches: [i128; 4] = [100, 250, 150, 500];
    let mut released: i128 = 0;

    for tranche in tranches.iter() {
        client.release_partial(&escrow_id, &recipient, tranche);
        released = released.checked_add(*tranche).unwrap();

        // INV-03: tracked released amount matches cumulative releases.
        let escrow = client.get_escrow(&escrow_id);
        assert_eq!(escrow.released_amount, released);

        // INV-01: contract holds exactly principal - released.
        assert_eq!(token_client.balance(&contract_id), principal - released);
    }

    // INV-10: cumulative releases never exceed principal.
    assert_eq!(released, principal);

    // INV-04: final tranche transitions escrow to terminal state.
    let escrow = client.get_escrow(&escrow_id);
    assert!(escrow.resolved);

    // INV-01: recipient received exactly the principal.
    assert_eq!(token_client.balance(&recipient), principal);
    assert_eq!(token_client.balance(&contract_id), 0);
}

/// Verifies: INV-03, INV-10
///
/// A tranche that would push cumulative releases past the principal must be
/// rejected (no overpayment).
#[test]
fn inv10_overpayment_tranche_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, _contract_id) = setup_contract(&env);

    let principal: i128 = 500;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &principal);

    client.release_partial(&escrow_id, &recipient, &300);

    // Attempting to release more than the remaining principal must fail.
    let over = client.try_release_partial(&escrow_id, &recipient, &300);
    assert!(over.is_err());
}

/// Verifies: INV-01, INV-10
///
/// Micro-tranche fee-evasion attacks must be prevented: repeated tiny releases
/// must not round protocol fees down to zero.
#[test]
fn inv10_micro_tranche_fee_evasion_prevented() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, _contract_id) = setup_contract(&env);

    let principal: i128 = 1_000;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &principal);

    // A micro-tranche below the minimum tranche size must be rejected.
    let micro = client.try_release_partial(&escrow_id, &recipient, &1);
    assert!(micro.is_err());
}

/// Verifies: INV-01, INV-04, INV-10
///
/// After expiry, a refund must return strictly `principal - released_amount`
/// and mark the escrow terminal.
#[test]
fn inv10_refund_after_partial_release_returns_unreleased() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let depositor = Address::generate(&env);
    let recipient = Address::generate(&env);

    let (token_client, _token_admin) = create_token(&env, &admin, &depositor, 1_000);

    let (client, contract_id) = setup_contract(&env);

    let principal: i128 = 800;
    let escrow_id = client.deposit(&depositor, &recipient, &token_client.address, &principal);

    let released: i128 = 300;
    client.release_partial(&escrow_id, &recipient, &released);

    env.ledger().with_mut(|l| {
        l.timestamp += 60 * 60 * 24 * 30;
    });

    client.refund(&escrow_id, &depositor);

    // INV-01: depositor receives strictly principal - released.
    assert_eq!(token_client.balance(&depositor), 1_000 - released);
    assert_eq!(token_client.balance(&recipient), released);
    assert_eq!(token_client.balance(&contract_id), 0);

    // INV-04: escrow is terminal after refund.
    let escrow = client.get_escrow(&escrow_id);
    assert!(escrow.resolved);
}

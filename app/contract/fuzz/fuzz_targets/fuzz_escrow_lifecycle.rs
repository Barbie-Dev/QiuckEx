#![no_main]

use libfuzzer_sys::fuzz_target;
use quickex::{
    batch_refund, batch_withdraw, create_escrow, dispute, refund, resolve_dispute, withdraw,
    Escrow, EscrowStatus, QuickexContract, QuickexContractClient,
};
use soroban_sdk::{testutils::Address as _, token, Address, Env, Vec};

/// Structured operation chosen by the fuzzer for each step of the lifecycle.
#[derive(Clone, Copy, Debug)]
enum Op {
    Withdraw,
    Refund,
    Dispute,
    ResolveDispute,
    BatchWithdraw,
    BatchRefund,
}

fn decode_op(byte: u8) -> Op {
    match byte % 6 {
        0 => Op::Withdraw,
        1 => Op::Refund,
        2 => Op::Dispute,
        3 => Op::ResolveDispute,
        4 => Op::BatchWithdraw,
        _ => Op::BatchRefund,
    }
}

/// INV-01: total balance held by the contract equals the sum of all escrow
/// amounts that have not yet been settled (withdrawn or refunded).
fn assert_inv_01(env: &Env, contract: &Address, escrows: &Vec<Escrow>) {
    let token_client = token::Client::new(env, &escrows.get(0).unwrap().token);
    let contract_balance = token_client.balance(contract);
    let mut expected: i128 = 0;
    for escrow in escrows.iter() {
        if escrow.status == EscrowStatus::Active {
            expected += escrow.amount;
        }
    }
    assert_eq!(contract_balance, expected, "INV-01 balance conservation breached");
}

/// INV-03: no escrow may ever be paid out more than its original amount.
fn assert_inv_03(escrow: &Escrow) {
    assert!(
        escrow.amount >= 0,
        "INV-03 no overpayment: negative amount"
    );
    assert!(
        escrow.paid_out <= escrow.amount,
        "INV-03 no overpayment: paid_out exceeds amount"
    );
}

/// INV-04: an escrow may only be settled once; settled escrows must not be
/// active and must not be re-settled by a subsequent operation.
fn assert_inv_04(escrow: &Escrow) {
    match escrow.status {
        EscrowStatus::Active => {
            assert_eq!(escrow.paid_out, 0, "INV-04 active escrow already paid");
        }
        EscrowStatus::Withdrawn | EscrowStatus::Refunded | EscrowStatus::Resolved => {
            assert_eq!(
                escrow.paid_out, escrow.amount,
                "INV-04 settled escrow not fully paid"
            );
        }
    }
}

/// INV-10: any fee charged must never exceed the configured fee ceiling.
fn assert_inv_10(fee: i128, amount: i128, ceiling_bps: u32) {
    let max_fee = amount.saturating_mul(ceiling_bps as i128) / 10_000;
    assert!(
        fee <= max_fee,
        "INV-10 fee ceiling breached: fee={} max={}",
        fee,
        max_fee
    );
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 2 {
        return;
    }

    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, QuickexContract);
    let client = QuickexContractClient::new(&env, &contract_id);

    let token_admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract(token_admin.clone());
    let token_client = token::Client::new(&env, &token_id);
    let token_admin_client = token::StellarAssetClient::new(&env, &token_id);

    let owner = Address::generate(&env);
    let recipient = Address::generate(&env);
    let arbiter = Address::generate(&env);

    // Seed the owner with a bounded amount derived from the fuzz input.
    let seed_amount: i128 = (data[0] as i128) * 1_000 + 1_000;
    token_admin_client.mint(&owner, &seed_amount);

    let fee_ceiling_bps: u32 = 500; // 5% ceiling for INV-10
    client.set_fee_ceiling(&fee_ceiling_bps);

    // Create a small set of escrows to exercise interleaved operations.
    let mut escrows: Vec<Escrow> = Vec::new(&env);
    let escrow_count = (data[1] % 4) as usize + 1;
    for i in 0..escrow_count {
        let amount: i128 = ((data.get(2 + i).copied().unwrap_or(1) as i128) % 100) * 100 + 100;
        let escrow = create_escrow(
            &env,
            &client,
            &owner,
            &recipient,
            &arbiter,
            &token_id,
            &amount,
        );
        escrows.push(escrow);
    }

    // Drive an arbitrary interleaved sequence of operations.
    let mut cursor = 2 + escrow_count;
    while cursor < data.len() {
        let op = decode_op(data[cursor]);
        let idx = (data[cursor] as usize) % escrows.len();
        let escrow = escrows.get(idx as u32).unwrap();

        match op {
            Op::Withdraw => {
                let _ = withdraw(&env, &client, &escrow.id, &recipient);
            }
            Op::Refund => {
                let _ = refund(&env, &client, &escrow.id, &owner);
            }
            Op::Dispute => {
                let _ = dispute(&env, &client, &escrow.id, &owner);
            }
            Op::ResolveDispute => {
                let _ = resolve_dispute(&env, &client, &escrow.id, &arbiter, true);
            }
            Op::BatchWithdraw => {
                let ids = Vec::from_array(&env, [escrow.id]);
                let _ = batch_withdraw(&env, &client, &ids, &recipient);
            }
            Op::BatchRefund => {
                let ids = Vec::from_array(&env, [escrow.id]);
                let _ = batch_refund(&env, &client, &ids, &owner);
            }
        }

        // Re-read the escrow state and assert invariants after every step.
        let updated = client.get_escrow(&escrow.id);
        assert_inv_03(&updated);
        assert_inv_04(&updated);
        assert_inv_10(updated.fee, updated.amount, fee_ceiling_bps);
        assert_inv_01(&env, &contract_id, &escrows);

        cursor += 1;
    }
});

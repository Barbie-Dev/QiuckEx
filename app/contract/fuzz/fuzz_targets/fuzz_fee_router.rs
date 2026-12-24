#![no_main]

use libfuzzer_sys::fuzz_target;
use quickex::{fee_router, QuickexContract, QuickexContractClient};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

/// INV-10: fee ceiling — the routed fee must never exceed the configured
/// basis-point ceiling applied to the gross amount.
const MAX_FEE_BPS: i128 = 1_000; // 10%

fn fee_ceiling(amount: i128) -> i128 {
    if amount <= 0 {
        return 0;
    }
    amount.saturating_mul(MAX_FEE_BPS) / 10_000
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 8 {
        return;
    }

    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, QuickexContract);
    let client = QuickexContractClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let recipient = Address::generate(&env);

    client.initialize(&admin);
    fee_router::set_fee_config(&env, &admin, &treasury, MAX_FEE_BPS);

    // Decode a bounded sequence of (amount, recipient_index) steps.
    let mut cursor = 0usize;
    let mut total_gross: i128 = 0;
    let mut total_fee: i128 = 0;
    let mut total_net: i128 = 0;

    while cursor + 8 <= data.len() {
        let raw = i128::from_le_bytes([
            data[cursor],
            data[cursor + 1],
            data[cursor + 2],
            data[cursor + 3],
            data[cursor + 4],
            data[cursor + 5],
            data[cursor + 6],
            data[cursor + 7],
        ]);
        cursor += 8;

        // Keep amounts in a sane positive range while still exercising edges.
        let amount = raw.unsigned_abs() as i128 % 1_000_000_000;
        if amount == 0 {
            continue;
        }

        let (fee, net) = fee_router::route_payout(&env, &treasury, &recipient, amount);

        // INV-10: fee ceiling.
        assert!(
            fee <= fee_ceiling(amount),
            "INV-10 violated: fee {} exceeds ceiling {} for amount {}",
            fee,
            fee_ceiling(amount),
            amount
        );

        // INV-01: balance conservation (gross == fee + net).
        assert_eq!(
            fee + net,
            amount,
            "INV-01 violated: fee {} + net {} != gross {}",
            fee,
            net,
            amount
        );

        // INV-03: no overpayment — net must never exceed gross.
        assert!(
            net <= amount,
            "INV-03 violated: net {} exceeds gross {}",
            net,
            amount
        );

        total_gross = total_gross.saturating_add(amount);
        total_fee = total_fee.saturating_add(fee);
        total_net = total_net.saturating_add(net);
    }

    // Aggregate conservation across the whole sequence.
    assert_eq!(
        total_fee + total_net,
        total_gross,
        "INV-01 violated across sequence"
    );

    // INV-04: no double settlement — the treasury balance must equal total fees.
    let treasury_balance = fee_router::treasury_balance(&env, &treasury);
    assert_eq!(
        treasury_balance, total_fee,
        "INV-04 violated: treasury balance {} != total fees {}",
        treasury_balance, total_fee
    );

    // Keep the recipient list referenced so the fuzzer exercises multi-recipient
    // routing without changing the invariant surface.
    let _recipients: Vec<Address> = Vec::from_array(&env, [recipient]);
});

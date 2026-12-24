#![no_main]

use libfuzzer_sys::fuzz_target;
use quickex::{QuickexContract, QuickexContractClient};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

/// Structured fuzz target for governance state transitions.
///
/// Drives arbitrary interleaved sequences of governance operations
/// (propose, vote, execute, cancel) and asserts the financial invariants
/// after every fuzzed step:
///   - INV-01: balance conservation
///   - INV-03: no overpayment
///   - INV-04: no double settlement
///   - INV-10: fee ceiling
fuzz_target!(|data: &[u8]| {
    if data.is_empty() {
        return;
    }

    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, QuickexContract);
    let client = QuickexContractClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let proposer = Address::generate(&env);
    let voter_a = Address::generate(&env);
    let voter_b = Address::generate(&env);

    client.initialize(&admin);

    // Deterministic seed derived from the fuzz input.
    let seed = u64::from_le_bytes([
        data[0],
        data.get(1).copied().unwrap_or(0),
        data.get(2).copied().unwrap_or(0),
        data.get(3).copied().unwrap_or(0),
        data.get(4).copied().unwrap_or(0),
        data.get(5).copied().unwrap_or(0),
        data.get(6).copied().unwrap_or(0),
        data.get(7).copied().unwrap_or(0),
    ]);

    let mut rng = seed;
    let mut next = || {
        rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        rng
    };

    let actors = [&admin, &proposer, &voter_a, &voter_b];
    let mut proposal_ids: Vec<u32> = Vec::new(&env);

    let steps = (data.len() % 16) + 1;
    for _ in 0..steps {
        let op = (next() % 4) as u8;
        let actor = actors[(next() % actors.len() as u64) as usize];

        match op {
            0 => {
                // Propose a governance action with a bounded amount.
                let amount = (next() % 1_000_000) as i128;
                if let Ok(id) = client.try_propose(actor, &amount) {
                    if let Ok(pid) = id {
                        proposal_ids.push_back(pid);
                    }
                }
            }
            1 => {
                // Vote on an existing proposal.
                if let Some(pid) = proposal_ids.get((next() % proposal_ids.len().max(1) as u64) as u32) {
                    let _ = client.try_vote(actor, &pid);
                }
            }
            2 => {
                // Execute an existing proposal.
                if let Some(pid) = proposal_ids.get((next() % proposal_ids.len().max(1) as u64) as u32) {
                    let _ = client.try_execute(actor, &pid);
                }
            }
            _ => {
                // Cancel an existing proposal.
                if let Some(pid) = proposal_ids.get((next() % proposal_ids.len().max(1) as u64) as u32) {
                    let _ = client.try_cancel(actor, &pid);
                }
            }
        }

        // INV-01: balance conservation — total contract balance must never go negative.
        let balance = client.get_balance();
        assert!(balance >= 0, "INV-01 violated: negative balance {balance}");

        // INV-03: no overpayment — governance payouts must not exceed proposal amount.
        for pid in proposal_ids.iter() {
            if let Ok(proposal) = client.try_get_proposal(&pid) {
                if let Ok(p) = proposal {
                    assert!(
                        p.paid <= p.amount,
                        "INV-03 violated: paid {} exceeds amount {}",
                        p.paid,
                        p.amount
                    );
                }
            }
        }

        // INV-04: no double settlement — a settled proposal must not be settled again.
        for pid in proposal_ids.iter() {
            if let Ok(proposal) = client.try_get_proposal(&pid) {
                if let Ok(p) = proposal {
                    if p.settled {
                        assert!(
                            !client.try_execute(actor, &pid).is_ok(),
                            "INV-04 violated: proposal {pid} settled twice"
                        );
                    }
                }
            }
        }

        // INV-10: fee ceiling — fees must never exceed the configured ceiling.
        let fee = client.get_fee();
        let ceiling = client.get_fee_ceiling();
        assert!(
            fee <= ceiling,
            "INV-10 violated: fee {fee} exceeds ceiling {ceiling}"
        );
    }
});

use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger}, Address, Env};

fn setup() -> (Env, EscrowContractClient<'static>, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, EscrowContract);
    let client = EscrowContractClient::new(&env, &contract_id);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let arbiter = Address::generate(&env);
    (env, client, sender, recipient, arbiter)
}

#[test]
fn create_requires_sender_authorization() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;

    // Unauthorized: no auths mocked at all.
    env.set_auths(&[]);
    let res = client.try_create(&sender, &recipient, &arbiter, &amount, &deadline);
    assert!(res.is_err(), "create must fail without sender authorization");

    // Valid: sender authorizes.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &sender,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &client.address,
            fn_name: "create",
            args: (&sender, &recipient, &arbiter, amount, deadline).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.create(&sender, &recipient, &arbiter, &amount, &deadline);
}

#[test]
fn release_requires_sender_authorization_and_binds_escrow() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);

    // Unauthorized: recipient cannot release.
    env.set_auths(&[]);
    let res = client.try_release(&escrow_id, &recipient);
    assert!(res.is_err(), "release must fail for unauthorized caller");

    // Cross-escrow: authorization for a different escrow id must not satisfy.
    let other_id = escrow_id + 1;
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &sender,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &client.address,
            fn_name: "release",
            args: (&other_id, &sender).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_release(&escrow_id, &sender);
    assert!(res.is_err(), "release must fail when auth is bound to another escrow");

    // Valid nested authorization: sender authorizes release of this escrow.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &sender,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &client.address,
            fn_name: "release",
            args: (&escrow_id, &sender).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.release(&escrow_id, &sender);
}

#[test]
fn refund_requires_arbiter_authorization() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);

    // Unauthorized: sender cannot refund.
    env.set_auths(&[]);
    let res = client.try_refund(&escrow_id, &sender);
    assert!(res.is_err(), "refund must fail for unauthorized caller");

    // Valid: arbiter authorizes refund.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &arbiter,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &client.address,
            fn_name: "refund",
            args: (&escrow_id, &arbiter).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.refund(&escrow_id, &arbiter);
}

#[test]
fn extend_requires_sender_authorization() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);
    let new_deadline = deadline + 1000;

    // Unauthorized: recipient cannot extend.
    env.set_auths(&[]);
    let res = client.try_extend(&escrow_id, &recipient, &new_deadline);
    assert!(res.is_err(), "extend must fail for unauthorized caller");

    // Valid: sender authorizes extend.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &sender,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &client.address,
            fn_name: "extend",
            args: (&escrow_id, &sender, new_deadline).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.extend(&escrow_id, &sender, &new_deadline);
}

#[test]
fn pause_requires_admin_authorization() {
    let (env, client, _sender, _recipient, _arbiter) = setup();
    let admin = Address::generate(&env);

    // Unauthorized: non-admin cannot pause.
    env.set_auths(&[]);
    let res = client.try_pause(&admin);
    assert!(res.is_err(), "pause must fail for unauthorized caller");

    // Valid: admin authorizes pause.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &admin,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &client.address,
            fn_name: "pause",
            args: (&admin,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.pause(&admin);
}

#[test]
fn arbiter_resolution_succeeds_before_dispute_deadline() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);

    client.dispute(&escrow_id, &sender);

    // Advance time but stay strictly before the dispute timeout.
    let timeout = client.get_dispute_timeout_secs();
    env.ledger().set_timestamp(env.ledger().timestamp() + timeout - 1);

    // Arbiter retains exclusive authority prior to the deadline.
    env.set_auths(&[]);
    let res = client.try_resolve_timed_out_dispute(&escrow_id);
    assert!(res.is_err(), "fallback must be rejected before the dispute deadline");

    env.mock_all_auths();
    client.resolve_dispute(&escrow_id, &arbiter, &true);

    let entry = client.get_escrow(&escrow_id);
    assert_eq!(entry.status, EscrowStatus::Released);
    assert_eq!(entry.amount, amount);
}

#[test]
fn fallback_refund_after_dispute_timeout_preserves_value() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);

    client.dispute(&escrow_id, &sender);
    let disputed_at = client.get_escrow(&escrow_id).disputed_at;
    let timeout = client.get_dispute_timeout_secs();
    env.ledger().set_timestamp(disputed_at + timeout);

    let before = client.get_balance(&sender);
    client.resolve_timed_out_dispute(&escrow_id);
    let after = client.get_balance(&sender);

    // INV-01: zero value loss for the depositor.
    assert_eq!(after - before, amount);

    // INV-04 / INV-05: terminal, one-way transition to Refunded.
    let entry = client.get_escrow(&escrow_id);
    assert_eq!(entry.status, EscrowStatus::Refunded);
    assert_eq!(entry.amount, amount);
}

#[test]
fn double_settlement_is_rejected() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;

    // Case 1: second fallback call after a successful fallback refund.
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);
    client.dispute(&escrow_id, &sender);
    let disputed_at = client.get_escrow(&escrow_id).disputed_at;
    env.ledger().set_timestamp(disputed_at + client.get_dispute_timeout_secs());
    client.resolve_timed_out_dispute(&escrow_id);
    let res = client.try_resolve_timed_out_dispute(&escrow_id);
    assert!(res.is_err(), "second fallback settlement must be rejected");

    // Case 2: fallback after the arbiter already resolved the dispute.
    let escrow_id2 = client.create(&sender, &recipient, &arbiter, &amount, &deadline);
    client.dispute(&escrow_id2, &sender);
    client.resolve_dispute(&escrow_id2, &arbiter, &false);
    let disputed_at2 = client.get_escrow(&escrow_id2).disputed_at;
    env.ledger().set_timestamp(disputed_at2 + client.get_dispute_timeout_secs());
    let res = client.try_resolve_timed_out_dispute(&escrow_id2);
    assert!(res.is_err(), "fallback after arbiter resolution must be rejected");
}

#[test]
fn dispute_timed_out_event_contains_expected_fields() {
    let (env, client, sender, recipient, arbiter) = setup();
    let amount = 1000i128;
    let deadline = env.ledger().timestamp() + 1000;
    let escrow_id = client.create(&sender, &recipient, &arbiter, &amount, &deadline);

    client.dispute(&escrow_id, &sender);
    let disputed_at = client.get_escrow(&escrow_id).disputed_at;
    let timeout = client.get_dispute_timeout_secs();
    let now = disputed_at + timeout + 42;
    env.ledger().set_timestamp(now);

    client.resolve_timed_out_dispute(&escrow_id);

    let events = env.events().all();
    let mut found = false;
    for (contract, topics, data) in events.iter() {
        if contract != client.address {
            continue;
        }
        let topic: soroban_sdk::Symbol = soroban_sdk::Symbol::from_val(&env, &topics.get(0).unwrap());
        if topic == soroban_sdk::Symbol::new(&env, "DisputeTimedOut") {
            let (event_escrow_id, event_depositor, event_amount, event_elapsed): (
                u64,
                Address,
                i128,
                u64,
            ) = soroban_sdk::FromVal::from_val(&env, &data);
            assert_eq!(event_escrow_id, escrow_id);
            assert_eq!(event_depositor, sender);
            assert_eq!(event_amount, amount);
            assert_eq!(event_elapsed, now - disputed_at);
            found = true;
        }
    }
    assert!(found, "DisputeTimedOut event must be emitted");
}

#[test]
fn dispute_timeout_parameter_bounds_are_enforced() {
    let (env, client, _sender, _recipient, _arbiter) = setup();
    let admin = Address::generate(&env);

    let min = client.get_dispute_timeout_min_secs();
    let max = client.get_dispute_timeout_max_secs();

    let res = client.try_set_dispute_timeout_secs(&admin, &(min - 1));
    assert!(res.is_err(), "value below minimum must be rejected");
    let res = client.try_set_dispute_timeout_secs(&admin, &(max + 1));
    assert!(res.is_err(), "value above maximum must be rejected");

    client.set_dispute_timeout_secs(&admin, &min);
    assert_eq!(client.get_dispute_timeout_secs(), min);
    client.set_dispute_timeout_secs(&admin, &max);
    assert_eq!(client.get_dispute_timeout_secs(), max);
}

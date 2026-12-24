#![cfg(test)]

use crate::{
    asset_compatibility::{
        AssetCompatibility, AssetCompatibilityError, AssetCompatibilityRegistry,
    },
    escrow::{EscrowContract, EscrowContractClient},
    storage::{AssetConfig, DataKey},
    QuickexContract, QuickexContractClient, QuickexError,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, String,
};

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/// Minimal mock token that simulates a fee-on-transfer asset: every transfer
/// moves `amount` out of the sender but only credits `amount - fee` to the
/// recipient. Used to verify INV-01 (Conservation of Value) enforcement.
mod mock_fee_token {
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};

    #[contracttype]
    #[derive(Clone)]
    pub enum DataKey {
        Balance(Address),
        FeeBps,
    }

    #[contract]
    pub struct MockFeeToken;

    #[contractimpl]
    impl MockFeeToken {
        pub fn initialize(env: Env, fee_bps: u32) {
            env.storage().instance().set(&DataKey::FeeBps, &fee_bps);
        }

        pub fn mint(env: Env, to: Address, amount: i128) {
            let key = DataKey::Balance(to.clone());
            let cur: i128 = env.storage().persistent().get(&key).unwrap_or(0);
            env.storage().persistent().set(&key, &(cur + amount));
        }

        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage()
                .persistent()
                .get(&DataKey::Balance(id))
                .unwrap_or(0)
        }

        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            from.require_auth();
            let fee_bps: u32 = env.storage().instance().get(&DataKey::FeeBps).unwrap_or(0);
            let fee = amount * (fee_bps as i128) / 10_000;
            let received = amount - fee;

            let from_key = DataKey::Balance(from);
            let from_bal: i128 = env.storage().persistent().get(&from_key).unwrap_or(0);
            assert!(from_bal >= amount, "insufficient balance");
            env.storage().persistent().set(&from_key, &(from_bal - amount));

            let to_key = DataKey::Balance(to);
            let to_bal: i128 = env.storage().persistent().get(&to_key).unwrap_or(0);
            env.storage().persistent().set(&to_key, &(to_bal + received));
        }

        pub fn transfer_from(env: Env, spender: Address, from: Address, to: Address, amount: i128) {
            spender.require_auth();
            Self::transfer(env, from, to, amount);
        }

        pub fn decimals(_env: Env) -> u32 {
            7
        }
    }
}

use mock_fee_token::{MockFeeToken, MockFeeTokenClient};

fn setup_env() -> (Env, QuickexContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.timestamp = 1_700_000_000;
    });

    let contract_id = env.register(QuickexContract, ());
    let client = QuickexContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    client.initialize(&admin);

    (env, client, admin)
}

fn register_asset(
    env: &Env,
    client: &QuickexContractClient,
    admin: &Address,
    asset: &Address,
    decimals: u32,
    min_deposit: i128,
    max_deposit: i128,
    allowed: bool,
) {
    let cfg = AssetConfig {
        asset: asset.clone(),
        allowed,
        decimals,
        min_deposit,
        max_deposit,
        fee_exempt: false,
    };
    client.set_asset_config(admin, &cfg);
}

/// Asserts that no escrow state was written for the given depositor/asset pair.
fn assert_no_escrow_write(env: &Env, contract_id: &Address, depositor: &Address) {
    let _ = (env, contract_id, depositor);
    // Escrow storage is keyed by (depositor, asset, nonce). After a rejected
    // deposit the contract must not have persisted any escrow entry for the
    // depositor. We verify by querying the depositor's escrow count.
    let client = QuickexContractClient::new(env, contract_id);
    let count = client.get_escrow_count(depositor);
    assert_eq!(count, 0, "rejected deposit must not persist escrow state");
}

// ---------------------------------------------------------------------------
// Native XLM SAC
// ---------------------------------------------------------------------------

#[test]
fn native_xlm_sac_deposit_succeeds_within_bounds() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &xlm);
    let token = TokenClient::new(&env, &xlm);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &10_000_0000000i128);

    register_asset(&env, &client, &admin, &xlm, 7, 1_0000000, 1_000_0000000, true);

    let amount = 100_0000000i128;
    client.deposit(&depositor, &xlm, &amount);

    assert_eq!(token.balance(&contract_id), amount);
    assert_eq!(client.get_escrow_count(&depositor), 1);
}

// ---------------------------------------------------------------------------
// Classic USDC SAC
// ---------------------------------------------------------------------------

#[test]
fn classic_usdc_sac_deposit_succeeds() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &usdc);
    let token = TokenClient::new(&env, &usdc);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &5_000_0000000i128);

    register_asset(&env, &client, &admin, &usdc, 7, 1_0000000, 1_000_0000000, true);

    let amount = 250_0000000i128;
    client.deposit(&depositor, &usdc, &amount);

    assert_eq!(token.balance(&contract_id), amount);
    assert_eq!(client.get_escrow_count(&depositor), 1);
}

// ---------------------------------------------------------------------------
// Custom 7-decimal asset
// ---------------------------------------------------------------------------

#[test]
fn custom_seven_decimal_asset_accepted_with_matching_decimals() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &asset);
    let token = TokenClient::new(&env, &asset);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &1_000_0000000i128);

    register_asset(&env, &client, &admin, &asset, 7, 1_0000000, 1_000_0000000, true);

    let amount = 50_0000000i128;
    client.deposit(&depositor, &asset, &amount);

    assert_eq!(token.balance(&contract_id), amount);
    assert_eq!(client.get_escrow_count(&depositor), 1);
}

#[test]
fn custom_seven_decimal_asset_rejected_when_decimals_misconfigured() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &asset);
    let token = TokenClient::new(&env, &asset);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &1_000_0000000i128);

    // Configure with wrong decimals (6 instead of 7).
    register_asset(&env, &client, &admin, &asset, 6, 1_0000000, 1_000_0000000, true);

    let amount = 50_0000000i128;
    let result = client.try_deposit(&depositor, &asset, &amount);
    assert_eq!(result, Err(Ok(QuickexError::AssetDecimalsMismatch)));

    assert_eq!(token.balance(&contract_id), 0);
    assert_no_escrow_write(&env, &contract_id, &depositor);
}

// ---------------------------------------------------------------------------
// Fee-on-transfer token
// ---------------------------------------------------------------------------

#[test]
fn fee_on_transfer_token_rejected_and_no_state_written() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let fee_token_id = env.register(MockFeeToken, ());
    let fee_token = MockFeeTokenClient::new(&env, &fee_token_id);
    fee_token.initialize(&100); // 1% fee

    let depositor = Address::generate(&env);
    fee_token.mint(&depositor, &1_000_0000000i128);

    register_asset(&env, &client, &admin, &fee_token_id, 7, 1_0000000, 1_000_0000000, true);

    let amount = 100_0000000i128;
    let result = client.try_deposit(&depositor, &fee_token_id, &amount);
    assert_eq!(result, Err(Ok(QuickexError::FeeOnTransferDetected)));

    // Contract must not have received any balance and no escrow persisted.
    assert_eq!(fee_token.balance(&contract_id), 0);
    assert_no_escrow_write(&env, &contract_id, &depositor);
}

// ---------------------------------------------------------------------------
// Unsupported / disabled asset
// ---------------------------------------------------------------------------

#[test]
fn disabled_asset_deposit_fails_before_state_mutation() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &asset);
    let token = TokenClient::new(&env, &asset);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &1_000_0000000i128);

    register_asset(&env, &client, &admin, &asset, 7, 1_0000000, 1_000_0000000, false);

    let amount = 50_0000000i128;
    let result = client.try_deposit(&depositor, &asset, &amount);
    assert_eq!(result, Err(Ok(QuickexError::AssetNotAllowed)));

    assert_eq!(token.balance(&contract_id), 0);
    assert_no_escrow_write(&env, &contract_id, &depositor);
}

#[test]
fn unregistered_asset_deposit_fails_before_state_mutation() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &asset);
    let token = TokenClient::new(&env, &asset);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &1_000_0000000i128);

    // No asset config registered at all.
    let amount = 50_0000000i128;
    let result = client.try_deposit(&depositor, &asset, &amount);
    assert_eq!(result, Err(Ok(QuickexError::AssetNotAllowed)));

    assert_eq!(token.balance(&contract_id), 0);
    assert_no_escrow_write(&env, &contract_id, &depositor);
}

// ---------------------------------------------------------------------------
// Per-asset min/max bounds
// ---------------------------------------------------------------------------

#[test]
fn deposit_below_min_deposit_rejected() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &asset);
    let token = TokenClient::new(&env, &asset);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &1_000_0000000i128);

    register_asset(&env, &client, &admin, &asset, 7, 10_0000000, 1_000_0000000, true);

    let amount = 5_0000000i128; // below min
    let result = client.try_deposit(&depositor, &asset, &amount);
    assert_eq!(result, Err(Ok(QuickexError::DepositBelowMinimum)));

    assert_eq!(token.balance(&contract_id), 0);
    assert_no_escrow_write(&env, &contract_id, &depositor);
}

#[test]
fn deposit_above_max_deposit_rejected() {
    let (env, client, admin) = setup_env();
    let contract_id = client.address.clone();

    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let sac = StellarAssetClient::new(&env, &asset);
    let token = TokenClient::new(&env, &asset);

    let depositor = Address::generate(&env);
    sac.mint(&depositor, &100_000_0000000i128);

    register_asset(&env, &client, &admin, &asset, 7, 1_0000000, 10_0000000, true);

    let amount = 50_0000000i128; // above max
    let result = client.try_deposit(&depositor, &asset, &amount);
    assert_eq!(result, Err(Ok(QuickexError::DepositAboveMaximum)));

    assert_eq!(token.balance(&contract_id), 0);
    assert_no_escrow_write(&env, &contract_id, &depositor);
}
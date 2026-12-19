use crate::{errors::QuickexError, events, storage, types::CachedOraclePrice};
use soroban_sdk::{Address, Env, Vec};

/// Maximum number of observations retained per asset in the ring buffer.
pub const ORACLE_OBSERVATION_WINDOW: u32 = 5;

/// Default maximum single-update deviation (in basis points) when no explicit
/// circuit-breaker threshold is configured.
pub const DEFAULT_MAX_DEVIATION_BPS: u32 = 1_000;

/// Read-only view of the oracle fee configuration.
pub fn get_oracle_fee_config(env: &Env) -> Option<crate::types::OracleFeeConfig> {
    storage::get_oracle_fee_config(env)
}

/// Fetch a cached oracle price and validate it is not stale.
///
/// Returns `Ok((price_micros, recorded_at))` when a fresh price exists, or
/// `Err(QuickexError::OracleStalePrice)` when the cached price exceeds the
/// configured staleness threshold, or `Err(QuickexError::OraclePriceUnavailable)`
/// when no price has been cached yet.
pub fn fetch_price(env: &Env, _oracle: &Address) -> Result<(i128, u64), QuickexError> {
    let cached =
        storage::get_cached_oracle_price(env).ok_or(QuickexError::OraclePriceUnavailable)?;

    if cached.price_micros <= 0 {
        return Err(QuickexError::OraclePriceInvalid);
    }

    let config = storage::get_oracle_fee_config(env).ok_or(QuickexError::OraclePriceUnavailable)?;

    let now = env.ledger().timestamp();
    let age = now.saturating_sub(cached.recorded_at);

    if age > config.stale_threshold_secs {
        return Err(QuickexError::OracleStalePrice);
    }

    Ok((cached.price_micros, cached.recorded_at))
}

/// Record a new oracle price in the contract storage.
///
/// Only callable by the contract itself (admin-gated at the call site).
/// Enforces strict monotonic timestamps and a deviation circuit breaker
/// relative to the prior valid observation. Emits `OraclePriceUpdated` on
/// success and `OracleDeviationRejected` when a spike is rejected.
pub fn record_price(env: &Env, price_micros: i128) -> Result<(), QuickexError> {
    if price_micros <= 0 {
        return Err(QuickexError::OraclePriceInvalid);
    }

    let now = env.ledger().timestamp();

    // Enforce strict monotonic observation timestamps.
    if let Some(prev) = storage::get_cached_oracle_price(env) {
        if now <= prev.recorded_at {
            return Err(QuickexError::OraclePriceInvalid);
        }

        // Deviation circuit breaker relative to the prior valid observation.
        let max_deviation_bps = get_max_deviation_bps(env);
        if exceeds_deviation_bps(prev.price_micros, price_micros, max_deviation_bps) {
            events::publish_oracle_deviation_rejected(env, price_micros, prev.price_micros, now);
            return Err(QuickexError::OraclePriceInvalid);
        }
    }

    let record = CachedOraclePrice {
        price_micros,
        recorded_at: now,
    };

    storage::set_cached_oracle_price(env, &record);
    push_observation(env, &record);
    events::publish_oracle_price_updated(env, price_micros, now);

    Ok(())
}

/// Compute a median/TWAP-resistant price from the bounded observation ring
/// buffer. Returns `None` when there are insufficient observations to form a
/// robust estimate, allowing callers to fall back to static fee basis points.
pub fn get_twap_price(env: &Env) -> Option<i128> {
    let observations = get_observations(env);
    let len = observations.len();
    if len == 0 {
        return None;
    }

    // Require at least 3 observations for a robust median; otherwise fall back.
    if len < 3 {
        return None;
    }

    let mut prices: Vec<i128> = Vec::new(env);
    for i in 0..len {
        if let Some(obs) = observations.get(i) {
            prices.push_back(obs.price_micros);
        }
    }

    let n = prices.len();
    if n == 0 {
        return None;
    }

    // Simple insertion sort on the small bounded window.
    for i in 1..n {
        let mut j = i;
        while j > 0 {
            let a = prices.get(j - 1).unwrap();
            let b = prices.get(j).unwrap();
            if a > b {
                prices.set(j - 1, b);
                prices.set(j, a);
                j -= 1;
            } else {
                break;
            }
        }
    }

    let median = if n % 2 == 1 {
        prices.get(n / 2).unwrap()
    } else {
        let a = prices.get(n / 2 - 1).unwrap();
        let b = prices.get(n / 2).unwrap();
        (a + b) / 2
    };

    if median > 0 {
        Some(median)
    } else {
        None
    }
}

/// Check whether a price record is fresh (not stale) given the current
/// oracle config's threshold.
#[allow(dead_code)]
pub fn is_price_fresh(env: &Env, record: &CachedOraclePrice) -> bool {
    let config = match storage::get_oracle_fee_config(env) {
        Some(c) => c,
        None => return false,
    };

    let now = env.ledger().timestamp();
    let age = now.saturating_sub(record.recorded_at);
    age <= config.stale_threshold_secs && record.price_micros > 0
}

/// Return the configured max deviation in basis points, defaulting to
/// `DEFAULT_MAX_DEVIATION_BPS` when unset.
fn get_max_deviation_bps(env: &Env) -> u32 {
    storage::get_oracle_max_deviation_bps(env).unwrap_or(DEFAULT_MAX_DEVIATION_BPS)
}

/// Returns true when `new_price` deviates from `prev_price` by more than
/// `max_deviation_bps` basis points.
fn exceeds_deviation_bps(prev_price: i128, new_price: i128, max_deviation_bps: u32) -> bool {
    if prev_price <= 0 {
        return false;
    }
    let diff = if new_price >= prev_price {
        new_price - prev_price
    } else {
        prev_price - new_price
    };
    // diff / prev_price > max_deviation_bps / 10_000
    // => diff * 10_000 > max_deviation_bps * prev_price
    diff.saturating_mul(10_000) > (max_deviation_bps as i128).saturating_mul(prev_price)
}

/// Append an observation to the bounded ring buffer, evicting the oldest
/// entry when the window is full.
fn push_observation(env: &Env, record: &CachedOraclePrice) {
    let mut observations = get_observations(env);
    if observations.len() >= ORACLE_OBSERVATION_WINDOW {
        observations.pop_front();
    }
    observations.push_back(record.clone());
    storage::set_oracle_observations(env, &observations);
}

/// Read the current observation ring buffer for the asset.
fn get_observations(env: &Env) -> Vec<CachedOraclePrice> {
    storage::get_oracle_observations(env).unwrap_or_else(|| Vec::new(env))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{types::OracleFeeConfig, QuickexContract, QuickexContractClient};
    use soroban_sdk::testutils::{Address as _, Ledger};

    fn setup() -> (Env, QuickexContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| li.timestamp = 1000);

        let contract_id = env.register(QuickexContract, ());
        let client = QuickexContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        (env, client, admin)
    }

    fn set_oracle_config(
        env: &Env,
        client: &QuickexContractClient<'_>,
        admin: &Address,
        stale_threshold_secs: u64,
    ) {
        let oracle_addr = Address::generate(env);
        client.set_oracle_fee_config(
            admin,
            &OracleFeeConfig {
                oracle: oracle_addr,
                usd_fee_micros: 500_000,
                stale_threshold_secs,
            },
        );
    }

    #[test]
    fn test_fetch_price_unavailable_when_no_cache() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        let oracle_addr = Address::generate(&env);
        let result = env.as_contract(&client.address, || fetch_price(&env, &oracle_addr));
        assert_eq!(result, Err(QuickexError::OraclePriceUnavailable));
    }

    #[test]
    fn test_fetch_price_rejects_stale_data() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.as_contract(&client.address, || {
            let result = record_price(&env, 1_000_000);
            assert!(result.is_ok());
        });

        env.ledger().with_mut(|li| li.timestamp = 1400);

        let oracle_addr = Address::generate(&env);
        let result = env.as_contract(&client.address, || fetch_price(&env, &oracle_addr));
        assert_eq!(result, Err(QuickexError::OracleStalePrice));
    }

    #[test]
    fn test_fetch_price_accepts_fresh_data() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.as_contract(&client.address, || {
            let result = record_price(&env, 1_000_000);
            assert!(result.is_ok());
        });

        env.ledger().with_mut(|li| li.timestamp = 1200);

        let oracle_addr = Address::generate(&env);
        let result = env.as_contract(&client.address, || fetch_price(&env, &oracle_addr));
        assert_eq!(result, Ok((1_000_000, 1000)));
    }

    #[test]
    fn test_fetch_price_exact_boundary_is_accepted() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.as_contract(&client.address, || {
            let result = record_price(&env, 2_000_000);
            assert!(result.is_ok());
        });

        env.ledger().with_mut(|li| li.timestamp = 1300);

        let oracle_addr = Address::generate(&env);
        let result = env.as_contract(&client.address, || fetch_price(&env, &oracle_addr));
        assert_eq!(result, Ok((2_000_000, 1000)));
    }

    #[test]
    fn test_fetch_price_one_past_boundary_is_stale() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.as_contract(&client.address, || {
            let result = record_price(&env, 2_000_000);
            assert!(result.is_ok());
        });

        env.ledger().with_mut(|li| li.timestamp = 1301);

        let oracle_addr = Address::generate(&env);
        let result = env.as_contract(&client.address, || fetch_price(&env, &oracle_addr));
        assert_eq!(result, Err(QuickexError::OracleStalePrice));
    }

    #[test]
    fn test_record_price_rejects_zero() {
        let (env, client, _admin) = setup();
        let result = env.as_contract(&client.address, || record_price(&env, 0));
        assert_eq!(result, Err(QuickexError::OraclePriceInvalid));
    }

    #[test]
    fn test_record_price_rejects_negative() {
        let (env, client, _admin) = setup();
        let result = env.as_contract(&client.address, || record_price(&env, -100));
        assert_eq!(result, Err(QuickexError::OraclePriceInvalid));
    }

    #[test]
    fn test_is_price_fresh_returns_true_for_fresh_data() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.as_contract(&client.address, || {
            let record = CachedOraclePrice {
                price_micros: 1_000_000,
                recorded_at: 900,
            };
            assert!(is_price_fresh(&env, &record));
        });
    }

    #[test]
    fn test_is_price_fresh_returns_false_for_stale_data() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.ledger().with_mut(|li| li.timestamp = 1500);

        env.as_contract(&client.address, || {
            let record = CachedOraclePrice {
                price_micros: 1_000_000,
                recorded_at: 800,
            };
            assert!(!is_price_fresh(&env, &record));
        });
    }

    #[test]
    fn test_is_price_fresh_returns_false_for_zero_price() {
        let (env, client, admin) = setup();
        set_oracle_config(&env, &client, &admin, 300);

        env.as_contract(&client.address, || {
            let record = CachedOraclePrice {
                price_micros: 0,
                recorded_at: 999,
            };
            assert!(!is_price_fresh(&env, &record));
        });
    }
}

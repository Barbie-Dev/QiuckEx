const store: Record<string, string> = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  getAllKeys: jest.fn(async () => Object.keys(store)),
  multiRemove: jest.fn(async (keys: string[]) => { keys.forEach(k => delete store[k]); }),
  getItem: jest.fn(async (k: string) => store[k] ?? null),
  setItem: jest.fn(async (k: string, v: string) => { store[k] = v; }),
  removeItem: jest.fn(async (k: string) => { delete store[k]; }),
}));
jest.mock('../src/config/build', () => ({ APP_ENVIRONMENT: 'production', STELLAR_NETWORK: 'mainnet' }));

import { isDebugSurfaceAllowed, resetNetworkScopedState, crossesNetwork, networkPillLabel } from '../services/network-switch-guard';

describe('network switch guard', () => {
  it('blocks debug surfaces in production+mainnet release builds only', () => {
    expect(isDebugSurfaceAllowed('production', 'mainnet', false)).toBe(false);
    expect(isDebugSurfaceAllowed('staging', 'testnet', false)).toBe(true);
    expect(isDebugSurfaceAllowed('production', 'mainnet', true)).toBe(true);
  });
  it('purges network-scoped caches and the offline queue but keeps unrelated keys', async () => {
    store['@contract_registry'] = '{}';
    store['@qex_tx_cache_GABC'] = '{}';
    store['quickex.offline-queue.v1'] = '[{"id":"1"}]';
    store['contacts'] = '[]';
    await resetNetworkScopedState();
    expect(store['@contract_registry']).toBeUndefined();
    expect(store['@qex_tx_cache_GABC']).toBeUndefined();
    expect(store['quickex.offline-queue.v1']).toBeUndefined();
    expect(store['contacts']).toBe('[]');
  });
  it('detects network crossings and labels the pill', () => {
    expect(crossesNetwork('production', 'testnet')).toBe(true);
    expect(crossesNetwork('staging', 'testnet')).toBe(false);
    expect(networkPillLabel('production')).toBeNull();
    expect(networkPillLabel('staging')).toBe('STAGING');
    expect(networkPillLabel('testnet')).toBe('TESTNET');
  });
});

import { describe, expect, it } from 'vitest';
import {
  isMerchantPreferencesConflict,
  isMerchantPreferencesUnavailable,
  MerchantPreferencesRequestError,
  signableMerchantPreferencesMessage,
  validateMerchantPreferenceSelection,
} from './merchantPaymentPreferencesApi';

describe('validateMerchantPreferenceSelection (INV-23)', () => {
  it('accepts a settlement asset that is in the accepted list', () => {
    expect(validateMerchantPreferenceSelection({ acceptedAssets: ['XLM', 'USDC'], settlementAsset: 'USDC' })).toBeNull();
  });

  it('rejects an empty accepted list', () => {
    expect(validateMerchantPreferenceSelection({ acceptedAssets: [], settlementAsset: 'XLM' })).not.toBeNull();
  });

  it('rejects a settlement asset outside the accepted list', () => {
    expect(validateMerchantPreferenceSelection({ acceptedAssets: ['XLM'], settlementAsset: 'USDC' })).not.toBeNull();
  });

  it('rejects duplicate accepted assets', () => {
    expect(validateMerchantPreferenceSelection({ acceptedAssets: ['XLM', 'XLM'], settlementAsset: 'XLM' })).not.toBeNull();
  });

  it('rejects unsupported assets', () => {
    expect(validateMerchantPreferenceSelection({ acceptedAssets: ['DOGE'], settlementAsset: 'DOGE' })).not.toBeNull();
  });

  it('rejects more than eight accepted assets', () => {
    const nine = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'];
    expect(validateMerchantPreferenceSelection({ acceptedAssets: nine, settlementAsset: 'A1' })).not.toBeNull();
  });
});

describe('signableMerchantPreferencesMessage', () => {
  it('builds the canonical message with sorted assets hashed into the last line', async () => {
    const message = await signableMerchantPreferencesMessage({
      publicKey: 'GTEST',
      expectedVersion: 3,
      signedAt: 1700000000000,
      acceptedAssets: ['USDC', 'XLM'],
      settlementAsset: 'XLM',
    });
    const lines = message.split('\n');
    expect(lines.slice(0, 4)).toEqual([
      'QuickEx merchant payment preferences',
      'GTEST',
      '3',
      '1700000000000',
    ]);
    expect(lines[4]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces the same hash regardless of input asset order', async () => {
    const base = { publicKey: 'GTEST', expectedVersion: 0, signedAt: 1, settlementAsset: 'XLM' as const };
    const a = await signableMerchantPreferencesMessage({ ...base, acceptedAssets: ['XLM', 'USDC'] });
    const b = await signableMerchantPreferencesMessage({ ...base, acceptedAssets: ['USDC', 'XLM'] });
    expect(a).toBe(b);
  });
});

describe('error classification', () => {
  it('detects 409 conflicts by status or code', () => {
    expect(isMerchantPreferencesConflict(new MerchantPreferencesRequestError('x', 409))).toBe(true);
    expect(isMerchantPreferencesConflict(new MerchantPreferencesRequestError('x', 400, 'MERCHANT_PREFERENCES_CONFLICT'))).toBe(true);
    expect(isMerchantPreferencesConflict(new Error('x'))).toBe(false);
  });

  it('detects 503 dependency failures', () => {
    expect(isMerchantPreferencesUnavailable(new MerchantPreferencesRequestError('x', 503))).toBe(true);
    expect(isMerchantPreferencesUnavailable(new MerchantPreferencesRequestError('x', 409))).toBe(false);
  });
});

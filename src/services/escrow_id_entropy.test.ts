import { describe, expect, it } from 'vitest';
import { isValidEscrowSalt, isWithinEscrowExpiryBounds } from './escrow_id_entropy';

describe('escrow_id_entropy', () => {
  it('validates non-zero 32-byte hex salts and expiry bounds', () => {
    expect(isValidEscrowSalt('a'.repeat(64))).toBe(true);
    expect(isValidEscrowSalt('0'.repeat(64))).toBe(false);
    expect(isWithinEscrowExpiryBounds(3600)).toBe(true);
    expect(isWithinEscrowExpiryBounds(60)).toBe(false);
  });
});

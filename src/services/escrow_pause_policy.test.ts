import { describe, expect, it } from 'vitest';
import { isAllowedDuringEmergencyFreeze, validateRoleSeparation } from './escrow_pause_policy';

describe('escrow_pause_policy', () => {
  it('only permits rescue_withdraw during emergency freeze', () => {
    expect(isAllowedDuringEmergencyFreeze('rescue_withdraw')).toBe(true);
    expect(isAllowedDuringEmergencyFreeze('deposit')).toBe(false);
  });

  it('requires distinct admin, pauser, and operator addresses', () => {
    expect(validateRoleSeparation('G1', 'G2', 'G3')).toBe(true);
    expect(validateRoleSeparation('G1', 'G1', 'G3')).toBe(false);
  });
});

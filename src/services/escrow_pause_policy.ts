export type EscrowOperation = 'deposit' | 'release' | 'refund' | 'rescue_withdraw';

export function isAllowedDuringEmergencyFreeze(op: EscrowOperation): boolean {
  return op === 'rescue_withdraw';
}

export function validateRoleSeparation(admin: string, pauser: string, operator: string): boolean {
  const unique = new Set([admin.trim(), pauser.trim(), operator.trim()]);
  return unique.size === 3;
}

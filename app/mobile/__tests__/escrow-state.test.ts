import { deriveEscrowState, escrowWritesAllowed, formatCountdown } from '../services/escrow-state';

const base = { id: 'e', depositor: 'D', beneficiary: 'B', amount: '1', assetCode: 'XLM', released: false, refunded: false, expiryLedger: 1, expired: false };

describe('escrow state', () => {
  it('maps all four states', () => {
    expect(deriveEscrowState(base).badge).toBe('Pending');
    expect(deriveEscrowState({ ...base, released: true }).badge).toBe('Spent');
    expect(deriveEscrowState({ ...base, refunded: true }).badge).toBe('Refunded');
    expect(deriveEscrowState({ ...base, disputed: true }).badge).toBe('Disputed');
  });
  it('flips to refund-eligible at the expiry boundary', () => {
    const at = 1_000_000;
    const e = { ...base, expiresAt: at };
    expect(deriveEscrowState(e, at - 1).refundEligible).toBe(false);
    expect(deriveEscrowState(e, at - 1).msRemaining).toBe(1);
    expect(deriveEscrowState(e, at).refundEligible).toBe(true);
  });
  it('does not offer refund for spent or disputed escrows', () => {
    expect(deriveEscrowState({ ...base, expired: true, released: true }).refundEligible).toBe(false);
    expect(deriveEscrowState({ ...base, expired: true, disputed: true }).refundEligible).toBe(false);
  });
  it('gates mainnet writes unless flag enabled', () => {
    expect(escrowWritesAllowed('mainnet')).toBe(false);
    expect(escrowWritesAllowed('mainnet', { 'mainnet.contract_writes': true })).toBe(true);
    expect(escrowWritesAllowed('testnet')).toBe(true);
  });
  it('formats countdown', () => {
    expect(formatCountdown(90_000)).toBe('1m 30s');
  });
});

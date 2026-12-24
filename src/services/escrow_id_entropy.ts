export const MIN_ESCROW_EXPIRY_SECS = 300;
export const MAX_ESCROW_EXPIRY_SECS = 30 * 24 * 60 * 60;

export function isValidEscrowSalt(saltHex: string): boolean {
  return /^[a-f0-9]{64}$/i.test(saltHex.trim()) && !/^0+$/.test(saltHex.trim());
}

export function isWithinEscrowExpiryBounds(durationSecs: number): boolean {
  return Number.isInteger(durationSecs) && durationSecs >= MIN_ESCROW_EXPIRY_SECS && durationSecs <= MAX_ESCROW_EXPIRY_SECS;
}

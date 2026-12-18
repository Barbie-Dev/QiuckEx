import type { EscrowSummary } from './escrow';

export type EscrowStateBadge = 'Pending' | 'Spent' | 'Refunded' | 'Disputed';

export type EscrowView = EscrowSummary & { disputed?: boolean; expiresAt?: string | number };

export interface EscrowTimelineEvent {
  key: string;
  label: string;
  done: boolean;
}

export interface EscrowStateView {
  badge: EscrowStateBadge;
  expired: boolean;
  refundEligible: boolean;
  /** ms until expiry when an expiry timestamp is known, else null. */
  msRemaining: number | null;
  timeline: EscrowTimelineEvent[];
}

/** Derive the QuickexContract state from a backend escrow summary (no fabricated data). */
export function deriveEscrowState(e: EscrowView, now: number = Date.now()): EscrowStateView {
  const badge: EscrowStateBadge = e.refunded
    ? 'Refunded'
    : e.released
      ? 'Spent'
      : e.disputed
        ? 'Disputed'
        : 'Pending';
  const expiresMs = e.expiresAt != null ? new Date(e.expiresAt).getTime() : NaN;
  const msRemaining = Number.isFinite(expiresMs) ? Math.max(0, expiresMs - now) : null;
  const timeBased = msRemaining !== null ? expiresMs <= now : false;
  const expired = e.expired || timeBased;
  const open = badge === 'Pending' || badge === 'Disputed';
  return {
    badge,
    expired,
    // Eligibility only; the user must sign a refund themselves (non-custodial).
    refundEligible: expired && badge === 'Pending',
    msRemaining: open && !expired ? msRemaining : null,
    timeline: [
      { key: 'created', label: 'Escrow created', done: true },
      { key: 'pending', label: 'Funds locked', done: true },
      { key: 'disputed', label: 'Dispute raised', done: !!e.disputed },
      { key: 'expired', label: 'Expiry reached', done: expired },
      { key: 'final', label: badge === 'Refunded' ? 'Refunded' : 'Spent', done: badge === 'Spent' || badge === 'Refunded' },
    ],
  };
}

export function formatCountdown(ms: number): string {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

/** Mainnet escrow writes stay disabled until backend flags enable them. */
export function escrowWritesAllowed(network: string, flags: Record<string, boolean> = {}): boolean {
  return network !== 'mainnet' || flags['mainnet.contract_writes'] === true;
}

/**
 * Account epoch: a monotonic generation counter for the active Stellar account.
 *
 * Every change of active public key (account switch or disconnect) bumps the
 * epoch, aborts requests that were started under the previous account, and
 * gives subscribers a chance to clear account-scoped state. Responses are
 * checked against the epoch they were requested under, so an out-of-order
 * response from account A can never be rendered while account B is active.
 *
 * This module has no imports so it can be used from both contexts and API
 * hooks without creating dependency cycles.
 */

export interface AccountState {
  /** Increases by one on every account change. Never decreases. */
  epoch: number;
  /** Active Stellar public key, or null when no wallet is connected. */
  publicKey: string | null;
}

export interface AccountRequest {
  /** Aborted automatically when the active account changes. */
  signal: AbortSignal;
  /** True only while the epoch this request was started under is still active. */
  isCurrent: () => boolean;
  /** Call once the request settles so its controller is released. */
  finish: () => void;
}

let state: AccountState = { epoch: 0, publicKey: null };
const listeners = new Set<() => void>();
const inFlight = new Set<AbortController>();

export const getAccountState = (): AccountState => state;

export const getAccountEpoch = (): number => state.epoch;

export const subscribeAccountEpoch = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Set the active account. Returns true when the account actually changed.
 * Passing the same key again is a no-op so repeated sync calls are cheap.
 */
export const setAccountPublicKey = (publicKey: string | null): boolean => {
  if (state.publicKey === publicKey) {
    return false;
  }

  state = { epoch: state.epoch + 1, publicKey };

  // Abort everything started under the previous account. Aborted requests
  // reject, and their callers must not write results into state.
  for (const controller of inFlight) {
    controller.abort();
  }
  inFlight.clear();

  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error("Account epoch listener failed:", error);
    }
  }
  return true;
};

/**
 * Begin a request scoped to the currently active account. The caller passes
 * `signal` to fetch and checks `isCurrent()` before applying the response.
 */
export const beginAccountRequest = (): AccountRequest => {
  const epoch = state.epoch;
  const controller = new AbortController();
  inFlight.add(controller);

  return {
    signal: controller.signal,
    isCurrent: () => state.epoch === epoch && !controller.signal.aborted,
    finish: () => {
      inFlight.delete(controller);
    },
  };
};

/** Number of requests currently tracked. Exposed for tests and diagnostics. */
export const getInFlightAccountRequestCount = (): number => inFlight.size;

/**
 * Stable, non-reversible namespace for an account. Used to keep drafts and
 * watchlists from different local accounts apart. Only a truncated hash is
 * stored in keys, never the full public key.
 */
export const accountNamespace = (publicKey: string | null): string => {
  if (!publicKey) {
    return "anon";
  }
  return `acct-${truncatedHash(publicKey)}`;
};

/** Build a localStorage key scoped to an account. */
export const accountScopedStorageKey = (
  baseKey: string,
  publicKey: string | null = state.publicKey,
): string => `${baseKey}:${accountNamespace(publicKey)}`;

/**
 * 64-bit FNV-1a style hash rendered as 16 hex characters. Synchronous so it
 * can run during render and storage key construction. Collisions only mix
 * local UI state between two accounts on the same device, so it is not a
 * security boundary.
 */
const truncatedHash = (input: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
};

/** Test-only reset so suites do not leak epoch state between cases. */
export const __resetAccountEpochForTests = (): void => {
  for (const controller of inFlight) {
    controller.abort();
  }
  inFlight.clear();
  listeners.clear();
  state = { epoch: 0, publicKey: null };
};

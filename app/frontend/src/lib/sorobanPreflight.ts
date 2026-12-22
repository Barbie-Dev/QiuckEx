/**
 * Helpers for the Soroban preflight diagnostics shown in the Link Generator.
 *
 * Kept free of React and fetch so the gating and error classification can be
 * unit tested in isolation.
 */

export const TESTNET_CONTRACT_WRITES_FLAG = "testnet.contract_writes";

export type PreflightNetwork = "testnet" | "mainnet" | string;

/**
 * The preflight card is only offered on testnet, and only when the backend
 * reports the `testnet.contract_writes` flag as enabled. Mainnet never shows it.
 */
export const isSorobanPreflightEnabled = (params: {
  featureFlags: Record<string, boolean> | undefined;
  network: PreflightNetwork | undefined;
}): boolean => {
  const network = params.network?.trim().toLowerCase();
  if (network !== "testnet") {
    return false;
  }
  return params.featureFlags?.[TESTNET_CONTRACT_WRITES_FLAG] === true;
};

export type PreflightFailureKind =
  | "contract-not-configured"
  | "restore-required"
  | "network-mismatch"
  | "unavailable"
  | "error";

export interface PreflightFailure {
  kind: PreflightFailureKind;
  /** Server-provided message when it is safe to show, otherwise null. */
  message: string | null;
}

const RESTORE_CODES = new Set([
  "RESTORE_REQUIRED",
  "CONTRACT_RESTORE_REQUIRED",
]);

/**
 * Maps an HTTP status and a parsed error body from `POST /stellar/soroban-preflight`
 * onto a UI state. Unknown shapes fall back to a generic error so classic link
 * creation is never blocked by diagnostics.
 */
export const classifyPreflightFailure = (
  status: number,
  body: unknown,
): PreflightFailure => {
  const record =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  const code = typeof record.code === "string" ? record.code : null;
  const rawMessage =
    typeof record.message === "string" ? record.message : null;
  const message = rawMessage && rawMessage.length <= 300 ? rawMessage : null;

  if (status === 503 || code === "CONTRACT_NOT_CONFIGURED") {
    return { kind: "contract-not-configured", message };
  }
  if ((code && RESTORE_CODES.has(code)) || /restore/i.test(rawMessage ?? "")) {
    return { kind: "restore-required", message };
  }
  if (code === "NETWORK_MISMATCH" || /network mismatch/i.test(rawMessage ?? "")) {
    return { kind: "network-mismatch", message };
  }
  if (status === 502 || status === 504) {
    return { kind: "unavailable", message };
  }
  return { kind: "error", message };
};

/** Formats a stroop-denominated fee string (e.g. "12345") as XLM with 7 decimals. */
export const formatStroopsAsXlm = (stroops: string | number): string | null => {
  const value = typeof stroops === "number" ? stroops : Number(stroops);
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  return (value / 10_000_000).toFixed(7);
};

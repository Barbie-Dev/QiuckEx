import { getQuickexApiBase } from "@/lib/api";
import type { WalletId } from "./detectWallets";

export class WalletUserDeniedError extends Error {
  constructor(message = "User denied the wallet request.") {
    super(message);
    this.name = "WalletUserDeniedError";
  }
}

/**
 * Error raised for non-2xx backend responses. `code` carries the backend error
 * code (e.g. `TRANSACTION_EXPIRED`, `HORIZON_UNAVAILABLE`) when provided so the
 * UI can render a recoverable state for it.
 */
export class QuickexApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "QuickexApiError";
    this.status = status;
    this.code = code;
  }
}

export interface ComposeResult {
  unsignedXdr: string;
  feeEstimate: {
    baseFee?: string | null;
    inclusionFee?: string | null;
    totalFee?: string | null;
    totalFeeXLM?: string | null;
  } | null;
  minResourceFee: string | null;
  idempotencyKey: string;
}

export interface PaymentContractConfig {
  contractId: string;
  method: string;
}

interface WalletSignOptions {
  networkPassphrase?: string;
}

interface WalletAdapter {
  connect(): Promise<string>;
  signTransaction(xdr: string, options?: WalletSignOptions): Promise<string>;
  signMessage?(message: string): Promise<string>;
}

/** Injected Freighter API surface used by this adapter. */
interface FreighterApi {
  requestAccess(): Promise<{ address?: string } | undefined>;
  getPublicKey(): Promise<string | undefined>;
  signTransaction(xdr: string): Promise<string | { signedTxXdr?: string } | undefined>;
  signMessage(message: string): Promise<string | { signedMessage?: string; signature?: string } | undefined>;
}

/** Injected Lobstr API surface used by this adapter. */
interface LobstrApi {
  connect(): Promise<string>;
  signTransaction(xdr: string): Promise<string>;
  signMessage(message: string): Promise<string>;
}

/** Injected xBull SDK surface used by this adapter. */
interface XBullApi {
  connect(): Promise<string | string[] | { publicKey?: string } | undefined>;
  sign(options: { xdr: string }): Promise<string>;
  signMessage(message: string): Promise<string>;
}

function getGlobal<T>(key: string): T | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as Record<string, T | undefined>)[key];
}

function isUserDenied(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error ?? "").toLowerCase();
  return (
    message.includes("denied") ||
    message.includes("declined") ||
    message.includes("rejected") ||
    message.includes("user cancel")
  );
}

function getAdapter(walletId: WalletId): WalletAdapter {
  switch (walletId) {
    case "freighter": {
      const api = getGlobal<FreighterApi>("freighterApi") ?? getGlobal<FreighterApi>("freighter");
      if (!api) throw new Error("Freighter is not installed.");
      return {
        connect: async () => {
          const result = await api.requestAccess();
          return result?.address ?? (await api.getPublicKey()) ?? "";
        },
        signTransaction: async (xdr: string, options?: WalletSignOptions) => {
          const result = await api.signTransaction(xdr, options);
          return typeof result === "string" ? result : result?.signedTxXdr;
        signTransaction: async (xdr: string) => {
          const result = await api.signTransaction(xdr);
          const signed = typeof result === "string" ? result : result?.signedTxXdr;
          if (!signed) throw new Error("Freighter did not return a signed transaction.");
          return signed;
        },
        signMessage: async (message: string) => {
          const result = await api.signMessage(message);
          const signed = typeof result === "string" ? result : result?.signedMessage ?? result?.signature;
          if (!signed) throw new Error("Freighter did not return a signed message.");
          return signed;
        },
      };
    }
    case "lobstr": {
      const api = getGlobal<LobstrApi>("lobstrApi") ?? getGlobal<LobstrApi>("lobstr");
      if (!api) throw new Error("Lobstr is not installed.");
      return {
        connect: async () => api.connect(),
        signTransaction: async (xdr: string, options?: WalletSignOptions) =>
          api.signTransaction(xdr, options),
        signMessage: async (message: string) => api.signMessage(message),
      };
    }
    case "xbull": {
      const api = getGlobal<XBullApi>("xBullSDK") ?? getGlobal<XBullApi>("xBull");
      if (!api) throw new Error("xBull is not installed.");
      return {
        connect: async () => {
          const result = await api.connect();
          if (Array.isArray(result)) return result[0] ?? "";
          if (typeof result === "string") return result;
          return result?.publicKey ?? "";
        },
        signTransaction: async (xdr: string, options?: WalletSignOptions) =>
          api.sign({ xdr, network: options?.networkPassphrase }),
        signMessage: async (message: string) => api.signMessage(message),
      };
    }
    default:
      throw new Error(`Unsupported wallet: ${walletId}`);
  }
}

/** Network passphrase matching the configured Stellar network. */
export function getNetworkPassphrase(): string {
  return process.env.NEXT_PUBLIC_STELLAR_NETWORK === "mainnet"
    ? "Public Global Stellar Network ; September 2015"
    : "Test SDF Network ; September 2015";
}

/**
 * Contract and method invoked for web payments. Configured per deployment via
 * `NEXT_PUBLIC_QUICKEX_CONTRACT_ID` and `NEXT_PUBLIC_QUICKEX_PAYMENT_METHOD`.
 * Returns null when either value is missing.
 */
export function getPaymentContractConfig(): PaymentContractConfig | null {
  const contractId = process.env.NEXT_PUBLIC_QUICKEX_CONTRACT_ID?.trim();
  const method = process.env.NEXT_PUBLIC_QUICKEX_PAYMENT_METHOD?.trim();
  if (!contractId || !method) return null;
  return { contractId, method };
}

/** Random per-attempt key used for `Idempotency-Key` on compose and submit. */
export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function readApiError(res: Response, fallback: string): Promise<QuickexApiError> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const code =
    (typeof body?.code === "string" && body.code) ||
    (typeof body?.error?.code === "string" && body.error.code) ||
    null;
  const message =
    (typeof body?.userMessage === "string" && body.userMessage) ||
    (typeof body?.message === "string" && body.message) ||
    `${fallback} (${res.status})`;
  return new QuickexApiError(message, res.status, code);
}

export async function connectWallet(walletId: WalletId): Promise<string> {
  try {
    const adapter = getAdapter(walletId);
    return await adapter.connect();
  } catch (error) {
    if (isUserDenied(error)) throw new WalletUserDeniedError();
    throw error;
  }
}

/**
 * POST /transactions/compose. Returns the real unsigned XDR together with the
 * live simulation fee estimate. The same idempotency key is sent as a header.
 */
export async function composeTransaction(
  params: {
    publicKey: string;
    contractId: string;
    method: string;
    params: Array<{ type: string; value: unknown }>;
    memo?: { type: "text"; value: string } | null;
  },
  idempotencyKey: string,
): Promise<ComposeResult> {
  const res = await fetch(`${getQuickexApiBase()}/transactions/compose`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      contractId: params.contractId,
      method: params.method,
      params: params.params,
      sourceAccount: params.publicKey,
      networkPassphrase: getNetworkPassphrase(),
      idempotencyKey,
      ...(params.memo ? { memo: params.memo } : {}),
    }),
  });
  if (!res.ok) {
    throw await readApiError(res, "Failed to compose transaction");
  }
  const data = await res.json();
  const unsignedXdr: string | undefined = data.unsignedXdr ?? data.xdr;
  if (!unsignedXdr) {
    throw new QuickexApiError("Compose response did not include an unsigned transaction.", res.status);
  }
  return {
    unsignedXdr,
    feeEstimate: data.feeEstimate ?? null,
    minResourceFee: data.minResourceFee ?? null,
    idempotencyKey,
  };
}

/** Compose-only helper kept for callers that just need the unsigned XDR. */
export async function fetchUnsignedXdr(params: {
  publicKey: string;
  [key: string]: unknown;
}): Promise<string> {
  const result = await composeTransaction(
    params as Parameters<typeof composeTransaction>[0],
    newIdempotencyKey(),
  );
  return result.unsignedXdr;
}

export async function signXdr(
  walletId: WalletId,
  xdr: string,
  networkPassphrase: string = getNetworkPassphrase(),
): Promise<string> {
  try {
    const adapter = getAdapter(walletId);
    return await adapter.signTransaction(xdr, { networkPassphrase });
  } catch (error) {
    if (isUserDenied(error)) throw new WalletUserDeniedError();
    throw error;
  }
}

export async function signMessage(walletId: WalletId, message: string): Promise<string> {
  const adapter = getAdapter(walletId);
  if (!adapter.signMessage) throw new Error('This wallet does not support message signing.');
  return adapter.signMessage(message);
}

/**
 * POST /transactions/submit. The backend requires `idempotencyKey` in the body,
 * so replaying the same signed XDR with the same key is safe.
 */
export async function submitSignedXdr(
  signedXdr: string,
  idempotencyKey: string,
): Promise<{ success?: boolean; hash?: string; [key: string]: unknown }> {
  const res = await fetch(`${getQuickexApiBase()}/transactions/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      signedXdr,
      idempotencyKey,
      networkPassphrase: getNetworkPassphrase(),
    }),
  });
  if (!res.ok) {
    throw await readApiError(res, "Failed to submit transaction");
  }
  return res.json();
}

/**
 * Full connect -> compose -> sign -> submit pipeline for a real wallet.
 */
export async function signAndSubmitTransaction(
  walletId: WalletId,
  composeParams: {
    publicKey?: string;
    contractId: string;
    method: string;
    params: Array<{ type: string; value: unknown }>;
    memo?: { type: "text"; value: string } | null;
  },
): Promise<unknown> {
  const publicKey = composeParams.publicKey ?? (await connectWallet(walletId));
  const idempotencyKey = newIdempotencyKey();
  const { unsignedXdr } = await composeTransaction({ ...composeParams, publicKey }, idempotencyKey);
  const signedXdr = await signXdr(walletId, unsignedXdr);
  return submitSignedXdr(signedXdr, idempotencyKey);
}

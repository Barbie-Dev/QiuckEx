import { getQuickexApiBase } from "@/lib/api";
import type { WalletId } from "./detectWallets";

export class WalletUserDeniedError extends Error {
  constructor(message = "User denied the wallet request.") {
    super(message);
    this.name = "WalletUserDeniedError";
  }
}

interface WalletAdapter {
  connect(): Promise<string>;
  signTransaction(xdr: string): Promise<string>;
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
        signTransaction: async (xdr: string) => api.signTransaction(xdr),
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
        signTransaction: async (xdr: string) => api.sign({ xdr }),
        signMessage: async (message: string) => api.signMessage(message),
      };
    }
    default:
      throw new Error(`Unsupported wallet: ${walletId}`);
  }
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

export async function fetchUnsignedXdr(params: {
  publicKey: string;
  [key: string]: unknown;
}): Promise<string> {
  const res = await fetch(`${getQuickexApiBase()}/transactions/compose`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    throw new Error(`Failed to compose transaction (${res.status})`);
  }
  const data = await res.json();
  return data.xdr ?? data.unsignedXdr;
}

export async function signXdr(walletId: WalletId, xdr: string): Promise<string> {
  try {
    const adapter = getAdapter(walletId);
    return await adapter.signTransaction(xdr);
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

export async function submitSignedXdr(signedXdr: string): Promise<unknown> {
  const res = await fetch(`${getQuickexApiBase()}/transactions/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signedXdr }),
  });
  if (!res.ok) {
    throw new Error(`Failed to submit transaction (${res.status})`);
  }
  return res.json();
}

/**
 * Full connect -> compose -> sign -> submit pipeline for a real wallet.
 */
export async function signAndSubmitTransaction(
  walletId: WalletId,
  composeParams: { publicKey?: string; [key: string]: unknown } = {}
): Promise<unknown> {
  const publicKey = composeParams.publicKey ?? (await connectWallet(walletId));
  const xdr = await fetchUnsignedXdr({ ...composeParams, publicKey });
  const signedXdr = await signXdr(walletId, xdr);
  return submitSignedXdr(signedXdr);
}

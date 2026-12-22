/**
 * Helpers for the public, verifiable receipt page at `/receipts/[id]`.
 *
 * Data comes from `GET /v1/receipts/tx/:txHash` on the backend. The receipt
 * shape mirrors `NormalizedReceipt` in `app/backend/src/receipts/schemas`.
 * Only the fields the page displays are typed here.
 */

export type ReceiptStatus = "success" | "pending" | "failed";
export type ReceiptNetwork = "testnet" | "mainnet";

export interface ReceiptAsset {
  type: "native" | "credit_alphanum4" | "credit_alphanum12";
  code: string;
  issuer: string | null;
}

export interface ReceiptParty {
  address: string;
  username: string | null;
}

export interface ReceiptFee {
  baseFeeSatoshis: string;
  totalFeeSatoshis: string;
  feeXlm: string;
}

export interface ReceiptRecord {
  receiptId: string;
  receiptHash: string;
  txHash: string;
  operationIndex: number;
  type: "payment" | "refund" | "contract_action";
  status: ReceiptStatus;
  createdAt: string;
  updatedAt: string;
  ledger: number | null;
  sender: ReceiptParty;
  receiver: ReceiptParty | null;
  asset: ReceiptAsset;
  amount: string;
  displayAmount: string;
  memo: string | null;
  memoType: "text" | "id" | "hash" | "return" | "none";
  fee: ReceiptFee;
  network: ReceiptNetwork;
  explorerUrl: string;
}

export type ReceiptFetchResult =
  | { ok: true; receipt: ReceiptRecord }
  | { ok: false; reason: "not_found" | "gone" | "private" | "unavailable" };

const TX_HASH_PATTERN = /^[a-fA-F0-9]{64}$/;

/** The page id is a 64-character hex transaction hash. */
export const isValidTxHash = (value: string): boolean => TX_HASH_PATTERN.test(value);

/**
 * Stellar Expert transaction page for the receipt's network. Only testnet and
 * mainnet are valid; anything else returns null so no link is rendered.
 */
export const explorerTxUrl = (txHash: string, network: string): string | null => {
  if (!isValidTxHash(txHash)) return null;
  if (network === "mainnet") return `https://stellar.expert/explorer/public/tx/${txHash}`;
  if (network === "testnet") return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
  return null;
};

/**
 * Fetch a receipt by transaction hash. Backend error bodies are never returned
 * to the caller. Each failure maps to a fixed reason, so the page cannot leak
 * internal error details.
 */
export const fetchReceiptByTxHash = async (
  apiBase: string,
  txHash: string,
  fetchImpl: typeof fetch = fetch,
  init?: RequestInit,
): Promise<ReceiptFetchResult> => {
  if (!isValidTxHash(txHash)) {
    return { ok: false, reason: "not_found" };
  }

  let res: Response;
  try {
    res = await fetchImpl(`${apiBase}/v1/receipts/tx/${txHash}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      ...init,
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  if (res.status === 404) return { ok: false, reason: "not_found" };
  if (res.status === 410) return { ok: false, reason: "gone" };
  if (res.status === 403) return { ok: false, reason: "private" };
  if (!res.ok) return { ok: false, reason: "unavailable" };

  try {
    const body = (await res.json()) as { receipt?: ReceiptRecord };
    if (!body?.receipt) return { ok: false, reason: "unavailable" };
    return { ok: true, receipt: body.receipt };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
};

/** User-facing copy for each fetch failure. Contains no backend details. */
export const RECEIPT_ERROR_COPY: Record<
  Exclude<ReceiptFetchResult, { ok: true }>["reason"],
  { title: string; body: string }
> = {
  not_found: {
    title: "Receipt not found",
    body: "No receipt matches this link. Check that the link is complete.",
  },
  gone: {
    title: "Receipt no longer available",
    body: "This receipt has expired or been removed.",
  },
  private: {
    title: "This receipt is private",
    body: "The owner has not made this receipt public.",
  },
  unavailable: {
    title: "Receipt temporarily unavailable",
    body: "We could not load this receipt. Try again shortly.",
  },
};

export interface StatusBadge {
  label: string;
  tone: "success" | "pending" | "failed";
}

/** Verified / pending / failed badge. Refunds are shown as payments with a refund type. */
export const receiptStatusBadge = (status: ReceiptStatus): StatusBadge => {
  switch (status) {
    case "success":
      return { label: "Verified", tone: "success" };
    case "pending":
      return { label: "Pending", tone: "pending" };
    case "failed":
      return { label: "Failed", tone: "failed" };
    default:
      return { label: "Unknown", tone: "pending" };
  }
};

export interface IssuerBadge {
  label: string;
  /** Full issuer address, shown copyable. Null for native XLM. */
  issuer: string | null;
}

/**
 * Asset badge. Native XLM has no issuer. Issued assets always show the full
 * issuer address so two issuers with the same code are never confused.
 */
export const receiptAssetBadge = (asset: ReceiptAsset): IssuerBadge => {
  if (asset.type === "native" || !asset.issuer) {
    return { label: `${asset.code} (native)`, issuer: null };
  }
  return { label: asset.code, issuer: asset.issuer };
};

/**
 * Fee breakdown. The receipt schema has base and total fees only. The
 * difference is shown as the additional (resource) fee.
 */
export const receiptFeeBreakdown = (fee: ReceiptFee) => {
  const base = BigInt(fee.baseFeeSatoshis || "0");
  const total = BigInt(fee.totalFeeSatoshis || "0");
  const extra = total > base ? total - base : BigInt(0);
  return {
    networkFeeStroops: base.toString(),
    additionalFeeStroops: extra.toString(),
    totalFeeXlm: fee.feeXlm,
  };
};

/** Deterministic JSON: object keys sorted at every level, so the digest is reproducible. */
export const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
    );
  return `{${entries.join(",")}}`;
};

/** SHA-256 hex digest using Web Crypto. Available in all supported browsers. */
export const sha256Hex = async (input: string): Promise<string> => {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

export interface ReceiptExport {
  format: "quickex-receipt";
  version: 1;
  receipt: ReceiptRecord;
  verification: {
    algorithm: "SHA-256";
    /** SHA-256 of the stable-stringified `receipt` object. */
    digest: string;
    /** How to check the digest: hash `stableStringify(receipt)` with SHA-256. */
    method: string;
  };
}

/** Build the JSON export with a SHA-256 digest over the canonical receipt. */
export const buildReceiptExport = async (receipt: ReceiptRecord): Promise<ReceiptExport> => {
  const digest = await sha256Hex(stableStringify(receipt));
  return {
    format: "quickex-receipt",
    version: 1,
    receipt,
    verification: {
      algorithm: "SHA-256",
      digest,
      method: "SHA-256 of the canonical JSON of `receipt` (object keys sorted, no whitespace).",
    },
  };
};

/** Filename for the JSON download, built from the hash only. */
export const receiptExportFilename = (txHash: string): string =>
  `quickex-receipt-${txHash.slice(0, 12)}.json`;

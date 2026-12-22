import { describe, expect, it, vi } from "vitest";
import {
  buildReceiptExport,
  explorerTxUrl,
  fetchReceiptByTxHash,
  isValidTxHash,
  receiptAssetBadge,
  receiptFeeBreakdown,
  receiptStatusBadge,
  stableStringify,
  type ReceiptRecord,
} from "./receipts";

const TX = "a".repeat(64);
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

const receipt: ReceiptRecord = {
  receiptId: "rcpt_x_0",
  receiptHash: `rch_${"b".repeat(64)}`,
  txHash: TX,
  operationIndex: 0,
  type: "payment",
  status: "success",
  createdAt: "2026-01-02T03:04:05Z",
  updatedAt: "2026-01-02T03:04:05Z",
  ledger: 1234,
  sender: { address: "GSENDER", username: "alice" },
  receiver: { address: "GRECV", username: null },
  asset: { type: "credit_alphanum4", code: "USDC", issuer: ISSUER },
  amount: "12.50",
  displayAmount: "12.50 USDC",
  memo: "invoice 42",
  memoType: "text",
  fee: { baseFeeSatoshis: "100", totalFeeSatoshis: "250", feeXlm: "0.0000250" },
  network: "testnet",
  explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + TX,
};

describe("isValidTxHash", () => {
  it("accepts 64 hex characters", () => {
    expect(isValidTxHash(TX)).toBe(true);
  });

  it("rejects anything else, including path tricks", () => {
    expect(isValidTxHash("abc")).toBe(false);
    expect(isValidTxHash(`${TX}/../admin`)).toBe(false);
    expect(isValidTxHash("g".repeat(64))).toBe(false);
  });
});

describe("explorerTxUrl", () => {
  it("links to the Stellar Expert page for the receipt network", () => {
    expect(explorerTxUrl(TX, "testnet")).toBe(
      `https://stellar.expert/explorer/testnet/tx/${TX}`,
    );
    expect(explorerTxUrl(TX, "mainnet")).toBe(
      `https://stellar.expert/explorer/public/tx/${TX}`,
    );
  });

  it("returns null for an unknown network or invalid hash", () => {
    expect(explorerTxUrl(TX, "futurenet")).toBeNull();
    expect(explorerTxUrl("nope", "testnet")).toBeNull();
  });
});

describe("fetchReceiptByTxHash", () => {
  const respond = (status: number, body: unknown = {}) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("returns the receipt on success", async () => {
    const result = await fetchReceiptByTxHash(
      "https://api.test",
      TX,
      respond(200, { receipt }),
    );
    expect(result).toEqual({ ok: true, receipt });
  });

  it.each([
    [404, "not_found"],
    [410, "gone"],
    [403, "private"],
    [500, "unavailable"],
    [503, "unavailable"],
  ] as const)("maps HTTP %i to %s without exposing the body", async (status, reason) => {
    const result = await fetchReceiptByTxHash(
      "https://api.test",
      TX,
      respond(status, { stack: "internal secret detail" }),
    );
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain("internal secret");
  });

  it("treats a network failure as unavailable", async () => {
    const failing = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await fetchReceiptByTxHash("https://api.test", TX, failing)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("does not call the API for an invalid id", async () => {
    const spy = vi.fn() as unknown as typeof fetch;
    expect(await fetchReceiptByTxHash("https://api.test", "../x", spy)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("badges", () => {
  it("maps statuses to verified, pending and failed", () => {
    expect(receiptStatusBadge("success").label).toBe("Verified");
    expect(receiptStatusBadge("pending").label).toBe("Pending");
    expect(receiptStatusBadge("failed").label).toBe("Failed");
  });

  it("shows the full issuer address for issued assets", () => {
    expect(receiptAssetBadge(receipt.asset)).toEqual({ label: "USDC", issuer: ISSUER });
  });

  it("shows no issuer for native XLM", () => {
    expect(
      receiptAssetBadge({ type: "native", code: "XLM", issuer: null }),
    ).toEqual({ label: "XLM (native)", issuer: null });
  });
});

describe("receiptFeeBreakdown", () => {
  it("splits base (network) fee from the additional resource fee", () => {
    expect(receiptFeeBreakdown(receipt.fee)).toEqual({
      networkFeeStroops: "100",
      additionalFeeStroops: "150",
      totalFeeXlm: "0.0000250",
    });
  });

  it("never reports a negative additional fee", () => {
    expect(
      receiptFeeBreakdown({ baseFeeSatoshis: "300", totalFeeSatoshis: "100", feeXlm: "0" })
        .additionalFeeStroops,
    ).toBe("0");
  });
});

describe("export", () => {
  it("stableStringify sorts keys so the digest is reproducible", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3] } })).toBe('{"a":{"c":[3],"d":2},"b":1}');
  });

  it("builds a JSON export with a SHA-256 digest that matches the receipt", async () => {
    const exported = await buildReceiptExport(receipt);
    expect(exported.format).toBe("quickex-receipt");
    expect(exported.receipt).toEqual(receipt);
    expect(exported.verification.algorithm).toBe("SHA-256");
    expect(exported.verification.digest).toMatch(/^[0-9a-f]{64}$/);

    // Same receipt, different key order, same digest.
    const reversedKeys = Object.fromEntries(Object.entries(receipt).reverse()) as ReceiptRecord;
    expect(Object.keys(reversedKeys)).not.toEqual(Object.keys(receipt));
    const again = await buildReceiptExport(reversedKeys);
    expect(again.verification.digest).toBe(exported.verification.digest);
  });

  it("changes the digest when any receipt field changes", async () => {
    const a = await buildReceiptExport(receipt);
    const b = await buildReceiptExport({ ...receipt, status: "failed" });
    expect(a.verification.digest).not.toBe(b.verification.digest);
  });
});

import { describe, expect, it } from "vitest";
import {
  classifyPreflightFailure,
  formatStroopsAsXlm,
  isSorobanPreflightEnabled,
} from "./sorobanPreflight";

describe("isSorobanPreflightEnabled", () => {
  it("is off when the testnet.contract_writes flag is disabled", () => {
    expect(
      isSorobanPreflightEnabled({
        featureFlags: { "testnet.contract_writes": false },
        network: "testnet",
      }),
    ).toBe(false);
  });

  it("is off when the flag is missing entirely", () => {
    expect(
      isSorobanPreflightEnabled({ featureFlags: {}, network: "testnet" }),
    ).toBe(false);
  });

  it("is on for testnet when the flag is enabled", () => {
    expect(
      isSorobanPreflightEnabled({
        featureFlags: { "testnet.contract_writes": true },
        network: "testnet",
      }),
    ).toBe(true);
  });

  it("stays off on mainnet even when the testnet flag is enabled", () => {
    expect(
      isSorobanPreflightEnabled({
        featureFlags: { "testnet.contract_writes": true },
        network: "mainnet",
      }),
    ).toBe(false);
  });

  it("ignores the mainnet flag as a substitute for the testnet flag", () => {
    expect(
      isSorobanPreflightEnabled({
        featureFlags: { "mainnet.contract_writes": true },
        network: "testnet",
      }),
    ).toBe(false);
  });
});

describe("classifyPreflightFailure", () => {
  it("maps a 503 CONTRACT_NOT_CONFIGURED to the contract-not-configured state", () => {
    const result = classifyPreflightFailure(503, {
      code: "CONTRACT_NOT_CONFIGURED",
      message: "Set QUICKEX_CONTRACT_ID to enable Soroban preflight simulation.",
    });
    expect(result.kind).toBe("contract-not-configured");
    expect(result.message).toContain("QUICKEX_CONTRACT_ID");
  });

  it("treats any 503 as contract-not-configured", () => {
    expect(classifyPreflightFailure(503, null).kind).toBe(
      "contract-not-configured",
    );
  });

  it("maps RESTORE_REQUIRED to the restore-required state", () => {
    expect(
      classifyPreflightFailure(400, { code: "CONTRACT_RESTORE_REQUIRED" }).kind,
    ).toBe("restore-required");
    expect(
      classifyPreflightFailure(400, { code: "RESTORE_REQUIRED" }).kind,
    ).toBe("restore-required");
  });

  it("detects restore requirements from the message when no code is given", () => {
    expect(
      classifyPreflightFailure(400, { message: "Ledger entry needs restore" })
        .kind,
    ).toBe("restore-required");
  });

  it("maps a network mismatch", () => {
    expect(
      classifyPreflightFailure(400, { code: "NETWORK_MISMATCH" }).kind,
    ).toBe("network-mismatch");
  });

  it("maps gateway failures to the unavailable state", () => {
    expect(classifyPreflightFailure(502, {}).kind).toBe("unavailable");
    expect(classifyPreflightFailure(504, {}).kind).toBe("unavailable");
  });

  it("falls back to a generic error for unknown shapes", () => {
    expect(classifyPreflightFailure(500, "<html>oops</html>")).toEqual({
      kind: "error",
      message: null,
    });
  });

  it("does not surface overly long server messages", () => {
    const longMessage = "x".repeat(400);
    expect(classifyPreflightFailure(500, { message: longMessage }).message).toBeNull();
  });
});

describe("formatStroopsAsXlm", () => {
  it("converts stroops to XLM with seven decimals", () => {
    expect(formatStroopsAsXlm("12345")).toBe("0.0012345");
    expect(formatStroopsAsXlm(10_000_000)).toBe("1.0000000");
  });

  it("returns null for invalid input", () => {
    expect(formatStroopsAsXlm("abc")).toBeNull();
    expect(formatStroopsAsXlm(-1)).toBeNull();
  });
});

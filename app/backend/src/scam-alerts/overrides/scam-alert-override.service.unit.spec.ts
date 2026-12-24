import { Keypair } from "@stellar/stellar-sdk";

import { ScamAlertOverrideService, SCAM_OVERRIDE_MAX_TTL_MS } from "./scam-alert-override.service";
import {
  InMemoryScamAlertOverrideRepository,
  ScamAlertOverride,
} from "./scam-alert-override.repository";
import { ScamAlertType, ScamSeverity } from "../constants/scam-rules.constants";
import { applyAllowlistOverrides, calculateConfidence, uniqueRuleIds } from "../scam-scoring";
import { ScamAlertsService } from "../scam-alerts.service";
import type { ScamAlert } from "../types/scam-alert.types";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const MERCHANT = Keypair.random().publicKey();
const REASON = "Verified merchant after KYC review";

function alert(type: ScamAlertType, severity: ScamSeverity): ScamAlert {
  return { type, severity, message: type, recommendation: "" };
}

function makeOverride(overrides: Partial<ScamAlertOverride> = {}): ScamAlertOverride {
  return {
    id: "ov-1",
    merchantAddress: MERCHANT,
    ruleIds: null,
    reason: REASON,
    createdBy: "api-key:admin",
    createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + DAY).toISOString(),
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    ...overrides,
  };
}

function makeService() {
  const repository = new InMemoryScamAlertOverrideRepository();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new ScamAlertOverrideService(repository, audit as any);
  return { service, repository, audit };
}

describe("scam scoring helpers", () => {
  it("suppresses only the alerts an override covers", () => {
    const alerts = [
      alert(ScamAlertType.MISSING_MEMO, ScamSeverity.MEDIUM),
      alert(ScamAlertType.UNKNOWN_ASSET, ScamSeverity.MEDIUM),
    ];

    const result = applyAllowlistOverrides(alerts, [
      makeOverride({ ruleIds: [ScamAlertType.MISSING_MEMO] }),
    ]);

    expect(result.alerts.map((a) => a.type)).toEqual([ScamAlertType.UNKNOWN_ASSET]);
    expect(result.overrideId).toBe("ov-1");
  });

  it("never lets an override suppress a blacklist or external-address alert", () => {
    const alerts = [
      alert(ScamAlertType.BLACKLISTED_RECIPIENT, ScamSeverity.CRITICAL),
      alert(ScamAlertType.EXTERNAL_ADDRESS_IN_MEMO, ScamSeverity.CRITICAL),
    ];

    const result = applyAllowlistOverrides(alerts, [makeOverride()]);

    expect(result.alerts).toHaveLength(2);
    expect(result.overrideId).toBeNull();
  });

  it("reports deterministic rule ids and confidence", () => {
    const alerts = [
      alert(ScamAlertType.MISSING_MEMO, ScamSeverity.MEDIUM),
      alert(ScamAlertType.HIGH_AMOUNT, ScamSeverity.HIGH),
      alert(ScamAlertType.MISSING_MEMO, ScamSeverity.MEDIUM),
    ];

    expect(uniqueRuleIds(alerts)).toEqual([ScamAlertType.MISSING_MEMO, ScamAlertType.HIGH_AMOUNT]);
    expect(calculateConfidence(alerts)).toBe(80);
    expect(calculateConfidence([])).toBe(0);
  });
});

describe("ScamAlertOverrideService", () => {
  it("rejects a short audit reason, a far-future expiry and a non-overridable rule", async () => {
    const { service } = makeService();
    const base = { merchantAddress: MERCHANT, actor: "api-key:admin", now: NOW };

    await expect(
      service.createOverride({ ...base, reason: "short", expiresAt: new Date(NOW + DAY).toISOString() }),
    ).rejects.toThrow();
    await expect(
      service.createOverride({
        ...base,
        reason: REASON,
        expiresAt: new Date(NOW + SCAM_OVERRIDE_MAX_TTL_MS + DAY).toISOString(),
      }),
    ).rejects.toThrow();
    await expect(
      service.createOverride({
        ...base,
        reason: REASON,
        ruleIds: [ScamAlertType.BLACKLISTED_EXTERNAL],
        expiresAt: new Date(NOW + DAY).toISOString(),
      }),
    ).rejects.toThrow();
  });

  it("creates an override, audit-logs it and hides it after expiry", async () => {
    const { service, audit } = makeService();

    const created = await service.createOverride({
      merchantAddress: MERCHANT,
      reason: REASON,
      expiresAt: new Date(NOW + DAY).toISOString(),
      actor: "api-key:admin",
      now: NOW,
    });

    expect(audit.log).toHaveBeenCalledWith(
      "api-key:admin",
      "scam_alert.override.created",
      created.id,
      expect.anything(),
      undefined,
    );
    expect(await service.activeOverridesFor(MERCHANT, NOW + 1000)).toHaveLength(1);
    expect(await service.activeOverridesFor(MERCHANT, NOW + 2 * DAY)).toHaveLength(0);
  });

  it("requires a reason to revoke and excludes revoked overrides", async () => {
    const { service } = makeService();
    const created = await service.createOverride({
      merchantAddress: MERCHANT,
      reason: REASON,
      expiresAt: new Date(NOW + DAY).toISOString(),
      actor: "api-key:admin",
      now: NOW,
    });

    await expect(
      service.revokeOverride({ overrideId: created.id, reason: "x", actor: "api-key:admin", now: NOW }),
    ).rejects.toThrow();

    await service.revokeOverride({
      overrideId: created.id,
      reason: "Merchant no longer verified",
      actor: "api-key:admin",
      now: NOW,
    });
    expect(await service.activeOverridesFor(MERCHANT, NOW)).toHaveLength(0);
  });

  it("serves repeat lookups from cache without touching the repository", async () => {
    const { service, repository } = makeService();
    await repository.insert(makeOverride());
    const spy = jest.spyOn(repository, "listActiveByAddress");

    await service.activeOverridesFor(MERCHANT, NOW);
    await service.activeOverridesFor(MERCHANT, NOW + 1000);

    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("ScamAlertsService scan integration", () => {
  beforeEach(() => {
    // External rules call fetch; fail them offline so scans stay hermetic.
    global.fetch = jest.fn().mockRejectedValue(new Error("offline")) as any;
  });

  it("returns ruleVersion, matchedRuleIds and confidenceScore on every response", async () => {
    const service = new ScamAlertsService({} as any);
    const result = await service.scanLink({ assetCode: "EUR", amount: 10 });

    expect(result.ruleVersion).toBe("2026.12.1");
    expect(result.matchedRuleIds).toContain(ScamAlertType.MISSING_MEMO);
    expect(result.confidenceScore).toBeGreaterThan(0);
    expect(result.overrideId).toBeNull();
  });

  it("applies an allowlist override to the scan without disabling the rule globally", async () => {
    const { service: overrides, repository } = makeService();
    await repository.insert(makeOverride({ ruleIds: [ScamAlertType.MISSING_MEMO] }));
    const scanner = new ScamAlertsService({} as any, overrides);

    const allowed = await scanner.scanLink({
      assetCode: "EUR",
      amount: 10,
      recipientAddress: MERCHANT,
    });
    const other = await scanner.scanLink({ assetCode: "EUR", amount: 10 });

    expect(allowed.matchedRuleIds).not.toContain(ScamAlertType.MISSING_MEMO);
    expect(allowed.overrideId).toBe("ov-1");
    expect(other.matchedRuleIds).toContain(ScamAlertType.MISSING_MEMO);
  });

  it("serves a repeated identical scan from the scoring cache", async () => {
    const scanner = new ScamAlertsService({} as any);
    const rule = jest.fn().mockResolvedValue([]);
    (scanner as any).rules = [rule];

    await scanner.scanLink({ assetCode: "XLM", amount: 1, memo: "invoice-7" });
    await scanner.scanLink({ assetCode: "xlm", amount: 1, memo: "invoice-7" });

    expect(rule).toHaveBeenCalledTimes(1);
  });
});

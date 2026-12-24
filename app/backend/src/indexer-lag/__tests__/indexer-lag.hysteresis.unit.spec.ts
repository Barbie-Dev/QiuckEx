import { IndexerLagService } from "../indexer-lag.service";

/**
 * Issue #743: lag alerting must be hysteresis-backed. A brief spike must not
 * page, sustained lag must raise the alert and mark data stale, and jitter
 * around the threshold must not flap the alert state.
 */

const SUSTAINED_MS = 120_000;
const MINUTE = 60_000;

function buildService(): IndexerLagService {
  const config = {
    network: "testnet",
    quickexContractId: undefined,
    indexerLagWarnLedgers: 10,
    indexerLagCriticalLedgers: 20,
    indexerLagSustainedMs: SUSTAINED_MS,
    indexerLagThresholdLedgers: 100,
    indexerLagGuardEnabled: true,
    indexerLagGuardOverride: false,
  };
  const metrics = {
    recordIndexerLag: jest.fn(),
    setIndexerLagAlertLevel: jest.fn(),
    setIndexerLagGuardStatus: jest.fn(),
  };
  return new IndexerLagService(
    config as never,
    { getLastLedger: jest.fn() } as never,
    metrics as never,
  );
}

describe("IndexerLagService alert hysteresis (issue #743)", () => {
  it("does not page on a single-poll spike above critical", () => {
    const service = buildService();

    expect(service.evaluateAlertLevel(25, 0)).toBe("ok");
    expect(service.evaluateAlertLevel(0, MINUTE)).toBe("ok");
    expect(service.evaluateAlertLevel(0, 2 * MINUTE)).toBe("ok");
    expect(service.getStatus().dataFreshness).toBe("live");
  });

  it("commits a warning only after lag has persisted for the sustained duration", () => {
    const service = buildService();

    expect(service.evaluateAlertLevel(12, 0)).toBe("ok");
    expect(service.evaluateAlertLevel(12, MINUTE)).toBe("ok");
    expect(service.evaluateAlertLevel(12, SUSTAINED_MS)).toBe("warning");
    expect(service.getStatus()).toMatchObject({
      alertLevel: "warning",
      dataFreshness: "stale",
    });
  });

  it("commits critical after sustained lag above the critical threshold", () => {
    const service = buildService();

    service.evaluateAlertLevel(25, 0);
    service.evaluateAlertLevel(25, MINUTE);
    expect(service.evaluateAlertLevel(25, SUSTAINED_MS)).toBe("critical");
  });

  it("does not flap when RPC jitter bounces back before the window ends", () => {
    const service = buildService();

    service.evaluateAlertLevel(12, 0);
    service.evaluateAlertLevel(3, MINUTE);
    expect(service.evaluateAlertLevel(12, SUSTAINED_MS)).toBe("ok");
    expect(service.getStatus().dataFreshness).toBe("live");
  });

  it("keeps the warning while lag stays inside the clear band", () => {
    const service = buildService();
    service.evaluateAlertLevel(12, 0);
    service.evaluateAlertLevel(12, SUSTAINED_MS);

    // 9 is below the warning threshold but above the 80% clear bar (8).
    expect(service.evaluateAlertLevel(9, SUSTAINED_MS + MINUTE)).toBe("warning");
    expect(service.evaluateAlertLevel(9, SUSTAINED_MS + 5 * MINUTE)).toBe("warning");
  });

  it("clears only after lag falls below the clear band for the sustained duration", () => {
    const service = buildService();
    service.evaluateAlertLevel(12, 0);
    service.evaluateAlertLevel(12, SUSTAINED_MS);

    service.evaluateAlertLevel(7, 200_000);
    expect(service.evaluateAlertLevel(7, 200_000 + SUSTAINED_MS)).toBe("ok");
    expect(service.getStatus().dataFreshness).toBe("live");
  });
});

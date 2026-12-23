import { describe, expect, it } from "vitest";
import {
  buildVerificationSnippet,
  formatCountdown,
  getQuarantineView,
  getRotationOverlap,
  redeliveryCooldownRemainingSec,
  redeliveryFeedbackFromError,
  REDELIVERY_COOLDOWN_MS,
  SECRET_ENV_VAR,
} from "./webhookInspector";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

describe("quarantine view", () => {
  it("marks dlq deliveries as quarantined and shows the stored reason", () => {
    const view = getQuarantineView({
      status: "dlq",
      dlqReason: "PERMANENT_CLIENT_ERROR",
      now: NOW,
    });
    expect(view.quarantined).toBe(true);
    expect(view.reason).toBe("PERMANENT_CLIENT_ERROR");
    expect(view.redeliverable).toBe(true);
  });

  it("is not quarantined for sent or failed deliveries", () => {
    expect(getQuarantineView({ status: "sent", now: NOW }).quarantined).toBe(false);
    expect(getQuarantineView({ status: "failed", now: NOW }).quarantined).toBe(false);
  });

  it("falls back to a readable reason when none is recorded", () => {
    expect(getQuarantineView({ status: "dlq", now: NOW }).reason).toBe(
      "No quarantine reason recorded",
    );
  });

  it("stays locked during the redelivery cooldown", () => {
    const view = getQuarantineView({
      status: "dlq",
      dlqReason: "ATTEMPTS_EXHAUSTED",
      lastReplayAt: new Date(NOW - 10_000).toISOString(),
      now: NOW,
    });
    expect(view.redeliverable).toBe(false);
    expect(view.cooldownRemainingSec).toBe(20);
  });
});

describe("redelivery cooldown", () => {
  it("is zero when there was no previous replay", () => {
    expect(redeliveryCooldownRemainingSec({ now: NOW })).toBe(0);
  });

  it("counts down from the default 30 second cooldown", () => {
    expect(
      redeliveryCooldownRemainingSec({
        lastReplayAt: new Date(NOW).toISOString(),
        now: NOW,
      }),
    ).toBe(REDELIVERY_COOLDOWN_MS / 1000);
  });

  it("is zero once the cooldown has passed", () => {
    expect(
      redeliveryCooldownRemainingSec({
        lastReplayAt: new Date(NOW - REDELIVERY_COOLDOWN_MS - 1).toISOString(),
        now: NOW,
      }),
    ).toBe(0);
  });
});

describe("redeliveryFeedbackFromError", () => {
  it("recognises the already-delivered idempotency code", () => {
    expect(
      redeliveryFeedbackFromError("OPERATOR_REPLAY_ALREADY_DELIVERED").kind,
    ).toBe("already-delivered");
  });

  it("turns a cooldown message into a countdown", () => {
    const feedback = redeliveryFeedbackFromError(
      "Event replay cooldown active. Retry after 42 seconds.",
    );
    expect(feedback).toMatchObject({ kind: "cooldown", seconds: 42 });
    expect(feedback.message).toContain("42s");
  });

  it("passes unknown errors through as plain errors", () => {
    expect(redeliveryFeedbackFromError("boom")).toEqual({ kind: "error", message: "boom" });
  });
});

describe("formatCountdown", () => {
  it("formats seconds and minutes", () => {
    expect(formatCountdown(9)).toBe("9s");
    expect(formatCountdown(65)).toBe("1m 05s");
    expect(formatCountdown(-3)).toBe("0s");
  });
});

describe("getRotationOverlap", () => {
  it("is inactive with no previous-secret expiry", () => {
    expect(getRotationOverlap(null, NOW).active).toBe(false);
  });

  it("reports the remaining grace window while active", () => {
    const expiry = new Date(NOW + 90_000).toISOString();
    expect(getRotationOverlap(expiry, NOW)).toEqual({
      active: true,
      expiresAt: expiry,
      remainingSec: 90,
    });
  });

  it("is inactive once the window has closed", () => {
    expect(getRotationOverlap(new Date(NOW - 1000).toISOString(), NOW).active).toBe(false);
  });
});

describe("buildVerificationSnippet", () => {
  const RAW_SECRET = "whsec_do_not_embed_123456";

  it.each(["node", "python", "go"] as const)(
    "%s snippet uses the QuickEx header names and the pinned version",
    (language) => {
      const snippet = buildVerificationSnippet(language, { apiVersion: "v2" });
      expect(snippet).toContain("v2");
      expect(snippet.toLowerCase()).toContain("x-quickex-signature");
      expect(snippet.toLowerCase()).toContain("x-quickex-timestamp");
      expect(snippet).toContain(SECRET_ENV_VAR);
      expect(snippet).not.toContain(RAW_SECRET);
    },
  );

  it("sanitises an unexpected version string", () => {
    const snippet = buildVerificationSnippet("node", { apiVersion: 'v1"; evil()' });
    expect(snippet).not.toContain("evil");
  });
});

// @ts-nocheck
// Privacy scrubbing for client error telemetry (#777). Synthetic secrets only.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { beforeSend, errorReporter, scrubSensitiveText } from "@/lib/errorReporter";

// 56-char Stellar secret seed (synthetic, not a real key).
const SECRET_KEY = "S" + "DUMMYKEY".padEnd(55, "A");
const SIGNED_XDR =
  "AAAAAgAAAAD5QK1Rq8m2tZ0v3oVfwYd1Jh0uV2yR3nQp8xLr4aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ==";
const API_KEY = "qx_live_0123456789abcdef0123456789abcdef";

function enableReporting() {
  process.env.NEXT_PUBLIC_ERROR_REPORTING_ENABLED = "true";
  process.env.NEXT_PUBLIC_ERROR_REPORTING_URL = "https://example.com/api/errors";
  process.env.NEXT_PUBLIC_VERCEL_ENV = "preview";
  process.env.NEXT_PUBLIC_APP_VERSION = "test-version";
}

describe("scrubSensitiveText", () => {
  it("redacts Stellar secret keys", () => {
    const out = scrubSensitiveText(`signing with ${SECRET_KEY} failed`);
    expect(out).not.toContain(SECRET_KEY);
    expect(out).toContain("[REDACTED_SECRET_KEY]");
  });

  it("redacts signed XDR blobs", () => {
    const out = scrubSensitiveText(`envelope=${SIGNED_XDR}`);
    expect(out).not.toContain(SIGNED_XDR);
    expect(out).toContain("[REDACTED_XDR]");
  });

  it("redacts X-API-Key and Authorization header values", () => {
    const out = scrubSensitiveText(
      `headers: {"X-API-Key": "${API_KEY}", "Authorization": "Bearer ${API_KEY}"}`
    );
    expect(out).not.toContain(API_KEY);
    expect(out).toContain('"X-API-Key": "[REDACTED]"');
    expect(out).toContain('"Authorization": "Bearer [REDACTED]"');
  });

  it("redacts sensitive query parameters but keeps other params", () => {
    const out = scrubSensitiveText(
      "https://app.test/pay?memo=private&signature=abc123&token=t0k&amount=5"
    );
    expect(out).not.toContain("private");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("t0k");
    expect(out).toContain("amount=5");
  });

  it("redacts email addresses", () => {
    expect(scrubSensitiveText("user alice@example.com")).toBe("user [REDACTED_EMAIL]");
  });
});

describe("beforeSend", () => {
  it("scrubs nested strings and replaces values under secret-like keys", () => {
    const payload = beforeSend({
      error: { message: `key ${SECRET_KEY}`, stack: `xdr ${SIGNED_XDR}` },
      context: {
        extra: { apiKey: API_KEY, note: `auth ${API_KEY}` },
        requestId: "req-1",
        correlationId: "corr-2",
      },
    });
    const serialized = JSON.stringify(payload);

    expect(serialized).not.toContain(SECRET_KEY);
    expect(serialized).not.toContain(SIGNED_XDR);
    expect(serialized).not.toContain(API_KEY);
    expect(payload.context.extra.apiKey).toBe("[REDACTED]");
  });

  it("preserves correlation and request IDs", () => {
    const payload = beforeSend({ context: { requestId: "req-1", correlationId: "corr-2" } });
    expect(payload.context.requestId).toBe("req-1");
    expect(payload.context.correlationId).toBe("corr-2");
  });
});

describe("errorReporter.captureError gating", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    global.fetch = vi.fn().mockResolvedValue({ ok: true });
    window.localStorage.clear();
  });

  it("emits no network request when reporting is disabled", async () => {
    process.env.NEXT_PUBLIC_ERROR_REPORTING_ENABLED = "false";
    await errorReporter.captureError(new Error("boom"));
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("emits no network request when the user has opted out", async () => {
    enableReporting();
    window.localStorage.setItem("quickex.errorReporting.optOut", "true");
    await errorReporter.captureError(new Error("boom"));
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("never transmits raw secrets in the sent body", async () => {
    enableReporting();
    await errorReporter.captureError(new Error(`signing ${SECRET_KEY} ${SIGNED_XDR}`), {
      requestId: "req-1",
      correlationId: "corr-2",
      extra: { feature: "signing", apiKey: API_KEY },
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string;
    expect(body).not.toContain(SECRET_KEY);
    expect(body).not.toContain(SIGNED_XDR);
    expect(body).not.toContain(API_KEY);
    expect(JSON.parse(body).context.correlationId).toBe("corr-2");
  });
});

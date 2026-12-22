// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEALTH_POLL_INTERVAL_MS,
  sanitizeHealthSummary,
  useServiceHealth,
} from "@/hooks/useServiceHealth";

const healthPayload = {
  status: "degraded",
  version: "0.1.0",
  uptime: 123,
  timestamp: "2026-01-01T00:00:00.000Z",
  checks: {
    supabase: { status: "healthy", latency: 12, error: "internal database host" },
    horizon: { status: "unhealthy", latency: 5000, error: "https://horizon.internal.example secret" },
    soroban_rpc: { status: "healthy", latency: 20 },
    redis: { status: "degraded", latency: 1 },
  },
};

const statusPayload = {
  status: "down",
  network: "testnet",
  lastLedger: 42,
  timestamp: "2026-01-01T00:00:00.000Z",
  version: "0.1.0",
  components: [
    { name: "horizon", status: "down", detail: "Network: testnet" },
    { name: "soroban_rpc", status: "operational" },
    { name: "ingestion", status: "degraded" },
  ],
};

function mockResponse(body: unknown, headers: Record<string, string> = {}) {
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Response);
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

describe("sanitizeHealthSummary", () => {
  it("keeps only coarse statuses and never copies error details", () => {
    const summary = sanitizeHealthSummary(healthPayload, statusPayload);

    expect(summary.backend).toBe("healthy");
    expect(summary.horizon).toBe("unhealthy");
    expect(summary.sorobanRpc).toBe("healthy");
    expect(summary.indexer).toBe("degraded");
    expect(summary.overall).toBe("unhealthy");
    expect(Object.keys(summary)).not.toContain("error");
    expect(JSON.stringify(summary)).not.toContain("internal");
    expect(JSON.stringify(summary)).not.toContain("secret");
  });

  it("maps the data freshness header to a stale indexer state", () => {
    const summary = sanitizeHealthSummary(
      {
        status: "healthy",
        checks: { horizon: { status: "healthy" }, soroban_rpc: { status: "healthy" } },
      },
      null,
      "stale",
    );

    expect(summary.dataFreshness).toBe("stale");
    expect(summary.indexer).toBe("degraded");
    expect(summary.overall).toBe("degraded");
  });

  it("reports an unavailable backend when health data is missing", () => {
    const summary = sanitizeHealthSummary(null);
    expect(summary.backend).toBe("unavailable");
    expect(summary.overall).toBe("unhealthy");
  });
});

describe("useServiceHealth", () => {
  const originalVisibility = document.visibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => originalVisibility,
    });
  });

  it("does not poll while the tab is hidden and resumes when visible", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) return mockResponse(healthPayload);
      if (url.endsWith("/status")) return mockResponse(statusPayload);
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    setVisibility("hidden");
    const { result } = renderHook(() => useServiceHealth());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 3);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.summary).toBeNull();

    setVisibility("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fetchMock).toHaveBeenCalled();
    expect(result.current.summary?.horizon).toBe("unhealthy");

    setVisibility("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const callsAfterHide = fetchMock.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 3);
    });

    expect(fetchMock.mock.calls.length).toBe(callsAfterHide);
  });

  it("polls every 60 seconds while the tab is visible", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) return mockResponse(healthPayload);
      return mockResponse(statusPayload);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = renderHook(() => useServiceHealth());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const initialCalls = fetchMock.mock.calls.length;
    expect(initialCalls).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);
    });

    expect(fetchMock.mock.calls.length).toBe(initialCalls + 2);
    unmount();
  });
});

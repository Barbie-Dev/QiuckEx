"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getQuickexApiBase } from "@/lib/api";

/** Poll cadence for the public service health summary. */
export const HEALTH_POLL_INTERVAL_MS = 60_000;

/** Fail fast so a stalled health check cannot hang the poll loop. */
export const HEALTH_FETCH_TIMEOUT_MS = 8_000;

export type DependencyStatus = "healthy" | "degraded" | "unhealthy" | "unknown";

export type DataFreshness = "fresh" | "stale" | "unknown";

/**
 * Sanitized service health shown to end users.
 *
 * Only coarse status fields are kept. Error details, latency numbers,
 * dependency URLs, versions and any other operational metadata returned by
 * `/health` are deliberately dropped.
 */
export interface ServiceHealthSummary {
  backend: "healthy" | "unavailable";
  overall: DependencyStatus;
  horizon: DependencyStatus;
  sorobanRpc: DependencyStatus;
  supabase: DependencyStatus;
  indexer: DependencyStatus;
  dataFreshness: DataFreshness;
  checkedAt: string | null;
}

export interface UseServiceHealthResult {
  summary: ServiceHealthSummary | null;
  loading: boolean;
  refresh: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeDependencyStatus(value: unknown): DependencyStatus {
  if (typeof value !== "string") return "unknown";

  switch (value.trim().toLowerCase()) {
    case "healthy":
    case "up":
    case "operational":
    case "ok":
      return "healthy";
    case "degraded":
    case "not_configured":
      return "degraded";
    case "unhealthy":
    case "down":
      return "unhealthy";
    default:
      return "unknown";
  }
}

function readHealthCheck(
  health: Record<string, unknown>,
  key: string,
): DependencyStatus {
  const checks = isRecord(health.checks) ? health.checks : null;
  if (!checks) return "unknown";
  const check = checks[key];
  if (!isRecord(check)) return "unknown";
  return normalizeDependencyStatus(check.status);
}

function parseDataFreshness(
  header: string | null | undefined,
  lagHeader?: string | null,
): DataFreshness {
  const value = header?.trim().toLowerCase() ?? "";
  if (value) {
    // The backend interceptor sends `live|stale`.
    if (
      value === "stale" ||
      value.includes("stale") ||
      value.includes("lag") ||
      value.includes("degraded") ||
      value.includes("delayed")
    ) {
      return "stale";
    }
    if (
      value === "live" ||
      value.includes("fresh") ||
      value.includes("current") ||
      value === "ok" ||
      value === "healthy"
    ) {
      return "fresh";
    }
  }

  // `X-QuickEx-Indexer-Lag-Ledgers` is only sent while the indexer is stale.
  if (lagHeader) {
    const ledgers = Number(lagHeader.trim());
    if (Number.isFinite(ledgers) && ledgers > 0) return "stale";
  }

  return "unknown";
}

function pickKnown(
  primary: DependencyStatus,
  fallback: DependencyStatus,
): DependencyStatus {
  return primary !== "unknown" ? primary : fallback;
}

function readHeader(response: Response | undefined, name: string): string | null {
  if (!response) return null;
  try {
    const headers = response.headers;
    if (headers && typeof headers.get === "function") {
      return headers.get(name);
    }
  } catch {
    // Ignore malformed or opaque headers.
  }
  return null;
}

/** Summary returned when the backend health endpoint cannot be reached. */
export function unavailableHealthSummary(
  freshnessHeader?: string | null,
  checkedAt: string = new Date().toISOString(),
): ServiceHealthSummary {
  return {
    backend: "unavailable",
    overall: "unhealthy",
    horizon: "unknown",
    sorobanRpc: "unknown",
    supabase: "unknown",
    indexer: "unknown",
    dataFreshness: parseDataFreshness(freshnessHeader),
    checkedAt,
  };
}

/**
 * Converts a raw `/health` payload into a safe, minimal summary.
 * Unknown fields are ignored so internal error strings never reach the UI.
 */
export function sanitizeHealthSummary(
  healthPayload: unknown,
  freshnessHeader?: string | null,
  checkedAt: string = new Date().toISOString(),
): ServiceHealthSummary {
  if (!isRecord(healthPayload)) {
    return unavailableHealthSummary(freshnessHeader, checkedAt);
  }

  const freshness = parseDataFreshness(freshnessHeader);

  const horizon = readHealthCheck(healthPayload, "horizon");
  const sorobanRpc = readHealthCheck(healthPayload, "soroban_rpc");
  const supabase = readHealthCheck(healthPayload, "supabase");
  const reportedIndexer = pickKnown(
    readHealthCheck(healthPayload, "ingestion"),
    readHealthCheck(healthPayload, "indexer"),
  );
  const indexer: DependencyStatus =
    freshness === "stale"
      ? reportedIndexer === "unhealthy"
        ? "unhealthy"
        : "degraded"
      : reportedIndexer;

  const relevant = [horizon, sorobanRpc, supabase, indexer].filter(
    (value) => value !== "unknown",
  );
  const overall: DependencyStatus = relevant.includes("unhealthy")
    ? "unhealthy"
    : relevant.includes("degraded") || freshness === "stale"
      ? "degraded"
      : "healthy";

  return {
    backend: "healthy",
    overall,
    horizon,
    sorobanRpc,
    supabase,
    indexer,
    dataFreshness: freshness,
    checkedAt,
  };
}

async function fetchServiceHealthSummary(
  apiBase: string,
  externalSignal?: AbortSignal,
): Promise<ServiceHealthSummary> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", abort, { once: true });
    }
  }

  const timer = setTimeout(() => controller.abort(), HEALTH_FETCH_TIMEOUT_MS);

  try {
    const requestInit: RequestInit = {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    };

    let healthPayload: unknown = null;
    let freshness: string | null = null;

    try {
      const response = await fetch(`${apiBase}/health`, requestInit);
      if (response.ok) {
        const parsedFreshness = parseDataFreshness(
          readHeader(response, "x-quickex-data-freshness"),
          readHeader(response, "x-quickex-indexer-lag-ledgers"),
        );
        freshness =
          parsedFreshness === "unknown" ? null : parsedFreshness;
        healthPayload = await response.json().catch(() => null);
      }
    } catch {
      // Fall through to the unavailable summary below.
    }

    return sanitizeHealthSummary(
      healthPayload,
      freshness,
      new Date().toISOString(),
    );
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abort);
  }
}

/**
 * Polls a sanitized version of the public `/health` summary every 60 seconds.
 *
 * Polling pauses while the browser tab is hidden and resumes with a fresh
 * check as soon as the tab becomes visible again.
 */
export function useServiceHealth(): UseServiceHealthResult {
  const apiBase = useMemo(() => getQuickexApiBase(), []);
  const [summary, setSummary] = useState<ServiceHealthSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const activeControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const poll = useCallback(async () => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;

    try {
      const next = await fetchServiceHealthSummary(apiBase, controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      setSummary(next);
      setLoading(false);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) return;
      setSummary(unavailableHealthSummary());
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    mountedRef.current = true;

    if (typeof document === "undefined") {
      return () => {
        mountedRef.current = false;
        activeControllerRef.current?.abort();
      };
    }

    let intervalId: ReturnType<typeof setInterval> | null = null;

    const stopPolling = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startPolling = () => {
      if (intervalId !== null) return;
      intervalId = setInterval(() => {
        void poll();
      }, HEALTH_POLL_INTERVAL_MS);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopPolling();
        activeControllerRef.current?.abort();
      } else {
        void poll();
        startPolling();
      }
    };

    if (document.visibilityState === "hidden") {
      stopPolling();
    } else {
      void poll();
      startPolling();
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      mountedRef.current = false;
      stopPolling();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      activeControllerRef.current?.abort();
    };
  }, [poll]);

  const refresh = useCallback(() => {
    void poll();
  }, [poll]);

  return { summary, loading, refresh };
}

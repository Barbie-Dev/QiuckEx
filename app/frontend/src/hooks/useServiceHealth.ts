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
 * `/health` or `/status` are deliberately dropped.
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

function readStatusComponent(
  status: Record<string, unknown>,
  name: string,
): DependencyStatus {
  const components = Array.isArray(status.components) ? status.components : [];
  for (const component of components) {
    if (isRecord(component) && component.name === name) {
      return normalizeDependencyStatus(component.status);
    }
  }
  return "unknown";
}

function parseDataFreshness(header: string | null | undefined): DataFreshness {
  if (!header) return "unknown";
  const value = header.trim().toLowerCase();
  if (!value) return "unknown";
  if (
    value.includes("stale") ||
    value.includes("lag") ||
    value.includes("degraded") ||
    value.includes("delayed")
  ) {
    return "stale";
  }
  if (
    value.includes("fresh") ||
    value.includes("current") ||
    value === "ok" ||
    value === "healthy"
  ) {
    return "fresh";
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
 * Converts raw `/health` and `/status` payloads into a safe, minimal summary.
 * Unknown fields are ignored so internal error strings never reach the UI.
 */
export function sanitizeHealthSummary(
  healthPayload: unknown,
  statusPayload?: unknown,
  freshnessHeader?: string | null,
  checkedAt: string = new Date().toISOString(),
): ServiceHealthSummary {
  if (!isRecord(healthPayload)) {
    return unavailableHealthSummary(freshnessHeader, checkedAt);
  }

  const status = isRecord(statusPayload) ? statusPayload : null;
  const freshness = parseDataFreshness(freshnessHeader);

  const horizon = pickKnown(
    readHealthCheck(healthPayload, "horizon"),
    status ? readStatusComponent(status, "horizon") : "unknown",
  );
  const sorobanRpc = pickKnown(
    readHealthCheck(healthPayload, "soroban_rpc"),
    status ? readStatusComponent(status, "soroban_rpc") : "unknown",
  );
  const supabase = readHealthCheck(healthPayload, "supabase");
  const componentIndexer = status
    ? readStatusComponent(status, "ingestion")
    : "unknown";
  const indexer: DependencyStatus =
    componentIndexer !== "unknown"
      ? componentIndexer
      : freshness === "stale"
        ? "degraded"
        : "unknown";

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

    const [healthResult, statusResult] = await Promise.allSettled([
      fetch(`${apiBase}/health`, requestInit),
      fetch(`${apiBase}/status`, requestInit),
    ]);

    let healthPayload: unknown = null;
    let freshness: string | null = null;

    if (healthResult.status === "fulfilled" && healthResult.value.ok) {
      freshness = readHeader(healthResult.value, "x-quickex-data-freshness");
      healthPayload = await healthResult.value.json().catch(() => null);
    }

    let statusPayload: unknown = null;
    if (statusResult.status === "fulfilled" && statusResult.value.ok) {
      if (!freshness) {
        freshness = readHeader(statusResult.value, "x-quickex-data-freshness");
      }
      statusPayload = await statusResult.value.json().catch(() => null);
    }

    return sanitizeHealthSummary(
      healthPayload,
      statusPayload,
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

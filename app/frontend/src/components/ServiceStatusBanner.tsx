"use client";

import { useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import {
  useServiceHealth,
  type DependencyStatus,
  type ServiceHealthSummary,
} from "@/hooks/useServiceHealth";

const DISMISS_STORAGE_KEY = "quickex:service-status-dismissed";

interface ServiceStatusBannerProps {
  className?: string;
}

function isNotHealthy(status: DependencyStatus): boolean {
  return status === "degraded" || status === "unhealthy";
}

/** Signature changes whenever the user-visible health state changes. */
export function getServiceHealthSignature(
  summary: ServiceHealthSummary,
): string {
  return [
    summary.backend,
    summary.overall,
    summary.horizon,
    summary.sorobanRpc,
    summary.supabase,
    summary.indexer,
    summary.dataFreshness,
  ].join("|");
}

/** True when the summary should show a banner to the user. */
export function shouldShowServiceStatusBanner(
  summary: ServiceHealthSummary,
): boolean {
  if (summary.backend === "unavailable") return true;
  return (
    isNotHealthy(summary.horizon) ||
    isNotHealthy(summary.sorobanRpc) ||
    summary.supabase === "unhealthy" ||
    isNotHealthy(summary.indexer) ||
    summary.dataFreshness === "stale"
  );
}

function readDismissedSignature(): string | null {
  try {
    return window.sessionStorage.getItem(DISMISS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissedSignature(signature: string): void {
  try {
    window.sessionStorage.setItem(DISMISS_STORAGE_KEY, signature);
  } catch {
    // Session storage may be unavailable (private mode); dismissal still works
    // for the current mount.
  }
}

function statusText(status: DependencyStatus): string {
  switch (status) {
    case "healthy":
      return "operational";
    case "degraded":
      return "degraded";
    case "unhealthy":
      return "unavailable";
    default:
      return "status unknown";
  }
}

function buildIssues(summary: ServiceHealthSummary): string[] {
  const issues: string[] = [];

  if (summary.backend === "unavailable") {
    issues.push(
      "The QuickEx status service cannot be reached. Payment details may load from cache, but payment submission and signing could fail.",
    );
    return issues;
  }

  if (summary.horizon === "unhealthy") {
    issues.push(
      "Horizon submission is unavailable. Payments cannot be broadcast to Stellar right now.",
    );
  } else if (summary.horizon === "degraded") {
    issues.push(
      "Horizon submission is degraded. Payments may be slow or may fail.",
    );
  }

  if (summary.sorobanRpc === "unhealthy") {
    issues.push(
      "Soroban writes are unavailable. Smart contract actions cannot be submitted right now.",
    );
  } else if (summary.sorobanRpc === "degraded") {
    issues.push(
      "Soroban writes are degraded. Smart contract actions may be slow or may fail.",
    );
  }

  if (summary.supabase === "unhealthy") {
    issues.push(
      "QuickEx data storage is unavailable. Payment link lookups may fail.",
    );
  }

  if (isNotHealthy(summary.indexer)) {
    issues.push(
      "The QuickEx event indexer is lagging. Recent payments and confirmations may appear late.",
    );
  }

  if (summary.dataFreshness === "stale") {
    issues.push("Data freshness is stale. Recent activity may not appear yet.");
  }

  return issues;
}

/**
 * Dismissible service status banner for payment write flows.
 *
 * Polls the sanitized public health summary and warns users before they start
 * signing when Horizon submission, Soroban writes or the event indexer are
 * degraded. Read-only availability is stated separately from write outages.
 */
export function ServiceStatusBanner({ className = "" }: ServiceStatusBannerProps) {
  const { summary } = useServiceHealth();
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(
    null,
  );

  if (!summary) return null;

  const signature = getServiceHealthSignature(summary);
  const isDismissed =
    dismissedSignature === signature ||
    readDismissedSignature() === signature;

  if (!shouldShowServiceStatusBanner(summary) || isDismissed) return null;

  const issues = buildIssues(summary);
  const writesUnavailable =
    summary.horizon === "unhealthy" || summary.sorobanRpc === "unhealthy";
  const writesDegraded =
    summary.horizon === "degraded" || summary.sorobanRpc === "degraded";
  const hasWriteImpact =
    summary.backend === "unavailable" || writesUnavailable || writesDegraded;

  const readOnlyLabel =
    summary.backend === "unavailable"
      ? "Read-only access: limited"
      : "Read-only access: available";

  const writeLabel =
    summary.backend === "unavailable"
      ? "Writes: unavailable"
      : writesUnavailable
        ? "Writes: unavailable"
        : writesDegraded
          ? "Writes: degraded"
          : "Writes: limited";

  const title =
    summary.backend === "unavailable"
      ? "QuickEx service status is unavailable"
      : writesUnavailable
        ? "Payments are temporarily unavailable"
        : hasWriteImpact
          ? "Payment submissions are degraded"
          : "Payment updates may be delayed";

  const guidance =
    summary.backend === "unavailable"
      ? "Do not sign a transaction until the status service responds."
      : writesUnavailable
        ? "You can still view payment details. Do not sign a new transaction until write services recover."
        : writesDegraded
          ? "You can still view payment details. Wait for services to recover before you sign a payment."
          : "You can still view payment details and prepare a payment. Some status updates may be delayed.";

  const toneClasses = writesUnavailable || summary.backend === "unavailable"
    ? "border-danger/40 bg-danger-soft"
    : "border-warning/50 bg-warning-soft";

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="service-status-banner"
      data-severity={
        writesUnavailable || summary.backend === "unavailable"
          ? "outage"
          : "degraded"
      }
      className={`rounded-2xl border p-4 sm:p-5 text-foreground shadow-sm ${toneClasses} ${className}`}
    >
      <div className="flex items-start gap-3">
        <AlertTriangle
          aria-hidden="true"
          className="mt-0.5 h-5 w-5 shrink-0 text-warning"
        />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-bold text-foreground sm:text-base">
              {title}
            </h2>
            <span className="inline-flex items-center rounded-full border border-border-strong bg-card px-2 py-0.5 text-[11px] font-semibold text-foreground">
              {readOnlyLabel}
            </span>
            <span className="inline-flex items-center rounded-full border border-border-strong bg-card px-2 py-0.5 text-[11px] font-semibold text-foreground">
              {writeLabel}
            </span>
          </div>

          <p className="text-sm text-foreground">{guidance}</p>

          {issues.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
              {issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}

          <p className="text-xs text-foreground">
            Horizon: {statusText(summary.horizon)} · Soroban RPC:{" "}
            {statusText(summary.sorobanRpc)} · Event indexer:{" "}
            {statusText(summary.indexer)}
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setDismissedSignature(signature);
            writeDismissedSignature(signature);
          }}
          aria-label="Dismiss service status notice"
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border-strong bg-card px-2.5 py-1.5 text-xs font-semibold text-foreground hover:bg-surface-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-safe:transition-colors motion-reduce:transition-none"
        >
          <X aria-hidden="true" className="h-4 w-4" />
          <span className="sr-only sm:not-sr-only">Dismiss</span>
        </button>
      </div>
    </div>
  );
}

"use client";

import { useState } from "react";
import {
  buildVerificationSnippet,
  formatCountdown,
  getQuarantineView,
  getRotationOverlap,
  SECRET_ENV_VAR,
  SNIPPET_LANGUAGES,
  WEBHOOK_DELIVERY_HEADERS,
  type RedeliveryFeedback,
  type SnippetLanguage,
} from "@/lib/webhookInspector";

export interface InspectedDelivery {
  eventId: string;
  eventType: string;
  status: string;
  createdAt: string;
  lastError?: string;
}

export interface InspectedDeliveryDetail {
  dlqReason?: string;
  lastReplayAt?: string;
  replayCount?: number;
}

export interface DeliveryInspectorSectionsProps {
  delivery: InspectedDelivery;
  detail?: InspectedDeliveryDetail | null;
  /** Pinned API version of the webhook endpoint. */
  apiVersion: string;
  /** Previous-secret expiry from the webhook, when a rotation overlap is active. */
  previousSecretExpiresAt?: string | null;
  /** Current time in ms. Passed in so countdowns can be tested and ticked by the parent. */
  now: number;
  feedback: RedeliveryFeedback | null;
  redeliverBusy: boolean;
  onRedeliver: () => void;
}

const feedbackClasses: Record<RedeliveryFeedback["kind"], string> = {
  queued: "border-emerald-400/50 bg-emerald-500/10 text-emerald-300",
  "already-delivered": "border-sky-400/50 bg-sky-500/10 text-sky-300",
  cooldown: "border-amber-400/50 bg-amber-500/10 text-amber-300",
  error: "border-red-400/50 bg-red-500/10 text-red-300",
};

export function DeliveryInspectorSections({
  delivery,
  detail,
  apiVersion,
  previousSecretExpiresAt,
  now,
  feedback,
  redeliverBusy,
  onRedeliver,
}: DeliveryInspectorSectionsProps) {
  const [language, setLanguage] = useState<SnippetLanguage>("node");
  const [copied, setCopied] = useState(false);

  const quarantine = getQuarantineView({
    status: delivery.status,
    dlqReason: detail?.dlqReason,
    lastError: delivery.lastError,
    lastReplayAt: detail?.lastReplayAt,
    now,
  });
  const rotation = getRotationOverlap(previousSecretExpiresAt, now);
  const snippet = buildVerificationSnippet(language, { apiVersion });

  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked: the snippet remains selectable on screen.
    }
  };

  return (
    <>
      {/* Quarantine (INV-16) */}
      <section
        aria-labelledby="quarantine-heading"
        className="rounded-2xl border border-border bg-surface p-5 space-y-3"
      >
        <h3 id="quarantine-heading" className="text-xs font-bold uppercase tracking-wider text-subtle">
          Quarantine status
        </h3>
        {quarantine.quarantined ? (
          <>
            <p className="inline-flex items-center gap-2 rounded-full border border-red-400/50 bg-red-500/10 px-2.5 py-0.5 text-xs font-semibold text-red-300">
              Quarantined · INV-16
            </p>
            <p className="text-sm text-foreground break-words" data-testid="quarantine-reason">
              Reason: {quarantine.reason}
            </p>
            <p className="text-xs text-muted" data-testid="redeliver-status">
              {quarantine.redeliverable
                ? "Unlocked: you can redeliver this event now."
                : `Locked: redelivery unlocks in ${formatCountdown(quarantine.cooldownRemainingSec)}.`}
            </p>
          </>
        ) : (
          <p className="text-sm text-muted">This delivery is not quarantined.</p>
        )}
      </section>

      {/* Redelivery feedback and cooldown */}
      <section
        aria-labelledby="redelivery-heading"
        className="rounded-2xl border border-border bg-surface p-5 space-y-3"
      >
        <h3 id="redelivery-heading" className="text-xs font-bold uppercase tracking-wider text-subtle">
          Redelivery
        </h3>
        <button
          type="button"
          onClick={onRedeliver}
          disabled={redeliverBusy || !quarantine.redeliverable}
          className="rounded-xl border border-border-strong px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-surface disabled:opacity-50"
        >
          {redeliverBusy ? "Redelivering…" : "Redeliver now"}
        </button>
        {feedback && (
          <p
            role="status"
            aria-live="polite"
            data-testid="redelivery-feedback"
            className={`rounded-xl border p-3 text-sm ${feedbackClasses[feedback.kind]}`}
          >
            {feedback.message}
          </p>
        )}
        {quarantine.cooldownRemainingSec > 0 && (
          <p className="text-xs font-mono text-warning" data-testid="cooldown-countdown">
            Cooldown: {formatCountdown(quarantine.cooldownRemainingSec)} remaining
          </p>
        )}
        {(detail?.replayCount ?? 0) > 0 && (
          <p className="text-xs text-muted">Manual replays so far: {detail?.replayCount}</p>
        )}
      </section>

      {/* Delivery headers */}
      <section
        aria-labelledby="headers-heading"
        className="rounded-2xl border border-border bg-surface p-5 space-y-3"
      >
        <h3 id="headers-heading" className="text-xs font-bold uppercase tracking-wider text-subtle">
          Delivery headers
        </h3>
        <dl className="space-y-2 text-xs font-mono">
          <div className="flex flex-col gap-0.5">
            <dt className="text-subtle">{WEBHOOK_DELIVERY_HEADERS.deliveryId}</dt>
            <dd className="break-all text-foreground">{delivery.eventId}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-subtle">{WEBHOOK_DELIVERY_HEADERS.signature}</dt>
            <dd className="text-muted">sha256=•••••••• (redacted)</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-subtle">{WEBHOOK_DELIVERY_HEADERS.apiVersion}</dt>
            <dd className="text-foreground" data-testid="api-version">{apiVersion}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-subtle">{WEBHOOK_DELIVERY_HEADERS.timestamp}</dt>
            <dd className="text-foreground">{delivery.createdAt}</dd>
          </div>
        </dl>
      </section>

      {/* Secret rotation overlap (INV-20) */}
      <section
        aria-labelledby="rotation-heading"
        className="rounded-2xl border border-border bg-surface p-5 space-y-2"
      >
        <h3 id="rotation-heading" className="text-xs font-bold uppercase tracking-wider text-subtle">
          Secret rotation
        </h3>
        {rotation.active ? (
          <p className="text-sm text-foreground" data-testid="rotation-countdown">
            Previous secret accepted until <span className="font-mono">{rotation.expiresAt}</span>{" "}
            ({formatCountdown(rotation.remainingSec)} left)
          </p>
        ) : (
          <p className="text-sm text-muted">No rotation overlap window is active.</p>
        )}
        <p className="text-xs text-subtle">The previous secret is never displayed.</p>
      </section>

      {/* Verification snippets */}
      <section
        aria-labelledby="snippet-heading"
        className="rounded-2xl border border-border bg-surface p-5 space-y-3"
      >
        <h3 id="snippet-heading" className="text-xs font-bold uppercase tracking-wider text-subtle">
          Verify signature
        </h3>
        <div role="tablist" aria-label="Snippet language" className="flex gap-2">
          {SNIPPET_LANGUAGES.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={language === option.value}
              onClick={() => setLanguage(option.value)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-semibold ${
                language === option.value ? "border-brand text-brand" : "border-border-strong text-muted"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-subtle">
          Set <code className="font-mono">{SECRET_ENV_VAR}</code> in your environment. The snippet
          never contains the secret.
        </p>
        <pre
          data-testid="verification-snippet"
          className="max-h-64 overflow-auto rounded-xl bg-background p-4 font-mono text-xs text-muted"
        >
          {snippet}
        </pre>
        <button
          type="button"
          onClick={copySnippet}
          className="rounded-xl border border-border-strong px-3 py-1.5 text-xs font-semibold text-foreground"
        >
          {copied ? "Copied" : "Copy snippet"}
        </button>
      </section>
    </>
  );
}

/**
 * Pure helpers for the webhook delivery inspector on `/webhooks`.
 *
 * Nothing here reads or stores a secret. Snippets use placeholders, and
 * rotation state only carries the previous secret's expiry time.
 */

/** Headers QuickEx sends with every webhook delivery. */
export const WEBHOOK_DELIVERY_HEADERS = {
  deliveryId: "X-QuickEx-Delivery-ID",
  signature: "X-QuickEx-Signature",
  apiVersion: "X-QuickEx-API-Version",
  timestamp: "X-QuickEx-Timestamp",
} as const;

/** Default per-event replay cooldown on the backend (WEBHOOK_REPLAY_EVENT_COOLDOWN_MS). */
export const REDELIVERY_COOLDOWN_MS = 30_000;

/** Backend default API version (DEFAULT_WEBHOOK_API_VERSION). Used when a webhook has no pinned version. */
export const DEFAULT_WEBHOOK_API_VERSION_LABEL = "v1";

/** Backend idempotency code when the event was already delivered. */
export const REPLAY_ALREADY_DELIVERED_CODE = "OPERATOR_REPLAY_ALREADY_DELIVERED";

// ── Quarantine (INV-16) ─────────────────────────────────────────────────────

export interface QuarantineView {
  quarantined: boolean;
  /** The stored quarantine reason, with a fallback so the badge is never empty. */
  reason: string;
  /** Redelivery is possible once the replay cooldown has passed. */
  redeliverable: boolean;
  cooldownRemainingSec: number;
}

const QUARANTINE_STATUSES = new Set(["dlq", "quarantined", "quarantine"]);

/**
 * Quarantine state for one delivery. A delivery counts as quarantined when its
 * status is a terminal quarantine status. It can be redelivered only after the
 * cooldown from its last manual replay has passed.
 */
export const getQuarantineView = (input: {
  status: string;
  dlqReason?: string | null;
  lastError?: string | null;
  lastReplayAt?: string | null;
  now: number;
  cooldownMs?: number;
}): QuarantineView => {
  const quarantined = QUARANTINE_STATUSES.has(input.status.toLowerCase());
  const cooldownRemainingSec = redeliveryCooldownRemainingSec({
    lastReplayAt: input.lastReplayAt,
    now: input.now,
    cooldownMs: input.cooldownMs,
  });
  return {
    quarantined,
    reason: input.dlqReason || input.lastError || "No quarantine reason recorded",
    redeliverable: quarantined && cooldownRemainingSec === 0,
    cooldownRemainingSec,
  };
};

// ── Redelivery cooldown ─────────────────────────────────────────────────────

/** Seconds left before the event can be replayed again. Zero when it can. */
export const redeliveryCooldownRemainingSec = (input: {
  lastReplayAt?: string | null;
  now: number;
  cooldownMs?: number;
}): number => {
  if (!input.lastReplayAt) return 0;
  const last = Date.parse(input.lastReplayAt);
  if (Number.isNaN(last)) return 0;
  const cooldown = input.cooldownMs ?? REDELIVERY_COOLDOWN_MS;
  const remainingMs = last + cooldown - input.now;
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
};

/** Feedback shown after a redelivery attempt. */
export type RedeliveryFeedback =
  | { kind: "queued"; message: string }
  | { kind: "already-delivered"; message: string }
  | { kind: "cooldown"; seconds: number; message: string }
  | { kind: "error"; message: string };

/**
 * Turns a redelivery error message into user feedback. The backend's
 * idempotency code and cooldown message are recognised. Other errors pass
 * through as plain text.
 */
export const redeliveryFeedbackFromError = (message: string): RedeliveryFeedback => {
  if (message.includes(REPLAY_ALREADY_DELIVERED_CODE)) {
    return {
      kind: "already-delivered",
      message: "This event was already delivered successfully. No redelivery was sent.",
    };
  }
  const cooldown = /retry after (\d+) seconds?/i.exec(message);
  if (cooldown) {
    const seconds = Number(cooldown[1]);
    return {
      kind: "cooldown",
      seconds,
      message: `Replay cooldown active. You can redeliver in ${formatCountdown(seconds)}.`,
    };
  }
  return { kind: "error", message };
};

/** `65` becomes `1m 05s`, `9` becomes `9s`. */
export const formatCountdown = (totalSeconds: number): string => {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
};

// ── Secret rotation overlap (INV-20) ────────────────────────────────────────

export interface RotationOverlapView {
  active: boolean;
  /** Formatted expiry instant (UTC ISO string), or null when there is no overlap. */
  expiresAt: string | null;
  remainingSec: number;
}

/**
 * Previous-secret grace window after a rotation. Only the expiry time is
 * exposed. The previous secret is never shown.
 */
export const getRotationOverlap = (
  previousSecretExpiresAt: string | null | undefined,
  now: number,
): RotationOverlapView => {
  if (!previousSecretExpiresAt) {
    return { active: false, expiresAt: null, remainingSec: 0 };
  }
  const expiry = Date.parse(previousSecretExpiresAt);
  if (Number.isNaN(expiry) || expiry <= now) {
    return { active: false, expiresAt: previousSecretExpiresAt, remainingSec: 0 };
  }
  return {
    active: true,
    expiresAt: new Date(expiry).toISOString(),
    remainingSec: Math.ceil((expiry - now) / 1000),
  };
};

// ── Verification snippets ───────────────────────────────────────────────────

export type SnippetLanguage = "node" | "python" | "go";

export const SNIPPET_LANGUAGES: { value: SnippetLanguage; label: string }[] = [
  { value: "node", label: "Node.js" },
  { value: "python", label: "Python" },
  { value: "go", label: "Go" },
];

/** Environment variable the snippets read the secret from. Never a literal value. */
export const SECRET_ENV_VAR = "QUICKEX_WEBHOOK_SECRET";

/**
 * HMAC-SHA256 verification snippet pre-filled with the pinned API version.
 * The secret is always read from an environment variable placeholder, so the
 * raw secret never appears in the snippet.
 */
export const buildVerificationSnippet = (
  language: SnippetLanguage,
  options: { apiVersion: string },
): string => {
  const version = options.apiVersion.replace(/[^a-zA-Z0-9.-]/g, "") || "v1";
  const sig = WEBHOOK_DELIVERY_HEADERS.signature;
  const ts = WEBHOOK_DELIVERY_HEADERS.timestamp;
  const ver = WEBHOOK_DELIVERY_HEADERS.apiVersion;

  switch (language) {
    case "node":
      return [
        `// Verify a QuickEx webhook delivery (pinned API ${version})`,
        `import crypto from "node:crypto";`,
        ``,
        `export function verifyQuickExWebhook(rawBody, headers) {`,
        `  if (headers["${ver.toLowerCase()}"] !== "${version}") return false;`,
        `  const timestamp = headers["${ts.toLowerCase()}"];`,
        `  const received = headers["${sig.toLowerCase()}"] ?? "";`,
        `  const secret = process.env.${SECRET_ENV_VAR};`,
        `  const digest = crypto`,
        `    .createHmac("sha256", secret)`,
        `    .update(\`\${timestamp}.\${rawBody}\`)`,
        `    .digest("hex");`,
        `  const expected = Buffer.from(\`sha256=\${digest}\`);`,
        `  const actual = Buffer.from(received);`,
        `  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);`,
        `}`,
      ].join("\n");
    case "python":
      return [
        `# Verify a QuickEx webhook delivery (pinned API ${version})`,
        `import hashlib`,
        `import hmac`,
        `import os`,
        ``,
        `def verify_quickex_webhook(raw_body: bytes, headers: dict) -> bool:`,
        `    if headers.get("${ver}") != "${version}":`,
        `        return False`,
        `    timestamp = headers.get("${ts}", "")`,
        `    received = headers.get("${sig}", "")`,
        `    secret = os.environ["${SECRET_ENV_VAR}"].encode()`,
        `    message = timestamp.encode() + b"." + raw_body`,
        `    digest = hmac.new(secret, message, hashlib.sha256).hexdigest()`,
        `    return hmac.compare_digest(f"sha256={digest}", received)`,
      ].join("\n");
    case "go":
      return [
        `// Verify a QuickEx webhook delivery (pinned API ${version})`,
        `package webhook`,
        ``,
        `import (`,
        `\t"crypto/hmac"`,
        `\t"crypto/sha256"`,
        `\t"encoding/hex"`,
        `\t"os"`,
        `)`,
        ``,
        `func Verify(rawBody []byte, timestamp, received, apiVersion string) bool {`,
        `\tif apiVersion != "${version}" {`,
        `\t\treturn false`,
        `\t}`,
        `\tmac := hmac.New(sha256.New, []byte(os.Getenv("${SECRET_ENV_VAR}")))`,
        `\tmac.Write([]byte(timestamp + "." + string(rawBody)))`,
        `\texpected := "sha256=" + hex.EncodeToString(mac.Sum(nil))`,
        `\treturn hmac.Equal([]byte(expected), []byte(received))`,
        `}`,
      ].join("\n");
  }
};

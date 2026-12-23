/**
 * Webhook payload redaction.
 *
 * Webhook delivery is the one place where QuickEx data leaves the trust
 * boundary, and the delivery log keeps a copy of both what was sent and what
 * came back. Two rules follow from that and are enforced here:
 *
 *  1. Secrets and credential material (signing secrets, bearer tokens,
 *     mnemonics, private keys) never leave the backend, at any nesting depth.
 *  2. Personal data is minimised: a Stellar account is truncated to a short,
 *     non-reversible prefix, because the full account is already the routing
 *     key and is never needed for diagnosis.
 *
 * Redaction is applied on the way out (envelope data) and on the way into the
 * delivery log (response bodies), so the persisted record is safe to expose via
 * the delivery-status API to the owning tenant.
 */

/** Replacement marker written in place of a redacted value. */
export const REDACTED = "[REDACTED]";

/**
 * Keys whose values are always removed, matched case-insensitively and after
 * stripping non-alphanumerics (`signing_secret` and `signingSecret` collide).
 *
 * The list holds both whole keys and fragments. A fragment match is what catches
 * compound names such as `signing_secret`, `webhook_api_key` or
 * `x_amz_security_token` that no fixed list would enumerate — a secret that
 * slips through here leaves the trust boundary, so the matcher is deliberately
 * biased toward over-redaction.
 */
const SECRET_KEY_FRAGMENTS: readonly string[] = [
  "secret",
  "apikey",
  "apitoken",
  "authorization",
  "accesstoken",
  "refreshtoken",
  "password",
  "passphrase",
  "privatekey",
  "mnemonic",
  "seed",
  "signature",
  "cookie",
  "credential",
];

/**
 * Whole keys that are secret but contain none of the fragments above, so they
 * need an explicit entry.
 */
const SECRET_KEY_EXACT: readonly string[] = ["token", "bearer"];


/** Keys holding account identifiers that are truncated rather than removed. */
const ACCOUNT_KEYS: readonly string[] = [
  "publickey",
  "recipientpublickey",
  "sender",
  "owner",
  "destination",
  "from",
  "to",
  "account",
  "wallet",
];

/** Longest full account prefix kept in a redacted value. */
export const ACCOUNT_PREFIX_LENGTH = 8;

const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING_LENGTH = 512;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSecretKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SECRET_KEY_EXACT.includes(normalized)) return true;
  return SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

export function isAccountKey(key: string): boolean {
  return ACCOUNT_KEYS.includes(normalizeKey(key));
}

/**
 * Truncate an account identifier to its leading characters.
 *
 * The suffix is dropped entirely rather than masked, so the result cannot be
 * used to reconstruct the account.
 */
export function redactAccount(value: string): string {
  if (value.length <= ACCOUNT_PREFIX_LENGTH) return value;
  return `${value.slice(0, ACCOUNT_PREFIX_LENGTH)}…`;
}

function redactString(value: string): string {
  if (value.length <= MAX_STRING_LENGTH) return value;
  return `${value.slice(0, MAX_STRING_LENGTH)}…[truncated]`;
}

function redactValue(
  key: string,
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "bigint") return value.toString();

  if (typeof value === "string") {
    return isAccountKey(key) ? redactAccount(value) : redactString(value);
  }

  if (typeof value === "number" || typeof value === "boolean") return value;

  if (value instanceof Date) return value.toISOString();

  if (typeof value === "object") {
    if (seen.has(value as object)) return "[CIRCULAR]";
    if (depth >= MAX_DEPTH) return "[TRUNCATED]";
    seen.add(value as object);
    const result = redactObject(
      value as Record<string, unknown>,
      depth + 1,
      seen,
    );
    seen.delete(value as object);
    return result;
  }

  return "[UNSUPPORTED]";
}

function redactObject(
  value: Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};

  for (const [key, entry] of Object.entries(value)) {
    if (isSecretKey(key)) {
      output[key] = REDACTED;
      continue;
    }
    output[key] = redactValue(key, entry, depth, seen);
  }

  return output;
}

/**
 * Redact a webhook payload object. Non-object input returns `{}` so a malformed
 * event can never pass through unredacted.
 */
export function redactWebhookPayload(
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};

  // Seed `seen` with the root so a payload that references itself is detected on
  // the first hop rather than one level down.
  const seen = new WeakSet<object>([payload]);
  return redactObject(payload, 0, seen);
}

/** Redact an array payload, capping the number of retained elements. */
export function redactWebhookPayloadArray(
  payload: readonly unknown[],
): unknown[] {
  return payload
    .slice(0, MAX_ARRAY_ITEMS)
    .map((entry) => redactValue("", entry, 0, new WeakSet<object>()));
}

/** Maximum persisted response body size, in UTF-8 bytes (INV-19). */
export const RESPONSE_BODY_MAX_BYTES = 2048;

const TRUNCATION_SUFFIX = "…[truncated]";

/**
 * Value-shaped credential patterns. These match secrets by what they look like
 * rather than by the key they sit under, so they catch secrets echoed back in
 * error text, headers or free-form bodies.
 */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  // JSON Web Tokens (header.payload.signature, base64url, header starts with eyJ).
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  // Webhook signing secrets.
  /whsec_[A-Za-z0-9+/=_-]+/g,
  // Bearer tokens, in headers or prose.
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  // X-API-Key header or key/value echoes.
  /\bX-API-Key\b\s*[:=]\s*[^\s,;"'}\]]+/gi,
  // Stellar secret seeds: S followed by 55 base32 characters.
  /S[A-Z2-7]{55}/g,
  // 12- and 24-word mnemonics (lowercase words). Deliberately biased toward
  // over-redaction: a leaked seed phrase is unrecoverable once stored.
  /\b(?:[a-z]{3,8} ){11}[a-z]{3,8}\b/g,
  /\b(?:[a-z]{3,8} ){23}[a-z]{3,8}\b/g,
];

/** Stellar public keys: G followed by 55 base32 characters. */
const STELLAR_PUBLIC_KEY_PATTERN = /G[A-Z2-7]{55}/g;

/**
 * Remove credential-shaped values from free-form text.
 *
 * Runs to a fixed point so that a replacement which exposes a new match (for
 * example, text joined across a removed token) is also removed.
 */
export function scrubSecretValues(text: string): string {
  let current = text;
  for (let pass = 0; pass < 5; pass += 1) {
    let next = current;
    for (const pattern of SECRET_VALUE_PATTERNS) {
      next = next.replace(pattern, REDACTED);
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * Truncate full Stellar public keys to `GXXXX...XXXX` for log output. Routing
 * must keep using the full key; this is for display only.
 */
export function truncateStellarPublicKeys(text: string): string {
  return text.replace(
    STELLAR_PUBLIC_KEY_PATTERN,
    (key) => `${key.slice(0, 4)}...${key.slice(-4)}`,
  );
}

/** Sanitize a string before it is written to any log line. */
export function sanitizeLogText(text: string): string {
  return truncateStellarPublicKeys(scrubSecretValues(text));
}

/**
 * Cap a string at `maxBytes` UTF-8 bytes without splitting a multi-byte
 * character. The truncation marker counts towards the limit.
 */
export function capUtf8Bytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;

  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, "utf8");
  let end = Math.max(0, maxBytes - suffixBytes);
  // Step back over UTF-8 continuation bytes (10xxxxxx) to a character boundary.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return `${buffer.subarray(0, end).toString("utf8")}${TRUNCATION_SUFFIX}`;
}

/**
 * Recursively sanitize arbitrary JSON-like data, including raw strings.
 *
 * Secret-keyed fields are removed, credential-shaped strings are scrubbed at
 * any depth, and beyond the depth limit the subtree is replaced wholesale, so
 * nothing below the limit can survive.
 */
export function sanitizeDeep(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubSecretValues(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return "[UNSUPPORTED]";
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";

  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((entry) => sanitizeDeep(entry, depth + 1));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = isSecretKey(key)
      ? REDACTED
      : sanitizeDeep(entry, depth + 1);
  }
  return output;
}

/**
 * Redact an endpoint response body before it is persisted in the delivery log.
 *
 * Structured secrets are removed by key, credential-shaped values are scrubbed
 * by pattern, and the result is capped at `maxBytes` UTF-8 bytes after
 * redaction, so the stored record stays small and never retains a secret
 * echoed back by the endpoint.
 */
export function redactResponseBody(
  body: string | null | undefined,
  maxBytes: number = RESPONSE_BODY_MAX_BYTES,
): string | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body !== "string") return undefined;
  if (body.trim().length === 0) return undefined;

  const withoutSecrets = scrubSecretValues(stripSecretValues(body));
  return capUtf8Bytes(withoutSecrets, maxBytes);
}

/**
 * Best-effort removal of `secret`-shaped JSON fields from a free-form body.
 *
 * Endpoint bodies are not under QuickEx control, so this is a regex sweep over
 * the persisted copy rather than a structural parse. It targets the quoted-key
 * forms (`"api_key":"..."`) that endpoints actually echo; anything it cannot
 * match is caught by value-pattern scrubbing and the byte cap.
 */
function stripSecretValues(body: string): string {
  return body.replace(
    /("(?:[A-Za-z0-9_-]*(?:secret|token|password|passphrase|api[_-]?key|authorization|mnemonic|private[_-]?key)[A-Za-z0-9_-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    '$1"[REDACTED]"',
  );
}

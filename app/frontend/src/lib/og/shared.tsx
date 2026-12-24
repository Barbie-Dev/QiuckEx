/**
 * Shared, edge-safe helpers for the /api/og/* image routes.
 *
 * - Strict allowlist parsing of query parameters (length-bounded, no raw
 *   pass-through). Invalid values are dropped, never echoed.
 * - A single cache policy for every OG response, including fallbacks.
 * - A generic QuickEx card used whenever input is missing or malformed, so
 *   crawlers always receive an image instead of a 500 or a redirect.
 *
 * No external fetches happen here. Avatars and logos are never loaded, so
 * there is no SSRF surface. If one is added later, it must be validated
 * against an explicit CDN origin allowlist before it is fetched.
 */

import type { CSSProperties } from "react";

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

/** Cache policy required for all OG image responses (fallbacks included). */
export const OG_CACHE_CONTROL =
  "public, s-maxage=300, stale-while-revalidate=3600";

// Brand palette
export const OG_BG = "#0a0a0a";
export const OG_ACCENT = "#6366f1";
export const OG_TEXT_PRIMARY = "#ffffff";
export const OG_TEXT_SECONDARY = "#a3a3a3";
export const OG_CARD_BG = "rgba(255,255,255,0.04)";
export const OG_CARD_BORDER = "rgba(255,255,255,0.08)";

/** Raw query values longer than this are rejected outright. */
const MAX_RAW_LENGTH = 256;

const USERNAME_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const ASSET_RE = /^[A-Z0-9]{1,12}$/;
const AMOUNT_RE = /^\d{1,12}(\.\d{1,7})?$/;
// Stellar text memos are limited to 28 bytes. Validated here, never rendered,
// since memos can contain personal details.
const MEMO_RE = /^[A-Za-z0-9 _.,!#@:/-]{1,28}$/;

export const OG_PAYMENT_STATES = [
  "ACTIVE",
  "EXPIRED",
  "PAID",
  "REFUNDED",
  "DRAFT",
  "UNKNOWN",
] as const;
export type OgPaymentState = (typeof OG_PAYMENT_STATES)[number];

export type ParsedOgParams = {
  /** Null when absent or invalid. Callers should fall back to the generic card. */
  username: string | null;
  /** Normalized display amount, or null when absent or invalid. */
  amount: string | null;
  asset: string;
  state: OgPaymentState;
  /** True when a memo was supplied and passed validation. Never rendered. */
  memoValid: boolean;
};

function clean(raw: string | null): string | null {
  if (raw === null) return null;
  if (raw.length === 0 || raw.length > MAX_RAW_LENGTH) return null;
  return raw.trim();
}

export function parseOgParams(searchParams: URLSearchParams): ParsedOgParams {
  const rawUsername = clean(searchParams.get("username"));
  const rawAmount = clean(searchParams.get("amount"));
  const rawAsset = clean(searchParams.get("asset"));
  const rawState = searchParams.get("state");
  const rawMemo = clean(searchParams.get("memo"));

  // Validated for contract completeness. Not rendered (see MEMO_RE note).
  const memoValid = rawMemo !== null && MEMO_RE.test(rawMemo);

  let amount: string | null = null;
  if (rawAmount !== null && AMOUNT_RE.test(rawAmount)) {
    const n = Number(rawAmount);
    if (Number.isFinite(n)) {
      amount = n.toLocaleString("en-US", { maximumFractionDigits: 7 });
    }
  }

  const upperAsset = rawAsset?.toUpperCase() ?? null;
  const asset = upperAsset !== null && ASSET_RE.test(upperAsset) ? upperAsset : "XLM";

  const state = (OG_PAYMENT_STATES as readonly string[]).includes(rawState ?? "")
    ? (rawState as OgPaymentState)
    : "UNKNOWN";

  return {
    username: rawUsername !== null && USERNAME_RE.test(rawUsername) ? rawUsername : null,
    amount,
    asset,
    state,
    memoValid,
  };
}

export function stateBadgeColor(state: OgPaymentState): string {
  switch (state) {
    case "ACTIVE":
    case "DRAFT":
      return "#22c55e";
    case "PAID":
      return "#6366f1";
    case "EXPIRED":
      return "#f59e0b";
    case "REFUNDED":
      return "#64748b";
    default:
      return "#6b7280";
  }
}

export function stateLabel(state: OgPaymentState): string {
  const labels: Record<OgPaymentState, string> = {
    ACTIVE: "Active",
    DRAFT: "Pending",
    PAID: "Paid",
    EXPIRED: "Expired",
    REFUNDED: "Refunded",
    UNKNOWN: "Unavailable",
  };
  return labels[state];
}

export function ogImageHeaders(base: Headers): Headers {
  const headers = new Headers(base);
  headers.set("Cache-Control", OG_CACHE_CONTROL);
  return headers;
}

/**
 * Generic QuickEx card. It shows no username, amount, wallet address or
 * other profile metadata, so it is safe for private, missing, or malformed
 * input and for backend 404/503 responses.
 */
export function GenericOgCard() {
  const base: CSSProperties = {
    width: OG_WIDTH,
    height: OG_HEIGHT,
    background: OG_BG,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "sans-serif",
    position: "relative",
  };
  return (
    <div style={base}>
      <div
        style={{
          width: 80,
          height: 80,
          borderRadius: 20,
          background: OG_ACCENT,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 40,
          marginBottom: 32,
        }}
      >
        ⚡
      </div>
      <div style={{ fontSize: 64, fontWeight: 900, color: OG_TEXT_PRIMARY, marginBottom: 16 }}>
        QuickEx
      </div>
      <div style={{ fontSize: 28, color: OG_TEXT_SECONDARY, textAlign: "center", maxWidth: 700 }}>
        Privacy-focused payments on Stellar
      </div>
    </div>
  );
}

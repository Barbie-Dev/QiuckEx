/**
 * GET /api/og/payment-link
 * Dynamic Open Graph image for payment links.
 *
 * Query params (all strictly validated, see lib/og/shared.tsx):
 *   username  – QuickEx username (1–32 chars, [A-Za-z0-9_.-])
 *   amount    – numeric amount (up to 12 integer digits, 7 decimals)
 *   asset     – asset code (1–12 chars, A–Z 0–9, default: XLM)
 *   state     – ACTIVE | EXPIRED | PAID | REFUNDED | DRAFT | UNKNOWN
 *   memo      – validated but never rendered
 *
 * Missing or malformed input returns the generic QuickEx card (200), never
 * a 500 or a redirect. Cache-Control: public, s-maxage=300,
 * stale-while-revalidate=3600.
 */

import { ImageResponse } from "next/og";
import { NextRequest } from "next/server";
import {
  GenericOgCard,
  OG_ACCENT,
  OG_BG,
  OG_CARD_BG,
  OG_CARD_BORDER,
  OG_HEIGHT,
  OG_TEXT_PRIMARY,
  OG_TEXT_SECONDARY,
  OG_WIDTH,
  ogImageHeaders,
  parseOgParams,
  stateBadgeColor,
  stateLabel,
} from "@/lib/og/shared";

export const runtime = "edge";

function fallbackResponse(): Response {
  const image = new ImageResponse(<GenericOgCard />, {
    width: OG_WIDTH,
    height: OG_HEIGHT,
  });
  return new Response(image.body, {
    status: 200,
    headers: ogImageHeaders(image.headers),
  });
}

export async function GET(req: NextRequest) {
  const params = parseOgParams(req.nextUrl.searchParams);

  if (!params.username) {
    return fallbackResponse();
  }

  const { username, amount, asset, state } = params;
  const badgeColor = stateBadgeColor(state);
  const label = stateLabel(state);
  const isUnavailable = state === "EXPIRED" || state === "UNKNOWN";

  try {
    const image = new ImageResponse(
      (
        <div
          style={{
            width: OG_WIDTH,
            height: OG_HEIGHT,
            background: OG_BG,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            fontFamily: "sans-serif",
            position: "relative",
            padding: "0 80px",
          }}
        >
          {/* Background glow */}
          <div
            style={{
              position: "absolute",
              top: -80,
              right: -80,
              width: 500,
              height: 500,
              borderRadius: "50%",
              background: isUnavailable ? "#f59e0b" : OG_ACCENT,
              opacity: 0.06,
              filter: "blur(100px)",
            }}
          />
          {/* Bottom-left glow */}
          <div
            style={{
              position: "absolute",
              bottom: -60,
              left: -60,
              width: 400,
              height: 400,
              borderRadius: "50%",
              background: "#22c55e",
              opacity: 0.04,
              filter: "blur(80px)",
            }}
          />

          {/* Card */}
          <div
            style={{
              background: OG_CARD_BG,
              border: `1px solid ${OG_CARD_BORDER}`,
              borderRadius: 32,
              padding: "56px 72px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              width: "100%",
              maxWidth: 920,
            }}
          >
            {/* Brand */}
            <div
              style={{
                fontSize: 22,
                color: OG_TEXT_SECONDARY,
                marginBottom: 32,
                display: "flex",
                alignItems: "center",
                gap: 10,
              }}
            >
              <span style={{ color: OG_ACCENT }}>⚡</span> QuickEx
            </div>

            {/* State badge */}
            <div
              style={{
                background: `${badgeColor}22`,
                border: `1px solid ${badgeColor}55`,
                borderRadius: 100,
                padding: "6px 20px",
                fontSize: 18,
                color: badgeColor,
                fontWeight: 700,
                marginBottom: 28,
              }}
            >
              {label}
            </div>

            {/* Main content */}
            {isUnavailable ? (
              <div
                style={{
                  fontSize: 40,
                  fontWeight: 900,
                  color: OG_TEXT_PRIMARY,
                  textAlign: "center",
                }}
              >
                This payment link is {label.toLowerCase()}
              </div>
            ) : (
              <>
                {amount && (
                  <div
                    style={{
                      fontSize: 72,
                      fontWeight: 900,
                      color: OG_TEXT_PRIMARY,
                      letterSpacing: "-2px",
                      marginBottom: 8,
                    }}
                  >
                    {amount} <span style={{ color: OG_ACCENT }}>{asset}</span>
                  </div>
                )}
                <div style={{ fontSize: 32, color: OG_TEXT_SECONDARY, marginTop: 8 }}>
                  to{" "}
                  <span style={{ color: OG_TEXT_PRIMARY, fontWeight: 700 }}>
                    @{username}
                  </span>
                </div>
              </>
            )}

            {/* Footer */}
            <div style={{ marginTop: 40, fontSize: 18, color: OG_TEXT_SECONDARY }}>
              Powered by Stellar Network
            </div>
          </div>
        </div>
      ),
      { width: OG_WIDTH, height: OG_HEIGHT },
    );

    return new Response(image.body, {
      status: 200,
      headers: ogImageHeaders(image.headers),
    });
  } catch {
    return fallbackResponse();
  }
}

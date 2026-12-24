/**
 * GET /api/og/profile
 * Dynamic Open Graph image for user profile pages.
 *
 * Query params:
 *   username  – QuickEx username (1–32 chars, [A-Za-z0-9_.-])
 *
 * Missing or malformed usernames return the generic QuickEx card (200), never
 * a 500 or a redirect. The card shows only the username. It never includes a
 * wallet address, display name, or other profile metadata.
 * Cache-Control: public, s-maxage=300, stale-while-revalidate=3600.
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
  const { username } = parseOgParams(req.nextUrl.searchParams);

  if (!username) {
    return fallbackResponse();
  }

  const initial = username[0].toUpperCase();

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
          }}
        >
          {/* Top-left glow */}
          <div
            style={{
              position: "absolute",
              top: -80,
              left: -80,
              width: 500,
              height: 500,
              borderRadius: "50%",
              background: OG_ACCENT,
              opacity: 0.06,
              filter: "blur(100px)",
            }}
          />
          {/* Bottom-right glow */}
          <div
            style={{
              position: "absolute",
              bottom: -100,
              right: -100,
              width: 500,
              height: 500,
              borderRadius: "50%",
              background: OG_ACCENT,
              opacity: 0.07,
              filter: "blur(100px)",
            }}
          />

          {/* Avatar */}
          <div
            style={{
              width: 120,
              height: 120,
              borderRadius: "50%",
              background: `${OG_ACCENT}33`,
              border: `3px solid ${OG_ACCENT}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 56,
              fontWeight: 900,
              color: OG_ACCENT,
              marginBottom: 32,
            }}
          >
            {initial}
          </div>

          {/* Username */}
          <div
            style={{
              fontSize: 60,
              fontWeight: 900,
              color: OG_TEXT_PRIMARY,
              marginBottom: 16,
            }}
          >
            @{username}
          </div>

          {/* Sub-headline */}
          <div style={{ fontSize: 28, color: OG_TEXT_SECONDARY, marginBottom: 48 }}>
            Send a payment on Stellar
          </div>

          {/* Brand pill */}
          <div
            style={{
              background: OG_CARD_BG,
              border: `1px solid ${OG_CARD_BORDER}`,
              borderRadius: 100,
              padding: "10px 28px",
              fontSize: 20,
              color: OG_TEXT_SECONDARY,
              display: "flex",
              alignItems: "center",
              gap: 10,
            }}
          >
            <span style={{ color: OG_ACCENT }}>⚡</span> QuickEx · Stellar Network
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

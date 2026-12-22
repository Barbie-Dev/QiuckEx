import { NextRequest, NextResponse } from "next/server";

/**
 * Routes that handle payment links, wallet signing or privileged settings.
 * They must never be framed (clickjacking of wallet prompts) and must not
 * leak memo/query parameters through the Referer header.
 */
const SENSITIVE_ROUTE_PREFIXES = [
  "/pay",
  "/generator",
  "/settings",
  "/admin",
];

const PAYMENT_LINK_ROUTE_PATTERN = /^\/[^/]+\/[^/]+$/;

const WALLET_CONNECT_ORIGINS = [
  "https://relay.walletconnect.org",
  "https://relay.walletconnect.com",
  "wss://relay.walletconnect.org",
  "wss://relay.walletconnect.com",
];

const STELLAR_ORIGINS = [
  "https://horizon-testnet.stellar.org",
  "https://horizon.stellar.org",
  "https://soroban-testnet.stellar.org",
];

function toOrigin(value: string | undefined): string[] {
  if (!value) return [];
  try {
    return [new URL(value).origin];
  } catch {
    return [];
  }
}

/** Origins the browser may contact: the configured API plus Horizon/Soroban RPC and WalletConnect relay. */
function connectSrcOrigins(): string[] {
  const apiOrigins = toOrigin(process.env.NEXT_PUBLIC_QUICKEX_API_URL);
  return [
    "'self'",
    ...apiOrigins,
    ...STELLAR_ORIGINS,
    ...WALLET_CONNECT_ORIGINS,
  ];
}

function generateNonce(): string {
  // Edge-runtime compatible: base64 of 16 random bytes.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary);
}

/**
 * Builds a per-request nonce-based Content-Security-Policy.
 * `unsafe-eval` is only allowed outside production (needed by dev tooling / HMR).
 */
function buildCsp(nonce: string, isProduction: boolean): string {
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    // Next.js dev server relies on eval for hot reloading.
    ...(isProduction ? [] : ["'unsafe-eval'"]),
  ].join(" ");

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src ${connectSrcOrigins().join(" ")}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

const PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "interest-cohort=()",
].join(", ");

function isSensitiveRoute(pathname: string): boolean {
  if (
    SENSITIVE_ROUTE_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return true;
  }
  // Public payment-link routes: /[username]/[amount]
  return PAYMENT_LINK_ROUTE_PATTERN.test(pathname);
}

function applySecurityHeaders(
  headers: Headers,
  csp: string,
  pathname: string,
): void {
  headers.set("Content-Security-Policy", csp);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", isSensitiveRoute(pathname)
    ? "no-referrer"
    : "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", PERMISSIONS_POLICY);
}

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const isProduction = process.env.NODE_ENV === "production";
  const nonce = generateNonce();
  const csp = buildCsp(nonce, isProduction);

  // Expose the nonce to Next.js so its inline bootstrap scripts receive it.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  const correlationId = request.headers.get("x-correlation-id") ?? undefined;

  const baseResponse = NextResponse.next({
    request: { headers: requestHeaders },
  });
  applySecurityHeaders(baseResponse.headers, csp, pathname);
  baseResponse.headers.set("x-request-id", requestId);
  if (correlationId) {
    baseResponse.headers.set("x-correlation-id", correlationId);
  }

  if (request.method !== "GET") {
    return baseResponse;
  }

  const acceptHeader = request.headers.get("accept") ?? "";
  if (!acceptHeader.includes("text/html")) {
    return baseResponse;
  }

  const response = await fetch(request);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) {
    return baseResponse;
  }

  const html = await response.text();
  const payload = JSON.stringify({ requestId, correlationId });
  const injection = `<script nonce="${nonce}">window.__REQUEST_HEADERS__=${payload};</script>`;
  const body = html.includes("</head>")
    ? html.replace("</head>", `${injection}</head>`)
    : html.includes("<body>")
    ? html.replace("<body>", `<body>${injection}`)
    : `${injection}${html}`;

  const headers = new Headers(response.headers);
  applySecurityHeaders(headers, csp, pathname);
  headers.set("x-request-id", requestId);
  if (correlationId) {
    headers.set("x-correlation-id", correlationId);
  }
  // The body was rewritten, so upstream length/encoding metadata is stale.
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};

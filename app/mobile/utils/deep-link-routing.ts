import { parsePaymentLink } from './parse-payment-link';
import { IS_DEBUG_BUILD } from '../src/config/build';

const QUICKEX_HOSTS = ['quickex.to', 'www.quickex.to'];
const QUICKEX_SCHEME = 'quickex';

/**
 * Debug routes that expose internal state or allow arbitrary deep links to be
 * injected. They are only reachable in development/internal builds; in
 * production builds deep links targeting them are rejected.
 */
const DEBUG_ROUTES = new Set([
  '/deep-link-debug',
  '/notification-debug',
  '/qa-smoke-checklist',
  '/offline-queue-inspector',
]);

export interface DeepLinkRoute {
  pathname: string;
  params: Record<string, string>;
}

export type DeepLinkResolution =
  | { route: DeepLinkRoute }
  | { error: string; code?: ParseErrorCode | 'UNAUTHORIZED_PATH' | 'UNSUPPORTED_SCHEME' | 'PHISHING_SUSPECTED' }
  | { ignored: true };

function collectSearchParams(url: URL): Record<string, string> {
  const params: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    params[key] = value;
  });
  return params;
}

function splitSegments(pathname: string): string[] {
  return pathname.replace(/^\/+/, '').split('/').filter(Boolean);
}

export function parseTransactionDeepLink(
  raw: string,
): { id: string; params: Record<string, string> } | null {
  try {
    const url = new URL(raw);

    // Prevent path traversal or invalid host
    if (url.pathname.includes('..') || url.pathname.includes('%2e%2e')) {
      return null;
    }

    if (url.protocol === `${QUICKEX_SCHEME}:`) {
      // The WHATWG URL parser treats the first segment of a scheme URL as the
      // hostname (e.g. quickex://transaction/12345 -> hostname = 'transaction',
      // pathname = '/12345'). Combine the hostname with the pathname segments
      // so both the canonical form and the explicit-path form resolve.
      const segments = [
        ...(url.hostname ? [url.hostname] : []),
        ...splitSegments(url.pathname),
      ];
      if (segments.length >= 2 && segments[0] === 'transaction') {
        return { id: segments[1], params: collectSearchParams(url) };
      }
    }

    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      QUICKEX_HOSTS.includes(url.hostname)
    ) {
      const segments = splitSegments(url.pathname);
      if (segments.length >= 2 && segments[0] === 'transaction') {
        return { id: segments[1], params: collectSearchParams(url) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function isQuickExLink(lint: string): boolean {
  try {
    const url = new URL(link);
    return (
      url.protocol === `${QUICKEX_SCHEME}:` ||
      ((url.protocol === 'https:' || url.protocol === 'http:') &&
        QUICKEX_HOSTS.includes(url.hostname))
    );
  } catch {
    return false;
  }
}

function looksLikePaymentLink(raw: string): boolean {
  try {
    const url = new URL(raw);

    if (url.protocol === `${QUICKEX_SCHEME}:`) {
      const segments = [
        ...(url.hostname ? [url.hostname] : []),
        ...splitSegments(url.pathname),
      ];
      return segments.length === 0 || segments[0] !== 'transaction';
    }

    if ((url.protocol === 'https:' || url.protocol === 'http:') && QUICKEX_HOSTS.includes(url.hostname)) {
      const segments = splitSegments(url.pathname);
      return segments.length === 0 || segments[0] !== 'transaction';
    }

    return false;
  } catch {
    return false;
  }
}

export function resolveDeepLink(raw: string): DeepLinkResolution {
  const startTime = Date.now();
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ignored: true };
  }

  // Reject deep links targeting debug routes in production builds. Debug
  // routes are not registered there, so they must never be routable.
  if (!IS_DEBUG_BUILD) {
    try {
      const url = new URL(trimmed);
      const segments = splitSegments(url.pathname);
      const firstSegment = segments[0] ? `/${segments[0]}` : '';
      // The scheme form (quickex://deep-link-debug) puts the route in the host.
      const hostSegment = url.hostname ? `/${url.hostname}` : '';
      if (DEBUG_ROUTES.has(firstSegment) || DEBUG_ROUTES.has(hostSegment)) {
        return { error: 'Unsupported or expired QuickEx link.' };
      }
    } catch {
      // fall through to normal resolution
    }
  }

  const paymentResult = parsePaymentLink(trimmed);
  if (paymentResult.valid) {
    const latencyMs = Date.now() - startTime;
    logResolutionMetric({
      event: 'deep_link_resolution',
      success: true,
      pathname: '/payment-confirmation',
      latencyMs,
    });

    return {
      route: {
        pathname: '/payment-confirmation',
        params: {
          username: paymentResult.data.username,
          amount: paymentResult.data.amount,
          asset: paymentResult.data.asset,
          ...(paymentResult.data.memo ? { memo: paymentResult.data.memo } : {}),
          privacy: String(paymentResult.data.privacy),
          ...(paymentResult.data.expires ? { expires: String(paymentResult.data.expires) } : {}),
          ...(paymentResult.data.nonce ? { nonce: paymentResult.data.nonce } : {}),
        },
      },
    };
  }

  const transactionResult = parseTransactionDeepLink(trimmed);
  if (transactionResult) {
    const latencyMs = Date.now() - startTime;
    logResolutionMetric({
      event: 'deep_link_resolution',
      success: true,
      pathname: '/transaction/[id]',
      latencyMs,
    });

    return {
      route: {
        pathname: '/transaction/[id]',
        params: {
          id: transactionResult.id,
          ...transactionResult.params,
        },
      },
    };
  }

  if (isQuickExLink(trimmed)) {
    const latencyMs = Date.now() - startTime;
    const isPayment = looksLikePaymentLink(trimmed);
    const errorCode = isPayment && !paymentResult.valid ? paymentResult.code : 'UNAUTHORIZED_PATH';
    const errorMessage = isPayment && !paymentResult.valid
      ? (paymentResult.code === 'INVALID_URL' ? 'Unsupported or expired QuickEx link.' : paymentResult.error)
      : 'Unsupported or expired QuickEx link.';

    logResolutionMetric({
      event: 'deep_link_resolution',
      success: false,
      errorCode,
      latencyMs,
    });

    if (errorMessage === 'Unsupported or expired QuickEx link.') {
      return { error: errorMessage };
    }

    return {
      error: errorMessage,
      code: errorCode,
    };
  }

  return { ignored: true };
}

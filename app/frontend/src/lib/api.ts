import { isAuthFailure, notifyAuthExpired } from "@/lib/auth-session";

/**
 * Backend origin for browser calls. Override in `.env.local`:
 * `NEXT_PUBLIC_QUICKEX_API_URL=https://api.example.com`
 */
export const getQuickexApiBase = (): string =>
  process.env.NEXT_PUBLIC_QUICKEX_API_URL?.replace(/\/$/, "") ||
  "http://localhost:4000";

/**
 * `fetch` wrapper that centrally detects authentication/session expiry (FE-70).
 * On a 401/403 it announces an auth-expiry event (consumed by
 * `SessionExpiryProvider`) so the app surfaces a single re-authentication
 * prompt instead of a generic API error, then still returns the response so the
 * caller can handle it.
 */
export async function fetchWithAuth(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const res = await fetch(input, init);
  if (isAuthFailure(res.status)) {
    const route =
      typeof window !== "undefined" ? window.location.pathname : undefined;
    notifyAuthExpired({ route, reason: "Your session or wallet connection expired." });
  }
  return res;
}

/** Header carrying the per-request correlation id, echoed back by the backend. */
export const CORRELATION_ID_HEADER = "X-Correlation-ID";

export const DEFAULT_API_TIMEOUT_MS = 15_000;

/**
 * Stable error envelope returned by the backend:
 * `{ "error": { "code": "...", "message": "...", "details": ... } }`.
 * Legacy `{ "code", "message" }` bodies are accepted too.
 */
interface ApiErrorEnvelope {
  error?: { code?: string; message?: string; details?: unknown };
  code?: string;
  message?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly correlationId: string;
  readonly details?: unknown;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    correlationId: string;
    details?: unknown;
  }) {
    super(init.message);
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.correlationId = init.correlationId;
    this.details = init.details;
  }
}

export interface ApiRequestOptions extends Omit<RequestInit, "body"> {
  /** JSON-serialised when present. */
  body?: unknown;
  /** Aborts the request after this many milliseconds. */
  timeoutMs?: number;
}

function newCorrelationId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function toApiError(res: Response, correlationId: string): Promise<ApiError> {
  let envelope: ApiErrorEnvelope | null = null;
  try {
    envelope = (await res.json()) as ApiErrorEnvelope;
  } catch {
    // Non-JSON error bodies fall through to the status-based defaults.
  }
  const detail = envelope?.error;
  return new ApiError({
    status: res.status,
    code: detail?.code ?? envelope?.code ?? `HTTP_${res.status}`,
    message: detail?.message ?? envelope?.message ?? (res.statusText || "Request failed"),
    correlationId: res.headers.get(CORRELATION_ID_HEADER) ?? correlationId,
    details: detail?.details,
  });
}

/**
 * Single typed entry point for backend calls. Every request:
 * - carries an `X-Correlation-ID` (reused from the caller when provided),
 * - is aborted after `timeoutMs` (default 15s) or when the caller's signal fires,
 * - throws an `ApiError` with the backend's error code and message on failure,
 * - goes through `fetchWithAuth` so 401/403 still trigger session-expiry handling.
 */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const { body, timeoutMs = DEFAULT_API_TIMEOUT_MS, headers, signal: callerSignal, ...init } = options;

  const requestHeaders = new Headers(headers);
  const correlationId = requestHeaders.get(CORRELATION_ID_HEADER) ?? newCorrelationId();
  requestHeaders.set(CORRELATION_ID_HEADER, correlationId);
  if (body !== undefined && !requestHeaders.has("Content-Type")) {
    requestHeaders.set("Content-Type", "application/json");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", forwardAbort);

  const url = /^https?:\/\//.test(path) ? path : `${getQuickexApiBase()}${path}`;

  try {
    const res = await fetchWithAuth(url, {
      ...init,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw await toApiError(res, correlationId);
    }
    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw new ApiError({
        status: 408,
        code: "REQUEST_TIMEOUT",
        message: `Request timed out after ${timeoutMs}ms`,
        correlationId,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", forwardAbort);
  }
}

/** Convenience verbs over `apiRequest`. */
export const apiClient = {
  get: <T>(path: string, options?: ApiRequestOptions) =>
    apiRequest<T>(path, { ...options, method: "GET" }),
  post: <T>(path: string, body?: unknown, options?: ApiRequestOptions) =>
    apiRequest<T>(path, { ...options, method: "POST", body }),
  put: <T>(path: string, body?: unknown, options?: ApiRequestOptions) =>
    apiRequest<T>(path, { ...options, method: "PUT", body }),
  patch: <T>(path: string, body?: unknown, options?: ApiRequestOptions) =>
    apiRequest<T>(path, { ...options, method: "PATCH", body }),
  delete: <T>(path: string, options?: ApiRequestOptions) =>
    apiRequest<T>(path, { ...options, method: "DELETE" }),
};

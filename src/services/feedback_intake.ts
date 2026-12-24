export interface FeedbackSubmission {
  category: 'bug' | 'feature' | 'other';
  message: string;
  page?: string;
}

export interface RedactedFeedbackRecord {
  category: 'bug' | 'feature' | 'other';
  message: string;
  page: string | null;
  receivedAt: string;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const STELLAR_SECRET_RE = /\bS[A-Z2-7]{55}\b/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._-]+/gi;

export function redactFeedbackText(raw: string): string {
  return raw
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(STELLAR_SECRET_RE, '[redacted-secret]')
    .replace(BEARER_RE, 'Bearer [redacted-token]')
    .trim();
}

export class FeedbackRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number = 5,
    private readonly windowMs: number = 60_000,
  ) {}

  allow(clientKey: string, nowMs: number = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const recent = (this.hits.get(clientKey) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(clientKey, recent);
      return false;
    }
    recent.push(nowMs);
    this.hits.set(clientKey, recent);
    return true;
  }
}

export function acceptFeedback(
  clientKey: string,
  payload: FeedbackSubmission,
  limiter: FeedbackRateLimiter,
  nowMs: number = Date.now(),
): { ok: true; record: RedactedFeedbackRecord } | { ok: false; status: 400 | 429; error: string } {
  if (!limiter.allow(clientKey, nowMs)) {
    return { ok: false, status: 429, error: 'Too many feedback submissions' };
  }
  const redacted = redactFeedbackText(payload.message ?? '');
  if (redacted.length < 3 || redacted.length > 2000) {
    return { ok: false, status: 400, error: 'Feedback message must be between 3 and 2000 characters' };
  }
  return {
    ok: true,
    record: {
      category: payload.category,
      message: redacted,
      page: payload.page ? payload.page.trim().slice(0, 256) : null,
      receivedAt: new Date(nowMs).toISOString(),
    },
  };
}

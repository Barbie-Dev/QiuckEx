import { describe, expect, it } from 'vitest';
import { acceptFeedback, FeedbackRateLimiter, redactFeedbackText } from './feedback_intake';

describe('feedback_intake', () => {
  it('redacts emails, Stellar secret keys, and bearer tokens', () => {
    const out = redactFeedbackText(
      'Contact alice@example.com with Bearer tok123 and SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    );
    expect(out).not.toContain('alice@example.com');
    expect(out).not.toContain('tok123');
    expect(out).toContain('[redacted-email]');
    expect(out).toContain('[redacted-secret]');
  });

  it('enforces per-client rate limits', () => {
    const limiter = new FeedbackRateLimiter(2, 10_000);
    expect(acceptFeedback('ip-1', { category: 'bug', message: 'First issue' }, limiter, 1_000).ok).toBe(true);
    expect(acceptFeedback('ip-1', { category: 'bug', message: 'Second issue' }, limiter, 2_000).ok).toBe(true);
    const third = acceptFeedback('ip-1', { category: 'bug', message: 'Third issue' }, limiter, 3_000);
    expect(third).toEqual({ ok: false, status: 429, error: 'Too many feedback submissions' });
  });
});

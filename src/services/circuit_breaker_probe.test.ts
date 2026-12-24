import { describe, expect, it } from 'vitest';
import { UpstreamCircuitBreaker } from './circuit_breaker_probe';

describe('UpstreamCircuitBreaker', () => {
  it('transitions closed -> open -> half_open -> closed', () => {
    const cb = new UpstreamCircuitBreaker(2, 5_000);
    expect(cb.getState(1_000)).toBe('closed');
    cb.recordFailure(1_000);
    cb.recordFailure(2_000);
    expect(cb.getState(3_000)).toBe('open');
    expect(cb.getState(7_000)).toBe('half_open');
    cb.recordSuccess();
    expect(cb.getState(7_001)).toBe('closed');
  });
});

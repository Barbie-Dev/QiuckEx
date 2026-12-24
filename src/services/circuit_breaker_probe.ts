export type CircuitState = 'closed' | 'open' | 'half_open';

export class UpstreamCircuitBreaker {
  private state: CircuitState = 'closed';
  private failures = 0;
  private openedAtMs = 0;

  constructor(
    private readonly failureThreshold: number = 3,
    private readonly cooldownMs: number = 15_000,
  ) {}

  getState(nowMs: number = Date.now()): CircuitState {
    if (this.state === 'open' && nowMs - this.openedAtMs >= this.cooldownMs) {
      this.state = 'half_open';
    }
    return this.state;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.state = 'closed';
  }

  recordFailure(nowMs: number = Date.now()): void {
    this.failures += 1;
    if (this.state === 'half_open' || this.failures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAtMs = nowMs;
    }
  }
}

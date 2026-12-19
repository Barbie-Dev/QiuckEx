import { DistributedCronLock } from './distributed-cron-lock.decorator';
import { DistributedLockService } from './distributed-lock.service';

/** Shared fake of the Redis lease primitives, with expiry driven by Date.now(). */
class FakeLeaseRedis {
  readonly isConfigured = true;
  private readonly leases = new Map<string, { token: string; expiresAt: number }>();

  async acquireLease(key: string, token: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const existing = this.leases.get(key);
    if (existing && existing.expiresAt > now) return false;
    this.leases.set(key, { token, expiresAt: now + ttlMs });
    return true;
  }

  async releaseLease(key: string, token: string): Promise<boolean> {
    if (this.leases.get(key)?.token !== token) return false;
    this.leases.delete(key);
    return true;
  }

  holds(key: string): boolean {
    const lease = this.leases.get(key);
    return !!lease && lease.expiresAt > Date.now();
  }
}

function makeMetrics() {
  return { recordCronLock: jest.fn() } as any;
}

const WINDOW_MS = 60_000;
const FIXED_NOW = Date.parse('2026-06-01T12:00:10.000Z');

class ExampleJob {
  executions = 0;
  shouldFail = false;

  @DistributedCronLock({ windowMs: WINDOW_MS })
  async tick(): Promise<void> {
    this.executions += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.shouldFail) throw new Error('boom');
  }
}

describe('@DistributedCronLock', () => {
  let redis: FakeLeaseRedis;
  let metrics: ReturnType<typeof makeMetrics>;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    redis = new FakeLeaseRedis();
    metrics = makeMetrics();
    // The most recently constructed coordinator handles every decorated job.
    new DistributedLockService(redis as any, metrics);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs a tick exactly once across five replicas firing simultaneously', async () => {
    const replicas = Array.from({ length: 5 }, () => new ExampleJob());

    await Promise.all(replicas.map((replica) => replica.tick()));

    const totalExecutions = replicas.reduce((sum, replica) => sum + replica.executions, 0);
    expect(totalExecutions).toBe(1);
    expect(metrics.recordCronLock).toHaveBeenCalledWith(expect.stringContaining('ExampleJob.tick'), 'acquired');
    expect(metrics.recordCronLock.mock.calls.filter(([, outcome]) => outcome === 'skipped')).toHaveLength(4);
  });

  it('does not run a replica that fires later within the same window', async () => {
    const first = new ExampleJob();
    const late = new ExampleJob();

    await first.tick();
    await late.tick();

    expect(first.executions).toBe(1);
    expect(late.executions).toBe(0);
  });

  it('runs again in the next window', async () => {
    const job = new ExampleJob();
    await job.tick();

    (Date.now as jest.Mock).mockReturnValue(FIXED_NOW + WINDOW_MS);
    await job.tick();

    expect(job.executions).toBe(2);
  });

  it('releases the run lease in finally even when the handler throws', async () => {
    const job = new ExampleJob();
    job.shouldFail = true;

    await expect(job.tick()).rejects.toThrow('boom');

    const runKey = [...(redis as any).leases.keys()].find((key: string) => key.startsWith('cron-run:'));
    expect(runKey).toBeDefined();
    expect(redis.holds(runKey as string)).toBe(false);
  });

  it('skips the tick when Redis cannot coordinate (fail closed)', async () => {
    redis.acquireLease = jest.fn().mockResolvedValue(null);
    const job = new ExampleJob();

    await job.tick();

    expect(job.executions).toBe(0);
    expect(metrics.recordCronLock).toHaveBeenCalledWith(expect.stringContaining('ExampleJob.tick'), 'skipped');
  });
});

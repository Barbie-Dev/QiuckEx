import { getCronLockCoordinator } from './distributed-lock.service';

export interface DistributedCronLockOptions {
  /**
   * Period of the cron schedule in milliseconds (e.g. 60_000 for EVERY_MINUTE).
   * Every replica that fires the same tick computes the same window, so only the
   * first replica to claim that window runs the job.
   */
  windowMs: number;
  /** TTL for the run lock held while the handler executes. Defaults to windowMs. */
  leaseMs?: number;
}

/**
 * Makes a `@Cron` handler run at most once per tick across all replicas.
 *
 * Place it directly below `@Cron(...)`. It wraps the method in place, so the
 * scheduler and the handler's constructor are unchanged.
 *
 * Per tick:
 *  1. Claim the window slot `cron-lock:<job>:<window>` with NX and TTL = windowMs.
 *     The slot is never released early, so a replica that fires later in the same
 *     window finds it taken. A crashed replica's slot expires with its TTL.
 *  2. Take the run lease `cron-run:<job>` (bounded TTL), which stops an overlapping
 *     run from a previous window, and release it in `finally`.
 *
 * Without a coordinator (bare unit-test instances outside Nest), the handler runs
 * unchanged.
 */
export function DistributedCronLock(options: DistributedCronLockOptions): MethodDecorator {
  if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
    throw new Error('DistributedCronLock requires a positive windowMs');
  }

  return (target, propertyKey, descriptor: PropertyDescriptor) => {
    const original = descriptor.value;
    if (typeof original !== 'function') {
      throw new Error(`DistributedCronLock can only decorate methods (${String(propertyKey)})`);
    }

    const job = `${target.constructor.name}.${String(propertyKey)}`;
    const leaseMs = options.leaseMs ?? options.windowMs;

    descriptor.value = async function (this: unknown, ...args: unknown[]) {
      const coordinator = getCronLockCoordinator();
      if (!coordinator) {
        return original.apply(this, args);
      }

      const window = Math.floor(Date.now() / options.windowMs);
      const slot = await coordinator.tryAcquire(`cron-lock:${job}:${window}`, options.windowMs);
      if (!slot) {
        coordinator.recordSkipped(job);
        return undefined;
      }

      const run = await coordinator.tryAcquire(`cron-run:${job}`, leaseMs);
      if (!run) {
        coordinator.recordSkipped(job);
        return undefined;
      }

      coordinator.recordAcquired(job);
      try {
        return await original.apply(this, args);
      } finally {
        await coordinator.release(run);
      }
    };

    return descriptor;
  };
}

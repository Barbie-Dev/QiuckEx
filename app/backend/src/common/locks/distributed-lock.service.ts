import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';

import { MetricsService } from '../../metrics/metrics.service';
import { RedisService } from '../../redis/redis.service';

export interface LockLease {
  key: string;
  token: string;
  mode: 'redis' | 'local';
}

/** Coordinator used by `@DistributedCronLock`. Set when a DistributedLockService is constructed. */
let activeCoordinator: DistributedLockService | null = null;

export function getCronLockCoordinator(): DistributedLockService | null {
  return activeCoordinator;
}

/**
 * Lease-based coordination for scheduled jobs that run on every replica.
 *
 * - With Redis configured, leases are `SET key token NX PX ttl` and are released
 *   with a token-checked Lua script, so an expired lease another replica now holds
 *   is never deleted by mistake.
 * - With Redis unavailable, a configured Redis that cannot be reached makes
 *   `tryAcquire` return null: the job is skipped rather than run without
 *   coordination.
 * - With no Redis configured (single-instance development), leases are
 *   coordinated in-process only. Multi-replica deployments must configure REDIS_URL.
 */
@Injectable()
export class DistributedLockService {
  private readonly logger = new Logger(DistributedLockService.name);
  private readonly localLeases = new Map<string, { token: string; expiresAt: number }>();
  private warnedWithoutRedis = false;

  constructor(
    private readonly redis: RedisService,
    private readonly metrics: MetricsService,
  ) {
    activeCoordinator = this;
  }

  /** Try to take a lease. Returns null when it is held elsewhere or coordination is unavailable. */
  async tryAcquire(key: string, ttlMs: number): Promise<LockLease | null> {
    const token = randomUUID();

    if (this.redis.isConfigured) {
      const acquired = await this.redis.acquireLease(key, token, ttlMs);
      return acquired === true ? { key, token, mode: 'redis' } : null;
    }

    if (!this.warnedWithoutRedis) {
      this.warnedWithoutRedis = true;
      this.logger.warn(
        'REDIS_URL is not configured: scheduled jobs are coordinated in-process only. Multi-replica deployments must set REDIS_URL.',
      );
    }
    const now = Date.now();
    if (this.localLeases.size > 1000) {
      for (const [leaseKey, lease] of this.localLeases) {
        if (lease.expiresAt <= now) this.localLeases.delete(leaseKey);
      }
    }
    const existing = this.localLeases.get(key);
    if (existing && existing.expiresAt > now) return null;
    this.localLeases.set(key, { token, expiresAt: now + ttlMs });
    return { key, token, mode: 'local' };
  }

  /** Release a lease this caller owns. Never throws, so it is safe in `finally`. */
  async release(lease: LockLease): Promise<void> {
    try {
      if (lease.mode === 'redis') {
        await this.redis.releaseLease(lease.key, lease.token);
        return;
      }
      if (this.localLeases.get(lease.key)?.token === lease.token) {
        this.localLeases.delete(lease.key);
      }
    } catch (error) {
      this.logger.warn(`Lease release failed for ${lease.key}: ${(error as Error).message}`);
    }
  }

  recordAcquired(job: string): void {
    this.metrics.recordCronLock(job, 'acquired');
  }

  recordSkipped(job: string): void {
    this.metrics.recordCronLock(job, 'skipped');
  }
}

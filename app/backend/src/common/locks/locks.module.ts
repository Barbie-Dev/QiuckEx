import { Global, Module } from '@nestjs/common';

import { MetricsModule } from '../../metrics/metrics.module';
import { DistributedLockService } from './distributed-lock.service';

/** Global so every scheduler's `@DistributedCronLock` can reach the coordinator. */
@Global()
@Module({
  imports: [MetricsModule],
  providers: [DistributedLockService],
  exports: [DistributedLockService],
})
export class LocksModule {}

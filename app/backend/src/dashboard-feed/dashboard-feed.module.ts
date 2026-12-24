import { Module } from '@nestjs/common';
import { DashboardFeedController } from './dashboard-feed.controller';
import { DashboardFeedService } from './dashboard-feed.service';
import { DashboardFeedRepository } from './dashboard-feed.repository';
import { SupabaseModule } from '../supabase/supabase.module';
import { IndexerLagModule } from '../indexer-lag/indexer-lag.module';

@Module({
  imports: [SupabaseModule, IndexerLagModule],
  controllers: [DashboardFeedController],
  providers: [DashboardFeedService, DashboardFeedRepository],
  exports: [DashboardFeedService],
})
export class DashboardFeedModule {}

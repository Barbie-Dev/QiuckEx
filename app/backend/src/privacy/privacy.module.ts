import { Module } from "@nestjs/common";
import { AuthModule } from "../auth";
import { AuditModule } from "../audit/audit.module";
import { SupabaseModule } from "../supabase/supabase.module";
import { PrivacyAdminController } from "./privacy-admin.controller";
import { PrivacyController } from "./privacy.controller";
import { PrivacyDebugGuard } from "./privacy-debug.guard";
import { PrivacyRetentionScheduler } from "./privacy-retention.scheduler";
import { PrivacyRetentionService } from "./privacy-retention.service";
import { PrivacyService } from "./privacy.service";
import { DeletionRequestService, InMemoryDeletionRequestRepository, SupabaseDeletionRequestRepository, DELETION_REQUEST_REPOSITORY } from "./deletion-requests/deletion-request.service";
import { RetentionService, RETENTION_DRIVER, InMemoryRetentionDriver } from "./retention/retention.service";
import {
  DeletionExecutorService,
  DELETION_CASCADE_DRIVER,
  UnconfiguredDeletionCascadeDriver,
} from "./deletion-requests/deletion-executor.service";
import { ApiKeysModule } from "../api-keys/api-keys.module";
import { ApiKeyGuard } from "../auth/guards/api-key.guard";
import { AuditModule } from "../audit/audit.module";
import { FeatureFlagsModule } from "../feature-flags/feature-flags.module";
import { MetricsModule } from "../metrics/metrics.module";
import { SupabaseModule } from "../supabase/supabase.module";
import { UsernamesModule } from "../usernames/usernames.module";

@Module({
  imports: [AuditModule, AuthModule, SupabaseModule],
  controllers: [PrivacyController, PrivacyAdminController],
  providers: [
    PrivacyService,
    PrivacyRetentionService,
    PrivacyRetentionScheduler,
    PrivacyDebugGuard,
  ],
  exports: [PrivacyService, PrivacyRetentionService, PrivacyDebugGuard],
})
export class PrivacyModule {}

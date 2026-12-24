import { Module } from "@nestjs/common";
import { ApiKeysModule } from "../api-keys/api-keys.module";
import { ApiKeyGuard } from "../auth/guards/api-key.guard";
import { AuditModule } from "../audit/audit.module";
import { SupabaseModule } from "../supabase/supabase.module";
import { TransactionsModule } from "../transactions/transactions.module";
import { ScamAlertsAdminController } from "./scam-alerts-admin.controller";
import { ScamAlertsController } from "./scam-alerts.controller";
import { ScamAlertsService } from "./scam-alerts.service";
import {
  ScamAlertOverrideService,
} from "./overrides/scam-alert-override.service";
import {
  SCAM_OVERRIDE_REPOSITORY,
  SupabaseScamAlertOverrideRepository,
} from "./overrides/scam-alert-override.repository";

@Module({
  imports: [TransactionsModule, ApiKeysModule, AuditModule, SupabaseModule],
  controllers: [ScamAlertsController, ScamAlertsAdminController],
  providers: [
    ScamAlertsService,
    ScamAlertOverrideService,
    {
      provide: SCAM_OVERRIDE_REPOSITORY,
      useClass: SupabaseScamAlertOverrideRepository,
    },
    ApiKeyGuard,
  ],
  exports: [ScamAlertsService, ScamAlertOverrideService],
})
export class ScamAlertsModule {}

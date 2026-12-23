import { Module, forwardRef } from "@nestjs/common";
import { IdempotencyModule } from "../common/idempotency/idempotency.module";
import { LinksController } from "./links.controller";
import { LinksService } from "./links.service";
import { LinkMetadataIdempotencyService } from "./link-metadata-idempotency.service";
import { BulkPaymentLinksController } from "./bulk-payment-links.controller";
import { BulkPaymentLinksService } from "./bulk-payment-links.service";
import { RecurringPaymentsController } from "./recurring-payments.controller";
import { RecurringPaymentsService } from "./recurring-payments.service";
import { RecurringPaymentsScheduler } from "./recurring-payments.scheduler";
import { RecurringPaymentsRepository } from "./recurring-payments.repository";
import { RecurringPaymentProcessor } from "../stellar/recurring-payment-processor";
import { RecurringLinkTemplateService } from "./recurring-link-template.service";
import { RecurringLinkTemplateRepository } from "./recurring-link-template.repository";
import { RecurringLinkTemplateScheduler } from "./recurring-link-template.scheduler";
import { PaymentLinkController } from "./payment-link.controller";
import { PaymentLinkService } from "./payment-link.service";
import { PaymentLinkExpiryService } from './payment-link-expiry.service';
import {
  PAYMENT_LINKS_REPOSITORY,
  SupabasePaymentLinksRepository,
} from "./payment-links.repository";
import { SupabaseModule } from "../supabase/supabase.module";
import { StellarModule } from "../stellar/stellar.module";
import { ApiKeysModule } from "../api-keys/api-keys.module";
import { JobQueueModule } from "../job-queue/job-queue.module";
import { FeatureFlagsModule } from "../feature-flags/feature-flags.module";
import { PrivacyModule } from "../privacy/privacy.module";
import { TransactionsModule } from "../transactions/transactions.module";
import { AuditModule } from "../audit/audit.module";
import { MetricsModule } from "../metrics/metrics.module";
import { UsernamesModule } from "../usernames/usernames.module";

@Module({
  controllers: [
    LinksController,
    BulkPaymentLinksController,
    RecurringPaymentsController,
    PaymentLinkController,
    MerchantPaymentPreferencesController,
  ],
  providers: [
    LinksService,
    LinkMetadataIdempotencyService,
    PaymentLinkExpiryService,
    BulkPaymentLinksService,
    RecurringPaymentsService,
    RecurringPaymentsScheduler,
    RecurringPaymentsRepository,
    RecurringPaymentProcessor,
    RecurringLinkTemplateService,
    RecurringLinkTemplateRepository,
    RecurringLinkTemplateScheduler,
    PaymentLinkService,
    {
      provide: PAYMENT_LINKS_REPOSITORY,
      useClass: SupabasePaymentLinksRepository,
    },
  ],
  exports: [
    LinksService,
    PaymentLinkExpiryService,
    RecurringPaymentsService,
    BulkPaymentLinksService,
    RecurringPaymentsRepository,
    RecurringPaymentProcessor,
    RecurringLinkTemplateService,
    RecurringLinkTemplateRepository,
    RecurringLinkTemplateScheduler,
    PaymentLinkService,
  ],
  imports: [
    IdempotencyModule,
    SupabaseModule,
    StellarModule,
    ApiKeysModule,
    FeatureFlagsModule,
    PrivacyModule,
    TransactionsModule,
    AuditModule,
    MetricsModule,
    forwardRef(() => JobQueueModule),
    UsernamesModule,
  ],
})
export class LinksModule {}

import { Module } from "@nestjs/common";
import { TransactionsModule } from "../transactions/transactions.module";
import { PaymentsController } from "./payments.controller";
import { ApiKeysModule } from "../api-keys/api-keys.module";
import { ApiKeyGuard } from "../auth/guards/api-key.guard";
import { IndexerLagModule } from "../indexer-lag/indexer-lag.module";

@Module({
  imports: [ApiKeysModule, IndexerLagModule],
import { PaymentsService } from "./payments.service";

@Module({
  imports: [TransactionsModule],
  controllers: [PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}

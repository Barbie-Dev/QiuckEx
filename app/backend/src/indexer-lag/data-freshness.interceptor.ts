import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import type { Response } from "express";
import { Observable } from "rxjs";
import { IndexerLagService } from "./indexer-lag.service";

export const DATA_FRESHNESS_HEADER = "X-QuickEx-Data-Freshness";
export const INDEXER_LAG_HEADER = "X-QuickEx-Indexer-Lag-Ledgers";

/**
 * Tells clients when indexed data may be behind the network (issue #743).
 *
 * Sets `X-QuickEx-Data-Freshness: live|stale` on every response. While stale,
 * it also sets `X-QuickEx-Indexer-Lag-Ledgers`, so a payer seeing `pending`
 * can tell "not yet indexed" from "not yet paid". Headers are used instead of
 * a body change to keep response contracts stable.
 */
@Injectable()
export class DataFreshnessInterceptor implements NestInterceptor {
  constructor(private readonly indexerLag: IndexerLagService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();
    const status = this.indexerLag.getStatus();

    res.setHeader(DATA_FRESHNESS_HEADER, status.dataFreshness);
    if (status.dataFreshness === "stale" && status.lagLedgers !== null) {
      res.setHeader(INDEXER_LAG_HEADER, String(status.lagLedgers));
    }

    return next.handle();
  }
}

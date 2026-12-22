import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  ConflictException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';

import { ReconciliationWorkerService } from './reconciliation-worker.service';
import { ReconciliationService } from './reconciliation.service';
import { BackfillService, BackfillConfig, BackfillProgress, BackfillResult } from './backfill.service';
import { AutoMatchService } from './auto-match.service';
import { UnmatchedQueueRepository } from './unmatched-queue.repository';
import { ReconciliationRunRepository } from './reconciliation-run.repository';
import { ReconciliationReport, ReconciliationRunStatus } from './types/reconciliation.types';
import type { IncomingTransaction, MatchResult } from './types/auto-match.types';
import { NetworkSafetyGuard } from '../feature-flags/network-safety.guard';
import { RequiresFlag } from '../feature-flags/requires-flag.decorator';
import { EmergencyClassification } from '../feature-flags/emergency-entrypoint-registry';
import { RateLimitTier } from '../auth/decorators/rate-limit-group.decorator';
import { ApiKeyGuard } from '../auth/guards/api-key.guard';
import { RequireApiKey } from '../auth/decorators/require-api-key.decorator';
import { RequireScopes } from '../auth/decorators/require-scopes.decorator';
import {
  RequiresIndexerLagCheck,
  IndexerLagPolicy,
} from '../indexer-lag/requires-indexer-lag-check.decorator';

/**
 * Admin endpoints for the reconciliation worker and auto-match engine.
 * Every route requires a valid API key with the `admin` scope.
 *
 * Indexer lag guard (#1152): every route that *reports on* or *re-derives work
 * from* indexed state fails closed while the indexer is behind, because
 * reconciliation conclusions drawn from a stale index produce wrong match
 * decisions. The two operator remedy routes (`unmatched/:id/resolve` and
 * `DELETE unmatched/:id`) are deliberately left undecorated so that an operator
 * can still clear the queue during a lag episode. See
 * docs/INDEXER-LAG-GUARD-ROUTES.md.
 */
@ApiTags('reconciliation')
@Controller('reconciliation')
@UseGuards(ApiKeyGuard)
@RequireApiKey()
@RequireScopes('admin')
export class ReconciliationController {
  constructor(
    private readonly worker: ReconciliationWorkerService,
    private readonly backfill: BackfillService,
    private readonly autoMatch: AutoMatchService,
    private readonly unmatchedQueue: UnmatchedQueueRepository,
    private readonly runHistory: ReconciliationRunRepository,
  ) {}

  // ─── Run history (BE-124) ─────────────────────────────────────────────────

  @Get('history')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'List reconciliation run history with per-run summaries (operators only)' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max rows (1–100, default 20)' })
  @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Zero-based row offset (default 0)' })
  @ApiQuery({ name: 'status', required: false, enum: ['success', 'drift', 'failed', 'skipped'], description: 'Filter by run status' })
  @ApiResponse({ status: 200, description: 'Paginated reconciliation run history' })
  async listHistory(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('status') status?: string,
  ) {
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit ?? '20', 10) || 20));
    const parsedOffset = Math.max(0, parseInt(offset ?? '0', 10) || 0);
    const parsedStatus = this.parseRunStatus(status);
    return this.runHistory.listRuns({
      limit: parsedLimit,
      offset: parsedOffset,
      status: parsedStatus,
    });
  }

  @Get('history/:runId')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Get a single reconciliation run with per-run drift detail (operators only)' })
  @ApiResponse({ status: 200, description: 'Reconciliation run summary and drift detail' })
  @ApiResponse({ status: 404, description: 'Not found' })
  async getRun(@Param('runId') runId: string) {
    const summary = await this.runHistory.findById(runId);
    if (!summary) {
      throw new NotFoundException(`Reconciliation run ${runId} not found`);
    }
    return summary;
  }

  private parseRunStatus(status?: string): ReconciliationRunStatus | undefined {
    if (!status) return undefined;
    if (status === 'success' || status === 'drift' || status === 'failed' || status === 'skipped') {
      return status;
    }
    return undefined;
  }

  // ─── Existing reconciliation endpoints ──────────────────────────────────────

  @Get('status')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Return the status and last report of the reconciliation worker' })
  @ApiResponse({ status: 200, description: 'Current worker status' })
  getStatus() {
    return {
      running: this.worker.running,
      lastReport: this.worker.getLastReport(),
    };
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Return operator indexer and reconciliation health' })
  @ApiResponse({ status: 200, description: 'Indexer lag and latest reconciliation divergence' })
  async getOperatorDashboard() {
    const report = await this.reconciliation.getLatestReport();

    return {
      generatedAt: new Date().toISOString(),
      indexer: this.indexerLag.getStatus(),
      reconciliation: {
        running: this.worker.running,
        lastRunAt: report?.completedAt ?? null,
        runId: report?.runId ?? null,
        divergenceCount:
          report?.metrics?.total_divergences ?? report?.divergences?.length ?? null,
        divergenceRate: report?.divergence_rate ?? null,
        alert: report?.alert ?? null,
        divergences: report?.divergences ?? [],
      },
    };
  }

  @Post('trigger')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manually trigger a reconciliation run (admin only)' })
  @ApiResponse({ status: 200, description: 'Reconciliation run completed' })
  @ApiResponse({ status: 409, description: 'A run is already in progress' })
  async trigger(): Promise<ReconciliationReport> {
    try {
      return await this.worker.triggerManually();
    } catch (err) {
      if ((err as Error).message === 'Reconciliation is already running') {
        throw new ConflictException('A reconciliation run is already in progress');
      }
      throw err;
    }
  }

  @Post('backfill')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(NetworkSafetyGuard)
  @RequiresFlag('mainnet.contract_writes')
  @EmergencyClassification(
    'blocked',
    'Triggers a ledger backfill that writes contract state; gated by mainnet.contract_writes and must stop during an incident.',
  )
  @ApiOperation({ summary: 'Trigger a backfill job for a ledger range (admin only)' })
  @ApiResponse({ status: 200, description: 'Backfill job completed' })
  @ApiResponse({ status: 409, description: 'A backfill job is already running' })
  @ApiResponse({ status: 503, description: 'Blocked by mainnet safety gate' })
  async startBackfill(@Body() config: BackfillConfig): Promise<BackfillResult> {
    try {
      return await this.backfill.startBackfill(config);
    } catch (err) {
      if ((err as Error).message === 'A backfill job is already running') {
        throw new ConflictException('A backfill job is already running');
      }
      throw err;
    }
  }

  @Get('backfill/status')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Get the current backfill job progress' })
  @ApiResponse({ status: 200, description: 'Backfill progress' })
  getBackfillStatus(): BackfillProgress | null {
    return this.backfill.getBackfillProgress();
  }

  // ─── Auto-match endpoints ────────────────────────────────────────────────────

  @Get('auto-match/status')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Return the current status of the auto-match engine' })
  @ApiResponse({ status: 200, description: 'Auto-match engine status' })
  getAutoMatchStatus() {
    return { running: this.autoMatch.running };
  }

  @Post('auto-match/trigger')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manually trigger an auto-match cycle (admin only)' })
  @ApiResponse({ status: 200, description: 'Cycle summary counters' })
  @ApiResponse({ status: 409, description: 'A cycle is already running' })
  async triggerAutoMatch(): Promise<{
    processed: number;
    matched: number;
    queued: number;
    unmatched: number;
  }> {
    if (this.autoMatch.running) {
      throw new ConflictException('An auto-match cycle is already in progress');
    }
    return this.autoMatch.runAutoMatchCycle();
  }

  /**
   * Process a single transaction through the matching algorithm on demand.
   * Useful for replaying a specific transaction or testing the scoring logic.
   */
  @Post('auto-match/process')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Score and process a single transaction on demand (admin only)' })
  @ApiResponse({ status: 200, description: 'Match result for the supplied transaction' })
  async processTransaction(@Body() tx: IncomingTransaction): Promise<MatchResult> {
    return this.autoMatch.processTransaction(tx);
  }

  // ─── Unmatched transactions queue ────────────────────────────────────────────

  @Get('unmatched')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'List pending unmatched transactions awaiting manual review' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max rows (1–100, default 20)' })
  @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Zero-based row offset (default 0)' })
  @ApiResponse({ status: 200, description: 'Paginated list of unmatched transactions' })
  async listUnmatched(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit ?? '20', 10) || 20));
    const parsedOffset = Math.max(0, parseInt(offset ?? '0', 10) || 0);
    return this.unmatchedQueue.listPending(parsedLimit, parsedOffset);
  }

  @Get('unmatched/:id')
  @RequiresIndexerLagCheck(IndexerLagPolicy.FAIL_CLOSED)
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Get a single unmatched transaction by ID' })
  @ApiResponse({ status: 200, description: 'Unmatched transaction details' })
  @ApiResponse({ status: 404, description: 'Not found' })
  async getUnmatched(@Param('id') id: string) {
    const record = await this.unmatchedQueue.findById(id);
    if (!record) {
      throw new NotFoundException(`Unmatched transaction ${id} not found`);
    }
    return record;
  }

  /**
   * Resolve an unmatched transaction after manual operator review.
   * The body should include the `resolvedBy` public key and an optional note.
   */
  @Post('unmatched/:id/resolve')
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manually resolve an unmatched transaction (operator only)' })
  @ApiResponse({ status: 200, description: 'Transaction marked as resolved' })
  @ApiResponse({ status: 404, description: 'Not found' })
  async resolveUnmatched(
    @Param('id') id: string,
    @Body() body: { resolvedBy: string; note?: string },
  ) {
    const record = await this.unmatchedQueue.findById(id);
    if (!record) {
      throw new NotFoundException(`Unmatched transaction ${id} not found`);
    }
    await this.unmatchedQueue.resolve(id, body.resolvedBy, body.note);
    return { id, status: 'resolved' };
  }

  /**
   * Dismiss an unmatched transaction — the operator has determined it is not
   * related to any QuickEx payment link and requires no further action.
   */
  @Delete('unmatched/:id')
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Dismiss an unmatched transaction (operator only)' })
  @ApiResponse({ status: 200, description: 'Transaction dismissed' })
  @ApiResponse({ status: 404, description: 'Not found' })
  async dismissUnmatched(
    @Param('id') id: string,
    @Body() body: { resolvedBy: string; note?: string },
  ) {
    const record = await this.unmatchedQueue.findById(id);
    if (!record) {
      throw new NotFoundException(`Unmatched transaction ${id} not found`);
    }
    await this.unmatchedQueue.dismiss(id, body.resolvedBy, body.note);
    return { id, status: 'dismissed' };
  }
}

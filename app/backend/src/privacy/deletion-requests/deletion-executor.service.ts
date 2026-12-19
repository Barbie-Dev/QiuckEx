/**
 * Deletion execution pipeline (issue #745).
 *
 * Runs an accepted, signed deletion request after its cooling-off window closes.
 * The cascade is ordered (dependents before parents), every step is idempotent so
 * a retry after a partial failure never double-deletes, and the request only
 * reaches `completed` when every step has succeeded.
 *
 * Financial records (receipts, refunds, reconciliation) are never part of the
 * cascade: policy keeps them as hash-only ledger entries, and they are reported
 * as preserved by the dry-run diff in the retention sweep.
 */
import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../../audit/audit.service';
import { MetricsService } from '../../metrics/metrics.service';
import {
  DELETION_REQUEST_REPOSITORY,
  DeletionRequestRepository,
  DeletionRequestStatus,
} from './deletion-request.service';
import { RETENTION_ERROR_HTTP, RetentionErrorCode } from '../retention/retention-schedule';

export type CascadeAction = 'delete' | 'anonymize' | 'redact_actor';

export interface CascadeStep {
  table: string;
  action: CascadeAction;
}

/**
 * Ordered cascade across the off-chain PII tables in docs/PRIVACY-FIELD-INVENTORY.md.
 * Child tables come before `profiles` so no row is left pointing at a removed profile.
 */
export const DELETION_CASCADE: readonly CascadeStep[] = [
  { table: 'notifications', action: 'delete' },
  { table: 'feedback', action: 'delete' },
  { table: 'exports', action: 'delete' },
  { table: 'contacts', action: 'delete' },
  { table: 'profiles', action: 'anonymize' },
  { table: 'admin_audit_logs', action: 'redact_actor' },
];

/** Tables that must never be touched by the cascade (hash-only ledger preservation). */
export const PRESERVED_FINANCIAL_TABLES: readonly string[] = ['receipts', 'refunds', 'reconciliation'];

export interface DeletionCascadeDriver {
  /**
   * Applies one cascade step for a subject. Must be idempotent: a step that has
   * already been applied for the subject returns 0 affected rows.
   */
  applyStep(step: CascadeStep, subjectHash: string): Promise<number>;
}

export const DELETION_CASCADE_DRIVER = Symbol('DELETION_CASCADE_DRIVER');

/**
 * Default driver. It fails closed: no request can be completed until a real
 * cascade driver is bound, so nothing is marked deleted without being scrubbed.
 */
export class UnconfiguredDeletionCascadeDriver implements DeletionCascadeDriver {
  async applyStep(step: CascadeStep): Promise<number> {
    throw new Error(`DELETION_CASCADE_NOT_CONFIGURED:${step.table}`);
  }
}

/** In-memory driver for unit tests and local runs. */
export class InMemoryDeletionCascadeDriver implements DeletionCascadeDriver {
  private readonly applied = new Set<string>();

  async applyStep(step: CascadeStep, subjectHash: string): Promise<number> {
    const key = `${step.table}:${subjectHash}`;
    if (this.applied.has(key)) return 0;
    this.applied.add(key);
    return 1;
  }
}

export interface DeletionExecutionStep {
  table: string;
  action: CascadeAction;
  affected: number;
}

export interface DeletionExecutionResult {
  requestId: string;
  status: DeletionRequestStatus;
  steps: DeletionExecutionStep[];
  idempotent: boolean;
}

@Injectable()
export class DeletionExecutorService {
  private readonly logger = new Logger(DeletionExecutorService.name);

  constructor(
    @Inject(DELETION_REQUEST_REPOSITORY) private readonly repository: DeletionRequestRepository,
    @Inject(DELETION_CASCADE_DRIVER) private readonly driver: DeletionCascadeDriver,
    private readonly metrics: MetricsService,
    private readonly auditService: AuditService,
  ) {}

  private fail(code: RetentionErrorCode, message: string, details?: Record<string, unknown>): never {
    throw new HttpException(
      { code, message, ...(details ? { details } : {}) },
      RETENTION_ERROR_HTTP[code] ?? HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }

  /**
   * Execute a deletion request.
   *
   * - `completed` requests return the stored result (idempotent)
   * - `cancelled` requests are rejected
   * - `pending` requests are rejected until the cooling-off window has closed
   * - `executing` requests (a previous attempt failed) are retried; steps that
   *   already succeeded report zero affected rows
   */
  async execute(input: {
    requestId: string;
    actor: string;
    correlationId?: string;
    now?: number;
  }): Promise<DeletionExecutionResult> {
    const startedAt = process.hrtime.bigint();
    const now = input.now ?? Date.now();
    const nowIso = new Date(now).toISOString();

    const request = await this.repository.findById(input.requestId);
    if (!request) {
      this.fail(RetentionErrorCode.CHALLENGE_UNKNOWN, 'Unknown deletion request.', {
        requestId: input.requestId,
      });
    }

    if (request.status === 'completed') {
      return { requestId: request.id, status: 'completed', steps: [], idempotent: true };
    }
    if (request.status === 'cancelled') {
      this.fail(RetentionErrorCode.NOT_CANCELLABLE, 'The deletion request was cancelled; nothing to execute.');
    }
    if (request.status === 'pending' && now < Date.parse(request.coolingOffEndsAt)) {
      this.fail(
        RetentionErrorCode.HOLD_ACTIVE,
        'The cooling-off window is still open; execution cannot start yet.',
        { coolingOffEndsAt: request.coolingOffEndsAt },
      );
    }

    if (request.status === 'pending') {
      await this.repository.updateRequest({ ...request, status: 'executing', updatedAt: nowIso });
    }

    const steps: DeletionExecutionStep[] = [];
    try {
      for (const step of DELETION_CASCADE) {
        const affected = await this.driver.applyStep(step, request.subjectHash);
        steps.push({ table: step.table, action: step.action, affected });
      }
    } catch (error) {
      const message = (error as Error).message ?? 'unknown';
      await this.repository.updateRequest({
        ...request,
        status: 'executing',
        lastError: message,
        updatedAt: new Date().toISOString(),
      });
      this.metrics.recordDeletionRequest('failed', 'executor');
      this.logger.error(
        JSON.stringify({
          event: 'privacy.deletion_execute',
          requestId: request.id,
          outcome: 'failed',
          error: message,
          completedSteps: steps.map((step) => step.table),
        }),
      );
      throw new HttpException(
        {
          code: RetentionErrorCode.STORE_UNAVAILABLE,
          message:
            'The deletion cascade did not finish; the request stays executing and can be retried with the same request id.',
        },
        RETENTION_ERROR_HTTP[RetentionErrorCode.STORE_UNAVAILABLE],
      );
    }

    await this.repository.updateRequest({
      ...request,
      status: 'completed',
      completedAt: nowIso,
      lastError: null,
      updatedAt: nowIso,
    });

    const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
    this.metrics.recordDeletionRequest('completed', 'executor');
    this.metrics.observeDeletionRequestPhase('execute', durationSeconds);

    this.logger.log(
      JSON.stringify({
        event: 'privacy.deletion_execute',
        requestId: request.id,
        outcome: 'completed',
        steps: steps.map((step) => ({ table: step.table, affected: step.affected })),
        actor: input.actor,
        correlationId: input.correlationId ?? null,
      }),
    );
    await this.auditService.log(
      input.actor,
      'privacy.deletion_request.executed',
      request.id,
      {
        subjectHash: request.subjectHash,
        steps: steps.map((step) => ({ table: step.table, action: step.action, affected: step.affected })),
      },
      input.correlationId,
    );

    return { requestId: request.id, status: 'completed', steps, idempotent: false };
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { AuditLog, QueryAuditLogsDto } from './audit.model';
import { randomUUID } from 'crypto';
import { isPrivacyDebugPath } from '../privacy/privacy-debug.guard';
import { SupabaseService } from '../supabase/supabase.service';

const EXCLUDED_AUDIT_ACTIONS = new Set([
  'privacy.derive-shared-secret',
  'privacy.decrypt-recipient',
  'privacy.derive_shared_secret',
  'privacy.decrypt_recipient',
]);

const SENSITIVE_AUDIT_KEYS = new Set([
  'privatekey',
  'private_key',
  'privatekeypem',
  'private_key_pem',
  'recipientviewprivatekeypem',
  'recipient_view_private_key_pem',
  'secretkey',
  'secret_key',
  'stellar_secret_key',
]);

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);
  private logs: AuditLog[] = [];

  constructor(private readonly supabaseService: SupabaseService) {}

  /**
   * Builds the audit metadata for an idempotent admin job enqueue decision.
   * Only non-sensitive identifiers are included; raw parameters and secrets
   * are never recorded.
   */
  static buildJobIdempotencyMetadata(
    input: AdminJobIdempotencyAuditInput,
  ): Record<string, unknown> {
    const metadata: Record<string, unknown> = {
      operation: input.operation,
      resource: input.resource,
      parameterHash: input.parameterHash,
      reused: input.reused,
    };
    if (input.reusedJobId) metadata.reusedJobId = input.reusedJobId;
    if (input.jobId) metadata.jobId = input.jobId;
    if (input.idempotencyKey) metadata.idempotencyKey = input.idempotencyKey;
    if (input.reason) metadata.reason = input.reason;
    return metadata;
  }

  /**
   * Computes a stable, non-reversible hash of job request parameters so that
   * dedupe decisions can be audited without persisting raw parameters.
   */
  static hashJobParameters(params: unknown): string {
    const serialized = AuditService.stableStringify(params);
    return createHash('sha256').update(serialized).digest('hex');
  }

  /**
   * Recursively redacts sensitive keys from audit metadata so secrets, signing
   * material, and unnecessary personal data are never persisted. Unknown
   * fields are preserved as-is; only known-sensitive keys are redacted.
   */
  static redactMetadata(
    metadata: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!metadata) return metadata;
    const redacted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (AUDIT_METADATA_REDACTED_KEYS.includes(key)) {
        redacted[key] = REDACTED_PLACEHOLDER;
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        redacted[key] = AuditService.redactMetadata(
          value as Record<string, unknown>,
        );
      } else {
        redacted[key] = value;
      }
    }
    return redacted;
  }

  private static stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value) ?? 'null';
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => AuditService.stableStringify(item)).join(',')}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${AuditService.stableStringify(item)}`)
      .join(',')}}`;
  }

  /**
   * Records an auditable idempotency decision for an admin background-job
   * enqueue request. Used by JobQueueService.
   */
  async logJobIdempotencyDecision(
    actor: string,
    input: AdminJobIdempotencyAuditInput,
    requestId?: string,
  ): Promise<void> {
    await this.log(
      actor,
      ADMIN_JOB_IDEMPOTENCY_AUDIT_ACTION,
      `${input.operation}:${input.resource}`,
      AuditService.buildJobIdempotencyMetadata(input),
      requestId,
    );
  }

  async log(
    actor: string,
    action: string,
    target?: string,
    metadata?: Record<string, unknown>,
    requestId?: string,
  ): Promise<void> {
    // #1215: Exclude stealth debug derive/decrypt operations from audit capture
    if (
      EXCLUDED_AUDIT_ACTIONS.has(action.toLowerCase()) ||
      isPrivacyDebugPath(action) ||
      isPrivacyDebugPath(target)
    ) {
      return;
    }

    const sanitizedMetadata = this.sanitizeMetadata(metadata);

    const entry: AuditLog = {
      id: randomUUID(),
      actor,
      action,
      target,
      metadata: sanitizedMetadata,
      requestId,
      createdAt: new Date(),
    };
    this.logs.push(entry);
    this.logger.log(`Audit Event: ${action} by ${actor}`);

    try {
      const client = this.supabaseService.getClient();
      const { error } = await client.from('admin_audit_logs').insert({
        id: entry.id,
        actor: entry.actor,
        action: entry.action,
        target: entry.target ?? null,
        metadata: entry.metadata ?? {},
        request_id: entry.requestId ?? null,
        created_at: entry.createdAt.toISOString(),
      });

      if (error) {
        this.logger.warn(`Failed to persist audit log ${entry.id}: ${error.message}`);
      }
    } catch (error) {
      this.logger.warn(
        `Audit store unavailable, keeping in-memory copy only: ${(error as Error).message}`,
      );
    }
  }

  private sanitizeMetadata(
    metadata?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    if (!metadata || typeof metadata !== 'object') {
      return metadata;
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata)) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_AUDIT_KEYS.has(lowerKey)) {
        sanitized[key] = '[REDACTED_PRIVATE_KEY]';
      } else if (
        typeof value === 'string' &&
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(value)
      ) {
        sanitized[key] = '[REDACTED_PRIVATE_KEY]';
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        sanitized[key] = this.sanitizeMetadata(
          value as Record<string, unknown>,
        );
      } else {
        sanitized[key] = value;
      }
    }
    return sanitized;
  }

  async query(dto: QueryAuditLogsDto) {
    let result = await this.readLogs();

    if (dto.action) {
      result = result.filter(log => log.action === dto.action);
    }
    if (dto.actor) {
      result = result.filter(log => log.actor === dto.actor);
    }
    if (dto.startTime) {
      const start = new Date(dto.startTime).getTime();
      result = result.filter(log => log.createdAt.getTime() >= start);
    }
    if (dto.endTime) {
      const end = new Date(dto.endTime).getTime();
      result = result.filter(log => log.createdAt.getTime() <= end);
    }

    // Pagination
    const page = Number(dto.page) || 1;
    const limit = Number(dto.limit) || 50;
    const startIndex = (page - 1) * limit;
    const paginated = result.slice(startIndex, startIndex + limit);

    return {
      data: paginated,
      total: result.length,
      page,
      limit,
    };
  }

  async exportCsv(): Promise<string> {
    const logs = await this.readLogs();
    if (logs.length === 0) return 'id,actor,action,target,requestId,createdAt\n';
    
    const header = 'id,actor,action,target,requestId,createdAt\n';
    const rows = logs.map(log => {
      return `${log.id},${log.actor},${log.action},${log.target || ''},${log.requestId || ''},${log.createdAt.toISOString()}`;
    }).join('\n');
    
    return header + rows;
  }

  /**
   * Deletes audit logs older than the retention window (default
   * {@link AUDIT_LOG_RETENTION_DAYS}). Rows at or after the cutoff are kept.
   * The in-memory fallback and the persistent store are both pruned; a store
   * failure is logged but does not throw so retention sweeps stay best-effort.
   */
  async applyRetention(days: number = AUDIT_LOG_RETENTION_DAYS) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    
    const initialCount = this.logs.length;
    this.logs = this.logs.filter(log => log.createdAt >= cutoff);
    const deletedCount = initialCount - this.logs.length;

    try {
      const client = this.supabaseService.getClient();
      const { error } = await client
        .from('admin_audit_logs')
        .delete()
        .lt('created_at', cutoff.toISOString());
      if (error) {
        this.logger.warn(
          `Failed to apply audit retention in store: ${error.message}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Failed to apply audit retention in store: ${(error as Error).message}`,
      );
    }
    
    this.logger.log(`Applied retention policy: deleted ${deletedCount} logs older than ${days} days`);
    return { deletedCount };
  }

  private async readLogs(): Promise<AuditLog[]> {
    try {
      const client = this.supabaseService.getClient();
      const { data, error } = await client
        .from('admin_audit_logs')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      return (data ?? []).map((row) => ({
        id: String(row.id),
        actor: String(row.actor),
        action: String(row.action),
        target: row.target ? String(row.target) : undefined,
        metadata:
          row.metadata && typeof row.metadata === 'object'
            ? (row.metadata as Record<string, unknown>)
            : undefined,
        requestId: row.request_id ? String(row.request_id) : undefined,
        createdAt: new Date(String(row.created_at)),
      }));
    } catch (error) {
      this.logger.warn(
        `Reading audit logs from memory fallback: ${(error as Error).message}`,
      );
      return [...this.logs].sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      );
    }
  }
}

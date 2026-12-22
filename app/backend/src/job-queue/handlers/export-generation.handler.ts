/**
 * Job Queue System - Export Generation Handler
 *
 * Implements the JobHandler interface for export generation jobs.
 * Generates CSV/JSON exports from database queries and delivers via specified method.
 *
 * Requirements: 9.3, 9.4, 9.5, 15.4, 15.5
 */

import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { JobHandler, Job, CancellationToken } from '../types';
import { ExportGenerationPayload } from '../types/job-payloads.types';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationService } from '../../notifications/notification.service';
import { ExportCompletedPayload } from '../../notifications/types/notification.types';
import { ExportStorageService } from '../../exports/export-storage.service';
import { NotificationPreferencesRepository } from '../../notifications/notification-preferences.repository';
import { isDeliverableWebhookUrl } from '../../notifications/webhook-target.util';
import { JobQueueService } from '../job-queue.service';
import { JobType } from '../types';

/**
 * Error thrown for permanent job failures (no retry)
 */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

/**
 * Export Generation Handler
 *
 * Generates CSV/JSON exports from database queries.
 * Checks cancellation token every 1000 records during export generation.
 * Delivers export via specified deliveryMethod (webhook, email, download link).
 */
@Injectable()
export class ExportGenerationHandler implements JobHandler<ExportGenerationPayload> {
  private readonly logger = new Logger(ExportGenerationHandler.name);
  private readonly cancellationCheckInterval = 1000; // Check every 1000 records
  private readonly exportBucket = 'exports';
  private readonly signedUrlExpirySeconds = 15 * 60; // 15 minutes

  constructor(
    private readonly supabase: SupabaseService,
    private readonly notificationService: NotificationService,
    private readonly exportStorageService: ExportStorageService,
    private readonly notificationPrefsRepo: NotificationPreferencesRepository,
    private readonly jobQueueService: JobQueueService,
  ) {}

  /**
   * Execute export generation
   *
   * Generates CSV/JSON export from database queries based on exportType and filters.
   * Checks cancellation token every 1000 records during generation.
   * Delivers export via specified deliveryMethod.
   *
   * @param job - The export generation job
   * @param cancellationToken - Token to check for cancellation
   * @throws PermanentJobError for validation failures
   * @throws Error for transient failures (database errors, delivery failures)
   *
   * **Validates: Requirements 9.3, 9.4, 9.5**
   */
  async execute(job: Job<ExportGenerationPayload>, cancellationToken: CancellationToken): Promise<void> {
    const { userId, exportType, filters, format, deliveryMethod } = job.payload;

    this.logger.log(
      `Generating ${format} export for user ${userId} (type: ${exportType}, jobId: ${job.id})`,
    );

    try {
      // Fetch data based on export type
      const records = await this.fetchExportData(userId, exportType, filters, cancellationToken);

      this.logger.log(
        `Fetched ${records.length} records for export (jobId: ${job.id})`,
      );

      // Generate export file
      const exportData = await this.generateExportFile(records, format, cancellationToken);

      this.logger.log(
        `Generated ${format} export (${exportData.length} bytes, jobId: ${job.id})`,
      );

      // Deliver export via specified method
      await this.deliverExport(
        userId,
        exportType,
        exportData,
        format,
        deliveryMethod,
        records.length,
        job.id,
        cancellationToken,
      );

      this.logger.log(
        `Export delivered successfully via ${deliveryMethod} (jobId: ${job.id})`,
      );
    } catch (error) {
      // Re-throw PermanentJobError as-is
      if (error instanceof PermanentJobError) {
        await this.notifyFailure(userId, exportType, job.id, error);
        throw error;
      }

      // Other errors are transient (database errors, network errors, etc.)
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(
        `Export generation failed (jobId: ${job.id}): ${errorMessage}`,
        error instanceof Error ? error.stack : undefined,
      );
      await this.notifyFailure(userId, exportType, job.id, error);
      throw new Error(`Export generation failed: ${errorMessage}`);
    }
  }

  /**
   * Fetch export data from database
   *
   * Queries the database based on exportType and filters.
   * Checks cancellation token every 1000 records.
   *
   * @param userId - User ID requesting the export
   * @param exportType - Type of data to export
   * @param filters - Filters to apply to the query
   * @param cancellationToken - Token to check for cancellation
   * @returns Array of records to export
   */
  private async fetchExportData(
    userId: string,
    exportType: 'transactions' | 'links' | 'payments',
    filters: Record<string, unknown>,
    cancellationToken: CancellationToken,
  ): Promise<Record<string, unknown>[]> {
    // Check cancellation before starting
    cancellationToken.throwIfCancelled();

    const client = this.supabase.getClient();
    let query;

    // Build query based on export type
    switch (exportType) {
      case 'transactions':
        query = client
          .from('transactions')
          .select('*')
          .eq('user_id', userId);
        break;

      case 'links':
        query = client
          .from('links')
          .select('*')
          .eq('user_id', userId);
        break;

      case 'payments':
        query = client
          .from('payments')
          .select('*')
          .eq('user_id', userId);
        break;

      default:
        throw new PermanentJobError(`Unsupported export type: ${exportType}`);
    }

    // Apply filters
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== null) {
        query = query.eq(key, value);
      }
    }

    // Execute query
    const { data, error } = await query;

    if (error) {
      throw new Error(`Database query failed: ${error.message}`);
    }

    // Check cancellation after fetching data
    cancellationToken.throwIfCancelled();

    return data || [];
  }

  /**
   * Generate export file in specified format
   *
   * Converts records to CSV or JSON format.
   * Checks cancellation token every 1000 records.
   *
   * @param records - Records to export
   * @param format - Output format (csv or json)
   * @param cancellationToken - Token to check for cancellation
   * @returns Export data as string
   */
  private async generateExportFile(
    records: Record<string, unknown>[],
    format: 'csv' | 'json',
    cancellationToken: CancellationToken,
  ): Promise<string> {
    if (format === 'json') {
      // JSON export is simple - just stringify
      cancellationToken.throwIfCancelled();
      return JSON.stringify(records, null, 2);
    }

    // CSV export - process in chunks
    if (records.length === 0) {
      return '';
    }

    const lines: string[] = [];

    // Add header row
    const headers = Object.keys(records[0]);
    lines.push(headers.map(h => this.escapeCsvValue(h)).join(','));

    // Add data rows, checking cancellation every 1000 records
    for (let i = 0; i < records.length; i++) {
      // Check cancellation every 1000 records
      if (i % this.cancellationCheckInterval === 0) {
        cancellationToken.throwIfCancelled();
      }

      const record = records[i];
      const values = headers.map(h => this.escapeCsvValue(String(record[h] ?? '')));
      lines.push(values.join(','));
    }

    return lines.join('\n');
  }

  /**
   * Escape CSV value (handle quotes, commas, newlines)
   */
  private escapeCsvValue(value: string): string {
    if (value.includes(',') || value.includes('"') || value.includes('\n')) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  }

  /**
   * Upload export artifact to private storage bucket and return a short-lived signed URL.
   */
  private async uploadExportArtifact(
    userId: string,
    exportType: string,
    exportData: string,
    format: string,
  ): Promise<{ path: string; signedUrl: string; checksum: string }> {
    const client = this.supabase.getClient();
    const checksum = createHash('sha256').update(exportData).digest('hex');
    const contentType = format === 'json' ? 'application/json' : 'text/csv';
    const path = `${userId}/${exportType}/${Date.now()}-${checksum.slice(0, 12)}.${format}`;

    const { error: uploadError } = await client.storage
      .from(this.exportBucket)
      .upload(path, exportData, {
        contentType,
        upsert: false,
        metadata: { checksum, userId, exportType },
      });

    if (uploadError) {
      throw new Error(`Export upload failed: ${uploadError.message}`);
    }

    const { data: signed, error: signError } = await client.storage
      .from(this.exportBucket)
      .createSignedUrl(path, this.signedUrlExpirySeconds);

    if (signError || !signed?.signedUrl) {
      throw new Error(`Signed URL generation failed: ${signError?.message ?? 'unknown error'}`);
    }

    return { path, signedUrl: signed.signedUrl, checksum };
  }

  /**
   * Deliver export via specified method
   *
   * Supports webhook, email, and download link delivery methods.
   *
   * Email delivery is routed through the notifications module and its
   * versioned template system (BE-101).
   * 
   * @param userId - User ID requesting the export
   * @param exportType - Type of export
   * @param exportData - Export data as string
   * @param format - Export format
   * @param deliveryMethod - How to deliver the export
   * @param recordCount - Number of records included in the export
   * @param jobId - ID of the export generation job
   * @param cancellationToken - Token to check for cancellation
   * @throws Error when email delivery fails (surfaced on the export job record)
   */
  private async deliverExport(
    userId: string,
    exportType: string,
    exportData: string,
    format: string,
    deliveryMethod: 'webhook' | 'email' | 'download',
    recordCount: number,
    jobId: string,
    cancellationToken: CancellationToken,
  ): Promise<void> {
    cancellationToken.throwIfCancelled();

    const { path, signedUrl, checksum } = await this.uploadExportArtifact(
      userId,
      exportType,
      exportData,
      format,
    );

    switch (deliveryMethod) {
      case 'webhook':
        await this.deliverViaWebhook(userId, exportType, path, signedUrl, checksum, format);
      case 'webhook': {
        // Get user's webhook preference
        const webhookPrefs = await this.notificationPrefsRepo.getWebhooksByPublicKey(userId);
        const webhookPref = webhookPrefs.find(
          p => p.enabled && isDeliverableWebhookUrl(p.webhookUrl),
        );

        if (!webhookPref || !webhookPref.webhookUrl) {
          const errorMessage = `No enabled https webhook URL found for user ${userId}`;
          this.logger.error(errorMessage);
          throw new Error(errorMessage);
        }

        // The raw export body is never sent over the webhook. Store the
        // artifact and hand the recipient a time-limited signed download
        // reference instead, so exports containing customer PII are only
        // retrievable by a holder of the scoped, expiring token.
        const { storageKey, sizeBytes } = await this.exportStorageService.uploadArtifact({
          jobId,
          userId,
          content: exportData,
          format: format as 'csv' | 'json',
          exportType,
        });

        const { token, expiresAt } = this.exportStorageService.issueDownloadToken({
          jobId,
          userId,
        });

        // Enqueue webhook delivery job
        await this.jobQueueService.enqueue(JobType.WEBHOOK_DELIVERY, {
          recipientPublicKey: userId,
          webhookUrl: webhookPref.webhookUrl,
          eventType: 'export.completed',
          eventId: `export:${jobId}`,
          // HMAC-sign the delivery using the registered webhook secret.
          signingSecret: webhookPref.webhookSecret,
          // Attribute a permanent delivery failure back to this export job so
          // it is not reported as a successful delivery.
          relatedJobId: jobId,
          payload: {
            exportType,
            format,
            recordCount,
            jobId,
            sizeBytes,
            downloadReference: {
              storageKey,
              userId,
              token,
              tokenExpiresAt: expiresAt,
            },
          },
        });

        this.logger.log(
          `Webhook delivery enqueued for user ${userId} (jobId: ${jobId}, url: ${webhookPref.webhookUrl}, signed: ${webhookPref.webhookSecret ? 'yes' : 'no'}, downloadExpiresAt: ${new Date(expiresAt * 1000).toISOString()})`,
        );
        break;
      }

      case 'email':
        await this.deliverViaEmail(userId, exportType, signedUrl, format);
      case 'email': {
        const payload: ExportCompletedPayload = {
          eventType: 'export.completed',
          eventId: `export:${jobId}`,
          recipientPublicKey: userId,
          title: `Your ${exportType} export is ready`,
          body: `Your ${format.toUpperCase()} export of ${recordCount} ${recordCount === 1 ? 'record' : 'records'} has been generated and is attached to this delivery.`,
          occurredAt: new Date().toISOString(),
          exportType,
          format,
          recordCount,
          jobId,
          metadata: {
            jobId,
            exportType,
            format,
            recordCount,
            sizeBytes: Buffer.byteLength(exportData, 'utf8'),
          },
        };

        const result = await this.notificationService.deliverExportEmail(payload);

        if (!result.delivered) {
          const errorMessage = `Email delivery failed for export (jobId: ${jobId}): ${result.error ?? 'unknown error'}`;
          this.logger.error(errorMessage);
          throw new Error(errorMessage);
        }

        this.logger.log(
          `Export email delivered via template version ${result.templateVersionId ?? 'fallback'} (jobId: ${jobId})`,
        );
        break;
      }

      case 'download':
        this.logger.log(
          `Download link generated for user ${userId} (expires in ${this.signedUrlExpirySeconds}s)`,
        );
      case 'download': {
        // Upload artifact to object storage and issue a signed download token.
        const { storageKey, sizeBytes } = await this.exportStorageService.uploadArtifact({
          jobId,
          userId,
          content: exportData,
          format: format as 'csv' | 'json',
          exportType,
        });

        const { token, expiresAt } = this.exportStorageService.issueDownloadToken({
          jobId,
          userId,
        });

        this.logger.log(
          `Export artifact stored (key=${storageKey}, size=${sizeBytes}B, expiresAt=${new Date(expiresAt * 1000).toISOString()}, jobId=${jobId})`,
        );

        // Notify the user that their download link is ready.
        const downloadPayload: ExportCompletedPayload = {
          eventType: 'export.completed',
          eventId: `export:${jobId}`,
          recipientPublicKey: userId,
          title: `Your ${exportType} export is ready to download`,
          body: `Your ${(format as string).toUpperCase()} export of ${recordCount} ${recordCount === 1 ? 'record' : 'records'} is ready. Use the download token to retrieve it.`,
          occurredAt: new Date().toISOString(),
          exportType,
          format,
          recordCount,
          jobId,
          metadata: {
            jobId,
            exportType,
            format,
            recordCount,
            sizeBytes,
            downloadToken: token,
            tokenExpiresAt: expiresAt,
          },
        };

        await this.notificationService.deliverExportEmail(downloadPayload);
        break;
      }

      default:
        throw new PermanentJobError(`Unsupported delivery method: ${deliveryMethod}`);
    }
  }

  /**
   * Deliver export completion via webhook channel.
   */
  private async deliverViaWebhook(
    userId: string,
    exportType: string,
    path: string,
    signedUrl: string,
    checksum: string,
    format: string,
  ): Promise<void> {
    const client = this.supabase.getClient();
    const { data: prefs } = await client
      .from('notification_preferences')
      .select('webhook_enabled, webhook_url')
      .eq('user_id', userId)
      .maybeSingle();

    // INV-11: respect user preference suppression
    if (prefs && prefs.webhook_enabled === false) {
      this.logger.log(`Webhook delivery suppressed by preference for user ${userId}`);
      return;
    }

    const webhookUrl = prefs?.webhook_url;
    if (!webhookUrl) {
      this.logger.warn(`No webhook URL configured for user ${userId}; skipping webhook delivery`);
      return;
    }

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'export.completed',
        exportType,
        format,
        checksum,
        downloadUrl: signedUrl,
        expiresInSeconds: this.signedUrlExpirySeconds,
      }),
    });

    if (!response.ok) {
      throw new Error(`Webhook delivery failed with status ${response.status}`);
    }
  }

  /**
   * Deliver export completion via email channel.
   */
  private async deliverViaEmail(
    userId: string,
    exportType: string,
    signedUrl: string,
    format: string,
  ): Promise<void> {
    const client = this.supabase.getClient();
    const { data: prefs } = await client
      .from('notification_preferences')
      .select('email_enabled')
      .eq('user_id', userId)
      .maybeSingle();

    // INV-11: respect user preference suppression
    if (prefs && prefs.email_enabled === false) {
      this.logger.log(`Email delivery suppressed by preference for user ${userId}`);
      return;
    }

    const { error } = await client.from('notification_queue').insert({
      user_id: userId,
      channel: 'email',
      template: 'export_ready',
      payload: {
        exportType,
        format,
        downloadUrl: signedUrl,
        expiresInSeconds: this.signedUrlExpirySeconds,
      },
    });

    if (error) {
      throw new Error(`Email notification enqueue failed: ${error.message}`);
    }
  }

  /**
   * Dispatch sanitized failure notification (no raw stack traces or SQL errors).
   */
  private async notifyFailure(
    userId: string,
    exportType: string,
    jobId: string,
    error: unknown,
  ): Promise<void> {
    const errorCode = error instanceof PermanentJobError ? 'EXPORT_VALIDATION_FAILED' : 'EXPORT_GENERATION_FAILED';

    try {
      const client = this.supabase.getClient();
      const { data: prefs } = await client
        .from('notification_preferences')
        .select('email_enabled')
        .eq('user_id', userId)
        .maybeSingle();

      if (prefs && prefs.email_enabled === false) {
        return;
      }

      await client.from('notification_queue').insert({
        user_id: userId,
        channel: 'email',
        template: 'export_failed',
        payload: {
          exportType,
          jobId,
          errorCode,
        },
      });
    } catch (notifyError) {
      this.logger.error(
        `Failed to dispatch export failure notification (jobId: ${jobId})`,
        notifyError instanceof Error ? notifyError.stack : undefined,
      );
    }
  }

  /**
   * Scheduled cleanup: delete expired export objects from storage.
   * Aligns with docs/policies/DATA-RETENTION-PRIVACY-POLICY.md.
   */
  async cleanupExpiredExports(retentionMs: number = 24 * 60 * 60 * 1000): Promise<number> {
    const client = this.supabase.getClient();
    const cutoff = Date.now() - retentionMs;
    let deleted = 0;
  async onFailure(job: Job<ExportGenerationPayload>, error: Error): Promise<void> {
    const { userId, exportType, format } = job.payload;

    const { data: folders, error } = await client.storage.from(this.exportBucket).list('', { limit: 1000 });
    if (error || !folders) {
      this.logger.warn(`Export cleanup listing failed: ${error?.message ?? 'unknown error'}`);
      return 0;
    }

    for (const folder of folders) {
      const { data: files } = await client.storage.from(this.exportBucket).list(folder.name, { limit: 1000 });
      if (!files) continue;

      const expired = files
        .filter(f => {
          const ts = Number(f.name.split('-')[0]);
          return Number.isFinite(ts) && ts < cutoff;
        })
        .map(f => `${folder.name}/${f.name}`);

      if (expired.length > 0) {
        const { error: removeError } = await client.storage.from(this.exportBucket).remove(expired);
        if (!removeError) {
          deleted += expired.length;
        }
      }
    }

    this.logger.log(`Export cleanup removed ${deleted} expired objects`);
    return deleted;
    // Derive a user-safe reason: use only the error message (never the stack
    // trace) and fall back to a generic phrase so internal details are never
    // surfaced to the end user.
    const safeReason =
      error instanceof Error && error.message
        ? error.message.replace(/\s*\n[\s\S]*$/, '') // strip any embedded newlines / stack frames
        : 'An unexpected error occurred';

    await this.notificationService.notifyExportFailed(
      userId,
      job.id,
      exportType,
      format,
      safeReason,
    );
  }
}

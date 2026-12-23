import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import * as client from "prom-client";
import {
  assertMetricLabelsBounded,
  boundedMetricLabel,
} from "./metric-label-guard";

@Injectable()
export class MetricsService implements OnModuleInit {
  private readonly logger = new Logger(MetricsService.name);
  private register: client.Registry;
  private httpRequestDuration: client.Histogram<string>;
  private httpRequestTotal: client.Counter<string>;
  private rateLimitedRequestsTotal: client.Counter<string>;
  private activeConnections: client.Gauge<string>;
  private ingestionLagSeconds: client.Gauge<string>;
  private webhookRetryTotal: client.Counter<string>;
  private webhookDeliveryDuration: client.Histogram<string>;
  private webhookDeliverySuccessRate: client.Gauge<string>;
  private webhookDlqSize: client.Gauge<string>;
  private externalCallDuration: client.Histogram<string>;
  private errorRate: client.Counter<string>;
  private sorobanRpcFailoverTotal: client.Counter<string>;
  private sorobanRpcActiveEndpoint: client.Gauge<string>;
  private sorobanIndexerUnknownSchemaVersion: client.Counter<string>;
  private parityCheckResults: client.Gauge<string>;
  private shadowTrafficRequests: client.Counter<string>;
  private indexerLagLedgers: client.Gauge<string>;
  private indexerLagGuardBlockedRequests: client.Counter<string>;
  private indexerLagGuardStatus: client.Gauge<string>;
  private indexerLagAlertLevel: client.Gauge<string>;
  private abuseSignalsTotal: client.Counter<string>;
  private abuseSignalsHighScore: client.Counter<string>;
  private abuseSignalsByOutcome: client.Counter<string>;
  private abuseScoresHistogram: client.Histogram<string>;
  private outboxDepth: client.Gauge<string>;
  private outboxDispatchLagSeconds: client.Gauge<string>;
  private outboxDispatchTotal: client.Counter<string>;
  private reconciliationDriftActive: client.Gauge<string>;
  private reconciliationConsecutiveFailures: client.Gauge<string>;
  private initialized = false;

  onModuleInit() {
    try {
      this.register = new client.Registry();

      client.collectDefaultMetrics({ register: this.register });

      this.httpRequestDuration = new client.Histogram({
        name: "http_request_duration_seconds",
        help: "Duration of HTTP requests in seconds",
        labelNames: ["method", "route", "status_code"],
        buckets: [0.1, 0.5, 1, 2, 5, 10],
      });

      this.httpRequestTotal = new client.Counter({
        name: "http_requests_total",
        help: "Total number of HTTP requests",
        labelNames: ["method", "route", "status_code"],
      });

      this.rateLimitedRequestsTotal = new client.Counter({
        name: "http_rate_limited_requests_total",
        help: "Total number of requests blocked by rate limiting",
        labelNames: ["method", "route", "group", "key_type"],
      });

      this.activeConnections = new client.Gauge({
        name: "http_active_connections",
        help: "Number of active connections",
      });

      this.ingestionLagSeconds = new client.Gauge({
        name: "ingestion_lag_seconds",
        help: "Lag between current ledger and last ingested ledger in seconds",
        labelNames: ["contract_id"],
      });

      this.webhookRetryTotal = new client.Counter({
        name: "webhook_retry_total",
        help: "Total number of webhook retry attempts",
        labelNames: ["event_type", "status"],
      });

      this.webhookDeliveryDuration = new client.Histogram({
        name: "webhook_delivery_duration_seconds",
        help: "Duration of webhook delivery attempts in seconds",
        labelNames: ["event_type", "status"],
        buckets: [0.1, 0.5, 1, 2, 5, 10],
      });

      this.webhookDeliverySuccessRate = new client.Gauge({
        name: "webhook_delivery_success_rate",
        help: "Ratio (0-1) of successful webhook deliveries over total attempts",
        labelNames: ["webhook_id"],
      });

      this.webhookDlqSize = new client.Gauge({
        name: "webhook_dlq_size",
        help: "Number of webhook deliveries currently in the dead-letter queue",
        labelNames: ["webhook_id"],
      });

      this.externalCallDuration = new client.Histogram({
        name: "external_call_duration_seconds",
        help: "Duration of external API calls in seconds",
        labelNames: ["service", "operation"],
        buckets: [0.1, 0.5, 1, 2, 5, 10, 30],
      });

      this.errorRate = new client.Counter({
        name: "error_total",
        help: "Total number of errors",
        labelNames: ["service", "error_type"],
      });

      this.sorobanRpcFailoverTotal = new client.Counter({
        name: "soroban_rpc_failover_total",
        help: "Total number of Soroban RPC failover events",
        labelNames: ["from_endpoint", "to_endpoint", "reason"],
      });

      this.sorobanRpcActiveEndpoint = new client.Gauge({
        name: "soroban_rpc_active_endpoint",
        help: "Currently active Soroban RPC endpoint (1=active, 0=inactive)",
        labelNames: ["endpoint"],
      });

      this.sorobanIndexerUnknownSchemaVersion = new client.Counter({
        name: "soroban_indexer_unknown_schema_version_total",
        help: "Events skipped because their schema_version exceeds the indexer maximum",
        labelNames: ["event_name", "schema_version"],
      });

      this.parityCheckResults = new client.Gauge({
        name: "environment_parity_check_results",
        help: "Environment parity check results by status",
        labelNames: ["status"],
      });

      this.shadowTrafficRequests = new client.Counter({
        name: "shadow_traffic_requests_total",
        help: "Total number of shadow traffic requests",
        labelNames: ["method", "route", "status_code", "shadow_status"],
      });

      this.indexerLagLedgers = new client.Gauge({
        name: "indexer_lag_ledgers",
        help: "Current indexer lag in ledgers",
      });

      this.indexerLagGuardBlockedRequests = new client.Counter({
        name: "indexer_lag_guard_blocked_requests_total",
        help: "Total number of requests blocked by indexer lag guard",
        labelNames: ["method", "route"],
      });

      this.indexerLagGuardStatus = new client.Gauge({
        name: "indexer_lag_guard_status",
        help: "Indexer lag guard status (0=disabled, 1=enabled, 2=overridden, 3=lagging)",
      });

      this.indexerLagAlertLevel = new client.Gauge({
        name: "indexer_lag_alert_level",
        help: "Committed indexer lag alert level after hysteresis (0=ok, 1=warning, 2=critical)",
      });

      this.abuseSignalsTotal = new client.Counter({
        name: "abuse_signals_total",
        help: "Total number of abuse signals recorded",
        labelNames: ["action_type", "action_outcome"],
      });

      this.abuseSignalsHighScore = new client.Counter({
        name: "abuse_signals_high_score_total",
        help: "Total number of high-score abuse signals (above threshold)",
        labelNames: ["score_range", "top_tag"],
      });

      this.abuseSignalsByOutcome = new client.Counter({
        name: "abuse_signals_by_outcome_total",
        help: "Abuse signals broken down by outcome",
        labelNames: ["outcome"],
      });

      this.abuseScoresHistogram = new client.Histogram({
        name: "abuse_signal_score",
        help: "Distribution of computed abuse scores",
        labelNames: ["action_outcome"],
        buckets: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
      });

      this.outboxDepth = new client.Gauge({
        name: "outbox_depth",
        help: "Number of domain events currently waiting in the outbox for dispatch",
      });

      this.outboxDispatchLagSeconds = new client.Gauge({
        name: "outbox_dispatch_lag_seconds",
        help: "Seconds the oldest undispatched outbox event has been waiting for delivery",
      });

      this.outboxDispatchTotal = new client.Counter({
        name: "outbox_dispatch_total",
        help: "Total outbox dispatch attempts by outcome",
        labelNames: ["event_type", "outcome"],
      });

      this.reconciliationDriftActive = new client.Gauge({
        name: "reconciliation_drift_active",
        help: "Whether the latest reconciliation run exceeded drift thresholds (1) or not (0)",
      });

      this.reconciliationConsecutiveFailures = new client.Gauge({
        name: "reconciliation_consecutive_failures",
        help: "Number of consecutive failed or skipped reconciliation runs",
      });

      this.register.registerMetric(this.httpRequestDuration);
      this.register.registerMetric(this.httpRequestTotal);
      this.register.registerMetric(this.rateLimitedRequestsTotal);
      this.register.registerMetric(this.activeConnections);
      this.register.registerMetric(this.ingestionLagSeconds);
      this.register.registerMetric(this.webhookRetryTotal);
      this.register.registerMetric(this.webhookDeliveryDuration);
      this.register.registerMetric(this.webhookDeliverySuccessRate);
      this.register.registerMetric(this.webhookDlqSize);
      this.register.registerMetric(this.externalCallDuration);
      this.register.registerMetric(this.errorRate);
      this.register.registerMetric(this.sorobanRpcFailoverTotal);
      this.register.registerMetric(this.sorobanRpcActiveEndpoint);
      this.register.registerMetric(this.sorobanIndexerUnknownSchemaVersion);
      this.register.registerMetric(this.parityCheckResults);
      this.register.registerMetric(this.shadowTrafficRequests);
      this.register.registerMetric(this.indexerLagLedgers);
      this.register.registerMetric(this.indexerLagGuardBlockedRequests);
      this.register.registerMetric(this.indexerLagGuardStatus);
      this.register.registerMetric(this.indexerLagAlertLevel);
      this.register.registerMetric(this.abuseSignalsTotal);
      this.register.registerMetric(this.abuseSignalsHighScore);
      this.register.registerMetric(this.abuseSignalsByOutcome);
      this.register.registerMetric(this.abuseScoresHistogram);
      this.register.registerMetric(this.outboxDepth);
      this.register.registerMetric(this.outboxDispatchLagSeconds);
      this.register.registerMetric(this.outboxDispatchTotal);
      this.register.registerMetric(this.reconciliationDriftActive);
      this.register.registerMetric(this.reconciliationConsecutiveFailures);

      // BE-115: fail fast at boot if any registered metric uses a label source
      // that is not covered by the bounded-label policy.
      this.assertAllMetricLabelsBounded();

      this.deletionRequestsTotal = new client.Counter({
        name: "privacy_deletion_requests_total",
        help: "Deletion requests by status and proof source",
        labelNames: ["status", "source"],
      });
      this.deletionProofFailuresTotal = new client.Counter({
        name: "privacy_deletion_proof_failures_total",
        help: "Rejected proof-of-control checks by bounded reason",
        labelNames: ["reason"],
      });
      this.deletionRequestPhaseDuration = new client.Histogram({
        name: "privacy_deletion_request_phase_seconds",
        help: "Duration of deletion request phases",
        labelNames: ["phase"],
        buckets: [0.005, 0.025, 0.1, 0.5, 1, 2.5, 5],
      });
      this.retentionSweepRecordsTotal = new client.Counter({
        name: "privacy_retention_sweep_records_total",
        help: "Retention sweep record outcomes per category",
        labelNames: ["category", "method", "outcome"],
      });
      this.retentionRecordsDue = new client.Gauge({
        name: "privacy_retention_records_due",
        help: "Records due for deletion in the last sweep planning, per category",
        labelNames: ["category"],
      });
      this.retentionSweepDuration = new client.Histogram({
        name: "privacy_retention_sweep_seconds",
        help: "Duration of retention sweeps by mode",
        labelNames: ["mode"],
        buckets: [0.05, 0.25, 1, 5, 15, 60, 300],
      });

      this.register.registerMetric(this.deletionRequestsTotal);
      this.register.registerMetric(this.deletionProofFailuresTotal);
      this.register.registerMetric(this.deletionRequestPhaseDuration);
      this.register.registerMetric(this.retentionSweepRecordsTotal);
      this.register.registerMetric(this.retentionRecordsDue);
      this.register.registerMetric(this.retentionSweepDuration);
      this.cronLockAcquiredTotal = new client.Counter({
        name: "cron_lock_acquired_total",
        help: "Scheduled job runs that acquired the cross-replica lock",
        labelNames: ["job"],
      });
      this.cronLockSkippedTotal = new client.Counter({
        name: "cron_lock_skipped_total",
        help: "Scheduled job ticks skipped because another replica owns the tick or coordination is unavailable",
        labelNames: ["job"],
      });
      this.register.registerMetric(this.cronLockAcquiredTotal);
      this.register.registerMetric(this.cronLockSkippedTotal);

      this.initialized = true;
    } catch {
      this.logger.error("Failed to initialize metrics");
      this.initialized = false;
    }
  }

  /**
   * BE-115: every label name registered on a metric must have a bounded
   * policy (see metric-label-guard.ts). Throws when a new metric is added
   * with an unbounded label source so the test suite catches it immediately.
   */
  private assertAllMetricLabelsBounded(): void {
    for (const metric of this.register.getMetricsAsArray()) {
      const labelNames = (metric as { labelNames?: readonly string[] }).labelNames;
      if (labelNames) {
        assertMetricLabelsBounded(labelNames);
      }
    }
  }

  getRegistry(): client.Registry {
    return this.register;
  }

  recordRequestDuration(
    method: string,
    route: string,
    statusCode: number,
    duration: number,
  ) {
    if (
      !this.initialized ||
      !this.httpRequestDuration ||
      !this.httpRequestTotal
    ) {
      return;
    }

    try {
      this.httpRequestDuration
        .labels(method, route, statusCode.toString())
        .observe(duration);
      this.httpRequestTotal.labels(method, route, statusCode.toString()).inc();
    } catch (error) {}
  }

  incrementActiveConnections() {
    if (!this.initialized || !this.activeConnections) {
      return;
    }

    try {
      this.activeConnections.inc();
    } catch (error) {}
  }

  decrementActiveConnections() {
    if (!this.initialized || !this.activeConnections) {
      return;
    }

    try {
      this.activeConnections.dec();
    } catch (error) {}
  }

  recordRateLimitedRequest(
    method: string,
    route: string,
    group: string,
    keyType: string,
  ) {
    if (!this.initialized || !this.rateLimitedRequestsTotal) {
      return;
    }

    try {
      this.rateLimitedRequestsTotal.labels(method, route, group, keyType).inc();
    } catch (error) {}
  }

  recordIngestionLag(contractId: string, lagSeconds: number) {
    if (!this.initialized || !this.ingestionLagSeconds) {
      return;
    }

    try {
      this.ingestionLagSeconds
        .labels(boundedMetricLabel("contract_id", contractId))
        .set(lagSeconds);
    } catch (error) {}
  }

  recordWebhookRetry(eventType: string, status: string) {
    if (!this.initialized || !this.webhookRetryTotal) {
      return;
    }

    try {
      this.webhookRetryTotal.labels(eventType, status).inc();
    } catch (error) {}
  }

  recordWebhookDeliveryDuration(
    eventType: string,
    status: string,
    duration: number,
  ) {
    if (!this.initialized || !this.webhookDeliveryDuration) {
      return;
    }

    try {
      this.webhookDeliveryDuration.labels(eventType, status).observe(duration);
    } catch (error) {}
  }

  setWebhookDeliverySuccessRate(webhookId: string, rate: number) {
    if (!this.initialized || !this.webhookDeliverySuccessRate) {
      return;
    }
    try {
      this.webhookDeliverySuccessRate.labels(webhookId).set(rate);
    } catch (error) {}
  }

  setWebhookDlqSize(webhookId: string, size: number) {
    if (!this.initialized || !this.webhookDlqSize) {
      return;
    }
    try {
      this.webhookDlqSize.labels(webhookId).set(size);
    } catch (error) {}
  }

  recordExternalCall(service: string, operation: string, duration: number) {
    if (!this.initialized || !this.externalCallDuration) {
      return;
    }

    try {
      this.externalCallDuration.labels(service, operation).observe(duration);
    } catch (error) {}
  }

  recordError(service: string, errorType: string) {
    if (!this.initialized || !this.errorRate) {
      return;
    }

    try {
      this.errorRate.labels(service, errorType).inc();
    } catch (error) {}
  }

  recordSorobanRpcFailover(
    fromEndpoint: string,
    toEndpoint: string,
    reason: string,
  ) {
    if (!this.initialized || !this.sorobanRpcFailoverTotal) {
      return;
    }
    try {
      this.sorobanRpcFailoverTotal
        .labels(
          boundedMetricLabel("from_endpoint", fromEndpoint),
          boundedMetricLabel("to_endpoint", toEndpoint),
          boundedMetricLabel("reason", reason),
        )
        .inc();
    } catch (error) {}
  }

  setSorobanRpcActiveEndpoint(endpoint: string, allEndpoints: string[]) {
    if (!this.initialized || !this.sorobanRpcActiveEndpoint) {
      return;
    }
    try {
      for (const url of allEndpoints) {
        this.sorobanRpcActiveEndpoint
          .labels(boundedMetricLabel("endpoint", url))
          .set(url === endpoint ? 1 : 0);
      }
    } catch (error) {}
  }

  recordUnknownSchemaVersion(eventName: string, schemaVersion: number) {
    if (!this.initialized || !this.sorobanIndexerUnknownSchemaVersion) return;
    try {
      this.sorobanIndexerUnknownSchemaVersion
        .labels(
          boundedMetricLabel("event_name", eventName),
          boundedMetricLabel("schema_version", String(schemaVersion)),
        )
        .inc();
    } catch (error) {}
  }

  recordParityCheckResult(
    checkType: string,
    passed: number,
    failed: number,
    warnings: number,
  ) {
    if (!this.initialized || !this.parityCheckResults) return;
    try {
      this.parityCheckResults.labels("pass").set(passed);
      this.parityCheckResults.labels("fail").set(failed);
      this.parityCheckResults.labels("warning").set(warnings);
    } catch (error) {}
  }

  recordShadowTrafficRequest(
    method: string,
    route: string,
    statusCode: number,
    shadowStatus: "success" | "error" | "skipped",
  ) {
    if (!this.initialized || !this.shadowTrafficRequests) return;
    try {
      this.shadowTrafficRequests
        .labels(method, route, statusCode.toString(), shadowStatus)
        .inc();
    } catch (error) {}
  }

  recordIndexerLag(lagLedgers: number) {
    if (!this.initialized || !this.indexerLagLedgers) return;
    try {
      this.indexerLagLedgers.set(lagLedgers);
    } catch (error) {}
  }

  recordIndexerLagGuardBlockedRequest(method: string, route: string) {
    if (!this.initialized || !this.indexerLagGuardBlockedRequests) return;
    try {
      this.indexerLagGuardBlockedRequests.labels(method, route).inc();
    } catch (error) {}
  }

  setIndexerLagAlertLevel(level: 0 | 1 | 2) {
    if (!this.initialized || !this.indexerLagAlertLevel) return;
    try {
      this.indexerLagAlertLevel.set(level);
    } catch (error) {}
  }

  setIndexerLagGuardStatus(status: 0 | 1 | 2 | 3) {
    if (!this.initialized || !this.indexerLagGuardStatus) return;
    try {
      this.indexerLagGuardStatus.set(status);
    } catch (error) {}
  }

  recordAbuseSignal(
    actionType: string,
    actionOutcome: string,
    score: number,
    tags: string[],
  ) {
    if (!this.initialized) return;
    try {
      this.abuseSignalsTotal?.labels(actionType, actionOutcome).inc();
      this.abuseSignalsByOutcome?.labels(actionOutcome).inc();
      this.abuseScoresHistogram?.labels(actionOutcome).observe(score);

      if (score >= 30) {
        const scoreRange =
          score >= 80 ? "80-100" : score >= 50 ? "50-79" : "30-49";
        const topTag = tags[0] ?? "none";
        this.abuseSignalsHighScore
          ?.labels(scoreRange, boundedMetricLabel("top_tag", topTag))
          .inc();
      }
    } catch (error) {}
  }

  setOutboxDepth(depth: number) {
    if (!this.initialized || !this.outboxDepth) return;
    try {
      this.outboxDepth.set(depth);
    } catch (error) {}
  }

  setOutboxDispatchLagSeconds(lagSeconds: number) {
    if (!this.initialized || !this.outboxDispatchLagSeconds) return;
    try {
      this.outboxDispatchLagSeconds.set(lagSeconds);
    } catch (error) {}
  }

  recordOutboxDispatch(
    eventType: string,
    outcome: "success" | "retry" | "dead",
  ) {
    if (!this.initialized || !this.outboxDispatchTotal) return;
    try {
      this.outboxDispatchTotal.labels(eventType, outcome).inc();
    } catch (error) {}
  }

  /** Set whether the latest reconciliation run exceeded drift thresholds (BE-124). */
  setReconciliationDriftActive(active: 0 | 1) {
    if (!this.initialized || !this.reconciliationDriftActive) return;
    try {
      this.reconciliationDriftActive.set(active);
    } catch (error) {}
  }

  /** Set the current consecutive failed/skipped reconciliation run count (BE-124). */
  setReconciliationConsecutiveFailures(count: number) {
    if (!this.initialized || !this.reconciliationConsecutiveFailures) return;
    try {
      this.reconciliationConsecutiveFailures.set(count);
    } catch (error) {}
  }

  // Privacy: deletion requests and retention sweeps

  recordDeletionRequest(status: string, source: string) {
    if (!this.initialized || !this.deletionRequestsTotal) return;
    try {
      this.deletionRequestsTotal.labels(status, source).inc();
    } catch {}
  }

  recordDeletionProofFailure(reason: "unknown" | "expired" | "invalid_signature") {
    if (!this.initialized || !this.deletionProofFailuresTotal) return;
    try {
      this.deletionProofFailuresTotal.labels(reason).inc();
    } catch {}
  }

  observeDeletionRequestPhase(phase: string, seconds: number) {
    if (!this.initialized || !this.deletionRequestPhaseDuration) return;
    try {
      this.deletionRequestPhaseDuration.labels(phase).observe(seconds);
    } catch {}
  }

  recordRetentionSweepRecord(category: string, method: string, outcome: string) {
    if (!this.initialized || !this.retentionSweepRecordsTotal) return;
    try {
      this.retentionSweepRecordsTotal.labels(category, method, outcome).inc();
    } catch {}
  }

  setRetentionRecordsDue(category: string, count: number) {
    if (!this.initialized || !this.retentionRecordsDue) return;
    try {
      this.retentionRecordsDue.labels(category).set(count);
    } catch {}
  }

  recordCronLock(job: string, outcome: "acquired" | "skipped") {
    if (!this.initialized) return;
    try {
      if (outcome === "acquired") {
        this.cronLockAcquiredTotal?.labels(job).inc();
      } else {
        this.cronLockSkippedTotal?.labels(job).inc();
      }
    } catch {}
  }

  observeRetentionSweepDuration(mode: string, seconds: number) {
    if (!this.initialized || !this.retentionSweepDuration) return;
    try {
      this.retentionSweepDuration.labels(mode).observe(seconds);
    } catch {}
  }
}

/** Bounded outcome codes for blue-green traffic switches (#562). */
export const BLUE_GREEN_SWITCH_OUTCOMES = [
  "success",
  "switch_timeout",
  "switch_malformed_response",
  "switch_uncertain_result",
  "switch_retry",
  "switch_blocked_unready_target",
] as const;

export type BlueGreenSwitchOutcome =
  (typeof BLUE_GREEN_SWITCH_OUTCOMES)[number];

const SLO_STATUS_CODES: Record<string, number> = {
  ok: 0,
  insufficient_data: 1,
  warning: 2,
  critical: 3,
};


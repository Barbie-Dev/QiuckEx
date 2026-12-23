import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { AppConfigService } from "../config";
import { HORIZON_BASE_URLS } from "../config/stellar.config";
import { IndexerCheckpointRepository } from "../ingestion/indexer-checkpoint.repository";
import { MetricsService } from "../metrics/metrics.service";
import { DistributedCronLock } from '../common/locks';

export type IndexerAlertLevel = "ok" | "warning" | "critical";
export type DataFreshness = "live" | "stale";

export interface IndexerLagStatus {
  currentNetworkLedger: number | null;
  lastIndexedLedger: number | null;
  lagLedgers: number | null;
  isLagging: boolean;
  isEnabled: boolean;
  isOverridden: boolean;
  thresholdLedgers: number;
  /** Committed alert level (after sustained-duration hysteresis). */
  alertLevel: IndexerAlertLevel;
  /** `stale` whenever the committed level is above `ok`. */
  dataFreshness: DataFreshness;
  warnLedgers: number;
  criticalLedgers: number;
}

/**
 * A warning clears only once lag falls below this fraction of the warning
 * threshold. A reading that hovers right at the threshold therefore cannot
 * toggle the alert on every poll.
 */
export const INDEXER_LAG_CLEAR_RATIO = 0.8;

@Injectable()
export class IndexerLagService implements OnModuleInit {
  private readonly logger = new Logger(IndexerLagService.name);
  private readonly horizonUrl: string;
  private currentNetworkLedger: number | null = null;
  private lastIndexedLedger: number | null = null;

  /** Alert level that has persisted long enough to be committed. */
  private committedLevel: IndexerAlertLevel = "ok";
  /** Candidate level being observed, and when it first appeared. */
  private pendingLevel: IndexerAlertLevel | null = null;
  private pendingSinceMs = 0;

  constructor(
    private readonly config: AppConfigService,
    private readonly checkpointRepo: IndexerCheckpointRepository,
    private readonly metrics: MetricsService,
  ) {
    this.horizonUrl = HORIZON_BASE_URLS[this.config.network];
  }

  onModuleInit() {
    if (this.config.indexerLagGuardEnabled && !this.config.quickexContractId) {
      // Lag is computed from the ingestion checkpoint, and the checkpoint is
      // keyed by contract. Without a contract id there is no checkpoint to
      // read, `lagLedgers` stays null, and `isLagging` can never become true --
      // i.e. the guard would silently never fire. Fail loudly instead.
      this.logger.warn(
        "Indexer lag guard is enabled but QUICKEX_CONTRACT_ID is not set; " +
          "lag cannot be computed and no indexed-data route will be blocked.",
      );
    }
    this.pollHorizon();
  }

  @Cron(CronExpression.EVERY_MINUTE)
  @DistributedCronLock({ windowMs: 60000 })
  async pollHorizon() {
    try {
      const res = await fetch(`${this.horizonUrl}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`Horizon returned ${res.status}`);
      const body = (await res.json()) as {
        core_latest_ledger?: number;
        history_latest_ledger?: number;
      };
      const ledger = body.core_latest_ledger ?? body.history_latest_ledger;
      if (ledger !== undefined) {
        this.currentNetworkLedger = ledger;
      }
    } catch (error) {
      this.logger.error("Failed to fetch current network ledger", error);
    }

    if (this.config.quickexContractId) {
      try {
        const lastIndexed = await this.checkpointRepo.getLastLedger(
          this.config.quickexContractId,
        );
        if (lastIndexed !== null) {
          this.lastIndexedLedger = lastIndexed;
        }
      } catch (error) {
        this.logger.error("Failed to fetch last indexed ledger", error);
      }
    }

    this.updateMetrics();
  }

  /**
   * Feed one lag reading into the alert state machine.
   *
   * A new level is committed only after it has held continuously for
   * `indexerLagSustainedMs`. A single-poll spike, or RPC jitter that bounces
   * back before the window ends, leaves the committed level unchanged.
   * `nowMs` is injected so the behaviour is deterministic under test.
   */
  evaluateAlertLevel(lagLedgers: number, nowMs: number): IndexerAlertLevel {
    const target = this.targetLevel(lagLedgers);

    if (target === this.committedLevel) {
      this.pendingLevel = null;
      return this.committedLevel;
    }

    if (target !== this.pendingLevel) {
      this.pendingLevel = target;
      this.pendingSinceMs = nowMs;
    }

    if (nowMs - this.pendingSinceMs >= this.config.indexerLagSustainedMs) {
      const previous = this.committedLevel;
      this.committedLevel = target;
      this.pendingLevel = null;
      this.logger.warn(
        `Indexer lag alert level changed ${previous} -> ${target} (lag ${lagLedgers} ledgers)`,
      );
    }

    return this.committedLevel;
  }

  /** Level implied by one reading, given the current committed level. */
  private targetLevel(lagLedgers: number): IndexerAlertLevel {
    const warn = this.config.indexerLagWarnLedgers;
    const critical = this.config.indexerLagCriticalLedgers;

    if (lagLedgers >= critical) return "critical";
    if (lagLedgers >= warn) return "warning";
    // Hysteresis band: stay in an alert state until lag clears the lower bar.
    if (
      this.committedLevel !== "ok" &&
      lagLedgers >= warn * INDEXER_LAG_CLEAR_RATIO
    ) {
      return "warning";
    }
    return "ok";
  }

  /**
   * Operator runbook: docs/runbooks/stalled-event-indexer.md
   * Lag detection, checkpoint inspection, safe restart and dead-letter review.
   * Destructive checkpoint edits require explicit approval and a backup.
   */
  getStatus(): IndexerLagStatus {
    let lagLedgers: number | null = null;
    if (
      this.currentNetworkLedger !== null &&
      this.lastIndexedLedger !== null
    ) {
      lagLedgers = Math.max(
        0,
        this.currentNetworkLedger - this.lastIndexedLedger,
      );
    }

    return {
      currentNetworkLedger: this.currentNetworkLedger,
      lastIndexedLedger: this.lastIndexedLedger,
      lagLedgers,
      isLagging:
        lagLedgers !== null &&
        lagLedgers > this.config.indexerLagThresholdLedgers,
      isEnabled: this.config.indexerLagGuardEnabled,
      isOverridden: this.config.indexerLagGuardOverride,
      thresholdLedgers: this.config.indexerLagThresholdLedgers,
      alertLevel: this.committedLevel,
      dataFreshness: this.committedLevel === "ok" ? "live" : "stale",
      warnLedgers: this.config.indexerLagWarnLedgers,
      criticalLedgers: this.config.indexerLagCriticalLedgers,
    };
  }

  isBlocked(): boolean {
    const status = this.getStatus();
    if (!status.isEnabled) return false;
    if (status.isOverridden) return false;
    return status.isLagging;
  }

  private updateMetrics() {
    const status = this.getStatus();
    if (status.lagLedgers !== null) {
      this.metrics.recordIndexerLag(status.lagLedgers);
      this.evaluateAlertLevel(status.lagLedgers, Date.now());
    }
    this.metrics.setIndexerLagAlertLevel(
      this.committedLevel === "critical" ? 2 : this.committedLevel === "warning" ? 1 : 0,
    );
    if (!status.isEnabled) {
      this.metrics.setIndexerLagGuardStatus(0);
    } else if (status.isOverridden) {
      this.metrics.setIndexerLagGuardStatus(2);
    } else if (status.isLagging) {
      this.metrics.setIndexerLagGuardStatus(3);
    } else {
      this.metrics.setIndexerLagGuardStatus(1);
    }
  }
}

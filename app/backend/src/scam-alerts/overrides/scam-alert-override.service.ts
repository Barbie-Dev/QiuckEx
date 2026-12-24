/**
 * Admin-managed false-positive overrides for scam alerts (issue #747).
 *
 * An override suppresses specific alerts for one verified merchant address, with a
 * mandatory reason and expiry. Rules stay active for everyone else. Every change is
 * audit-logged. Scan-time lookups are served from a short in-memory cache.
 */
import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { StrKey } from "@stellar/stellar-sdk";

import { AuditService } from "../../audit/audit.service";
import {
  NON_OVERRIDABLE_ALERT_TYPES,
  ScamAlertType,
} from "../constants/scam-rules.constants";
import {
  SCAM_OVERRIDE_REPOSITORY,
  ScamAlertOverride,
  ScamAlertOverrideRepository,
} from "./scam-alert-override.repository";

const DAY_MS = 24 * 60 * 60 * 1000;
export const SCAM_OVERRIDE_MAX_TTL_MS = 90 * DAY_MS;
export const SCAM_OVERRIDE_CACHE_TTL_MS = 30_000;
export const SCAM_OVERRIDE_MIN_REASON_LENGTH = 10;

export interface CreateScamAlertOverrideInput {
  merchantAddress?: string;
  ruleIds?: string[] | null;
  reason?: string;
  expiresAt?: string;
  actor: string;
  correlationId?: string;
  now?: number;
}

export interface RevokeScamAlertOverrideInput {
  overrideId: string;
  reason?: string;
  actor: string;
  correlationId?: string;
  now?: number;
}

@Injectable()
export class ScamAlertOverrideService {
  private readonly logger = new Logger(ScamAlertOverrideService.name);
  private readonly cache = new Map<string, { overrides: ScamAlertOverride[]; loadedAt: number }>();

  constructor(
    @Inject(SCAM_OVERRIDE_REPOSITORY) private readonly repository: ScamAlertOverrideRepository,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Overrides in force for an address at `now`, sorted by id so application order is
   * deterministic. A repository failure returns no overrides: alerts are then shown,
   * which is the safe direction.
   */
  async activeOverridesFor(merchantAddress: string, now: number = Date.now()): Promise<ScamAlertOverride[]> {
    let overrides: ScamAlertOverride[];
    const cached = this.cache.get(merchantAddress);
    if (cached && now - cached.loadedAt < SCAM_OVERRIDE_CACHE_TTL_MS) {
      overrides = cached.overrides;
    } else {
      try {
        overrides = await this.repository.listActiveByAddress(merchantAddress);
      } catch (error) {
        this.logger.warn(`Override lookup failed; alerts are not suppressed: ${(error as Error).message}`);
        return [];
      }
      this.cache.set(merchantAddress, { overrides, loadedAt: now });
    }

    return overrides
      .filter((override) => !override.revokedAt && Date.parse(override.expiresAt) > now)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async createOverride(input: CreateScamAlertOverrideInput): Promise<ScamAlertOverride> {
    const now = input.now ?? Date.now();
    const merchantAddress = (input.merchantAddress ?? "").trim();
    if (!StrKey.isValidEd25519PublicKey(merchantAddress)) {
      throw new BadRequestException("merchantAddress must be a valid Stellar public key (G…).");
    }

    const reason = (input.reason ?? "").trim();
    if (reason.length < SCAM_OVERRIDE_MIN_REASON_LENGTH) {
      throw new BadRequestException(
        `An audit reason of at least ${SCAM_OVERRIDE_MIN_REASON_LENGTH} characters is required.`,
      );
    }

    const expiresAtMs = Date.parse(input.expiresAt ?? "");
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      throw new BadRequestException("expiresAt must be a future ISO-8601 timestamp.");
    }
    if (expiresAtMs > now + SCAM_OVERRIDE_MAX_TTL_MS) {
      throw new BadRequestException("expiresAt may be at most 90 days in the future.");
    }

    const ruleIds = this.parseRuleIds(input.ruleIds);

    const override: ScamAlertOverride = {
      id: randomUUID(),
      merchantAddress,
      ruleIds,
      reason,
      createdBy: input.actor,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
    };

    await this.repository.insert(override);
    this.cache.delete(merchantAddress);

    await this.auditService.log(
      input.actor,
      "scam_alert.override.created",
      override.id,
      {
        merchantAddress,
        ruleIds: ruleIds ?? "all_overridable",
        expiresAt: override.expiresAt,
        reason,
      },
      input.correlationId,
    );
    return override;
  }

  async revokeOverride(input: RevokeScamAlertOverrideInput): Promise<ScamAlertOverride> {
    const now = input.now ?? Date.now();
    const existing = await this.repository.findById(input.overrideId);
    if (!existing) {
      throw new NotFoundException({ message: "Unknown scam alert override.", overrideId: input.overrideId });
    }
    if (existing.revokedAt) return existing;

    const reason = (input.reason ?? "").trim();
    if (reason.length < SCAM_OVERRIDE_MIN_REASON_LENGTH) {
      throw new BadRequestException(
        `An audit reason of at least ${SCAM_OVERRIDE_MIN_REASON_LENGTH} characters is required.`,
      );
    }

    const revoked: ScamAlertOverride = {
      ...existing,
      revokedAt: new Date(now).toISOString(),
      revokedBy: input.actor,
      revokeReason: reason,
    };
    await this.repository.update(revoked);
    this.cache.delete(existing.merchantAddress);

    await this.auditService.log(
      input.actor,
      "scam_alert.override.revoked",
      existing.id,
      { merchantAddress: existing.merchantAddress, reason },
      input.correlationId,
    );
    return revoked;
  }

  /** Drops the cached lookup for an address (used after changes made on this replica). */
  invalidate(merchantAddress: string): void {
    this.cache.delete(merchantAddress);
  }

  private parseRuleIds(ruleIds: string[] | null | undefined): ScamAlertType[] | null {
    if (ruleIds === undefined || ruleIds === null) return null;
    if (!Array.isArray(ruleIds) || ruleIds.length === 0) {
      throw new BadRequestException("ruleIds must be a non-empty array, or omitted for all overridable rules.");
    }
    const known = new Set<string>(Object.values(ScamAlertType));
    const parsed: ScamAlertType[] = [];
    for (const id of ruleIds) {
      if (!known.has(id)) {
        throw new BadRequestException(`Unknown rule id: ${id}`);
      }
      const type = id as ScamAlertType;
      if (NON_OVERRIDABLE_ALERT_TYPES.includes(type)) {
        throw new BadRequestException(`Rule ${id} cannot be overridden: it reflects a confirmed threat.`);
      }
      if (!parsed.includes(type)) parsed.push(type);
    }
    return parsed;
  }
}

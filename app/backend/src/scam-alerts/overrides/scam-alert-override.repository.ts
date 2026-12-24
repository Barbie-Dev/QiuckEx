import { Injectable, Logger } from "@nestjs/common";

import { SupabaseService } from "../../supabase/supabase.service";
import type { ScamAlertType } from "../constants/scam-rules.constants";

/** A merchant allowlist entry: suppresses named (or, when ruleIds is null, all overridable) alerts. */
export interface ScamAlertOverride {
  id: string;
  merchantAddress: string;
  /** null = every overridable rule; otherwise only these rule ids. */
  ruleIds: ScamAlertType[] | null;
  reason: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
}

export interface ScamAlertOverrideRepository {
  insert(override: ScamAlertOverride): Promise<void>;
  update(override: ScamAlertOverride): Promise<void>;
  findById(id: string): Promise<ScamAlertOverride | null>;
  /** Non-revoked overrides for an address (expiry is filtered by the caller, against its clock). */
  listActiveByAddress(merchantAddress: string): Promise<ScamAlertOverride[]>;
}

export const SCAM_OVERRIDE_REPOSITORY = Symbol("SCAM_OVERRIDE_REPOSITORY");

/** In-memory repository for unit tests and local development. */
export class InMemoryScamAlertOverrideRepository implements ScamAlertOverrideRepository {
  private readonly rows = new Map<string, ScamAlertOverride>();

  async insert(override: ScamAlertOverride): Promise<void> {
    this.rows.set(override.id, { ...override });
  }

  async update(override: ScamAlertOverride): Promise<void> {
    this.rows.set(override.id, { ...override });
  }

  async findById(id: string): Promise<ScamAlertOverride | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async listActiveByAddress(merchantAddress: string): Promise<ScamAlertOverride[]> {
    return [...this.rows.values()]
      .filter((row) => row.merchantAddress === merchantAddress && row.revokedAt === null)
      .map((row) => ({ ...row }));
  }
}

/** Supabase-backed repository (production). Table: `scam_alert_overrides`. */
@Injectable()
export class SupabaseScamAlertOverrideRepository implements ScamAlertOverrideRepository {
  private readonly logger = new Logger(SupabaseScamAlertOverrideRepository.name);

  constructor(private readonly supabase: SupabaseService) {}

  private get client() {
    return this.supabase.getClient();
  }

  async insert(override: ScamAlertOverride): Promise<void> {
    const { error } = await this.client.from("scam_alert_overrides").insert(this.toRow(override));
    if (error) {
      this.logger.warn(`override insert failed: ${error.message}`);
      throw new Error("SCAM_OVERRIDE_STORE_UNAVAILABLE");
    }
  }

  async update(override: ScamAlertOverride): Promise<void> {
    const { error } = await this.client
      .from("scam_alert_overrides")
      .update(this.toRow(override))
      .eq("id", override.id);
    if (error) {
      this.logger.warn(`override update failed: ${error.message}`);
      throw new Error("SCAM_OVERRIDE_STORE_UNAVAILABLE");
    }
  }

  async findById(id: string): Promise<ScamAlertOverride | null> {
    const { data, error } = await this.client
      .from("scam_alert_overrides")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) throw new Error("SCAM_OVERRIDE_STORE_UNAVAILABLE");
    return data ? this.fromRow(data as Record<string, unknown>) : null;
  }

  async listActiveByAddress(merchantAddress: string): Promise<ScamAlertOverride[]> {
    const { data, error } = await this.client
      .from("scam_alert_overrides")
      .select("*")
      .eq("merchant_address", merchantAddress)
      .is("revoked_at", null);
    if (error) throw new Error("SCAM_OVERRIDE_STORE_UNAVAILABLE");
    return (data ?? []).map((row) => this.fromRow(row as Record<string, unknown>));
  }

  private toRow(override: ScamAlertOverride): Record<string, unknown> {
    return {
      id: override.id,
      merchant_address: override.merchantAddress,
      rule_ids: override.ruleIds,
      reason: override.reason,
      created_by: override.createdBy,
      created_at: override.createdAt,
      expires_at: override.expiresAt,
      revoked_at: override.revokedAt,
      revoked_by: override.revokedBy,
      revoke_reason: override.revokeReason,
    };
  }

  private fromRow(row: Record<string, unknown>): ScamAlertOverride {
    return {
      id: String(row.id),
      merchantAddress: String(row.merchant_address),
      ruleIds: Array.isArray(row.rule_ids) ? (row.rule_ids as ScamAlertType[]) : null,
      reason: String(row.reason),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      revokedAt: (row.revoked_at as string) ?? null,
      revokedBy: (row.revoked_by as string) ?? null,
      revokeReason: (row.revoke_reason as string) ?? null,
    };
  }
}

import type { KeyRotationRecord } from "../usernames/key-rotation.types";
import { Injectable, Logger } from "@nestjs/common";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

import { AppConfigService } from "../config";
import { createTracedFetch } from "../tracing/traced-fetch";
import {
  CORRELATION_ID_HEADER,
  getCurrentCorrelationId,
} from "../common/context/correlation.context";
import {
  EscrowDbStatus,
  EscrowRecord,
  PaymentDbStatus,
  PaymentRecord,
} from "../reconciliation/types/reconciliation.types";
import {
  SupabaseError,
  SupabaseNetworkError,
  SupabaseUniqueConstraintError,
} from "./supabase.errors";

export interface SearchProfileResult {
  id: string;
  username: string;
  public_key: string;
  created_at: string;
  last_active_at: string | null;
  is_public: boolean;
  similarity_score?: number;
}

export interface EditableProfileRecord {
  username: string;
  public_key: string;
  profile_primary_color: string;
  avatar_url: string | null;
  bio: string;
  twitter_handle: string;
  discord_handle: string;
  github_handle: string;
  profile_version: number;
}

export interface TrendingCreatorResult extends SearchProfileResult {
  transaction_volume: number;
  transaction_count: number;
}

export interface FeaturedProfileResult extends SearchProfileResult {
  featured_rank: number | null;
}

/**
 * The editable presentation fields behind `GET`/`PUT /profile`.
 *
 * Mirrors `ProfileCustomization` in `src/usernames/usernames.repository.ts`;
 * kept local to match how every other usernames type is duplicated in this
 * file (see `SearchProfileResult`).
 */
export interface ProfileCustomization {
  primary_color: string | null;
  avatar_url: string | null;
  bio: string | null;
  twitter_handle: string | null;
  discord_handle: string | null;
  github_handle: string | null;
}

export interface ProfileResult extends ProfileCustomization {
  id: string;
  username: string;
  public_key: string;
  created_at: string;
  is_public: boolean;
}

export interface MarketplaceListing {
  id: string;
  username: string;
  seller_public_key: string;
  asking_price: number;
  status: "active" | "sold" | "cancelled";
  created_at: string;
  updated_at: string;
  sold_at: string | null;
  buyer_public_key: string | null;
  final_price: number | null;
  payment_tx_hash?: string | null;
}

export interface MarketplaceBid {
  id: string;
  listing_id: string;
  bidder_public_key: string;
  bid_amount: number;
  status: "pending" | "accepted" | "rejected" | "cancelled";
  payment_tx_hash?: string | null;
  payment_verified_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface VerifiedMarketplacePayment {
  paymentTxHash: string;
  verifiedAmount: number;
  verifiedPayer: string;
  verifiedRecipient: string;
}

export interface VerifiedAssetDbRecord {
  id: string;
  code: string;
  issuer: string | null;
  type: "native" | "credit_alphanum4" | "credit_alphanum12";
  decimals: number;
  icon_url: string | null;
  verified: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Deterministic ascending tiebreaker used when the primary ranking metric
 * (volume, activity timestamp, featured rank) is equal between two rows.
 */
function compareIdsAsc(a: { id: string }, b: { id: string }): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

@Injectable()
export class SupabaseService {
  private readonly logger = new Logger(SupabaseService.name);
  private readonly client: SupabaseClient;

  constructor(private readonly configService: AppConfigService) {
    // Environment variables are validated at startup via Joi schema,
    // so we can safely access them here without null checks
    const url = this.configService.supabaseUrl;
    const anonKey = this.configService.supabaseAnonKey;

    this.client = createClient(url, anonKey, {
      auth: {
        persistSession: false,
      },
      global: {
        // Instruments every PostgREST/RPC call this client makes with a
        // db.* span, so all ~30 query methods below get tracing for free
        // instead of each being wrapped individually.
        fetch: createTracedFetch("db.supabase"),
      },
    });

    this.logger.log("Supabase client initialized successfully");
  }

  /**
   * Wrap the global fetch used by the Supabase client so every outbound request
   * to Supabase carries the current request correlation ID header. Falls back
   * to the native fetch when the correlation ID is unavailable.
   */
  private correlatingFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const correlationId = getCurrentCorrelationId();
    if (!correlationId) return fetch(input, init);

    const headers = new Headers(init?.headers);
    headers.set(CORRELATION_ID_HEADER, correlationId);

    return fetch(input, {
      ...init,
      headers,
    });
  }

  /**
   * Expose the underlying SupabaseClient for direct table access in repositories.
   */
  getClient(): SupabaseClient {
    return this.client;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private handleError(error: any): never {
    if (error?.code === "23505") {
      throw new SupabaseUniqueConstraintError(
        error.message || "Unique constraint violation",
        error,
      );
    }
    // Match common network/timeout issues or PostgREST generic errors
    if (
      error?.message?.toLowerCase().includes("fetch") ||
      error?.message?.toLowerCase().includes("network") ||
      error?.code === "PGRST301"
    ) {
      throw new SupabaseNetworkError(
        error.message || "Network error connecting to Supabase",
        error,
      );
    }
    throw new SupabaseError(
      error?.message || "Unknown Supabase error",
      error?.code,
      error,
    );
  }

  async insertUsername(username: string, publicKey: string): Promise<void> {
    const { error } = await this.client.from("usernames").insert({
      username,
      public_key: publicKey,
    });
    if (error) this.handleError(error);
  }

  /**
   * Atomically claim a username and record the `username.claimed` domain event
   * in the outbox, so the event is durable before it is dispatched. See the
   * `claim_username_with_outbox` Postgres function.
   */
  async claimUsernameWithOutbox(
    username: string,
    publicKey: string,
    eventId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const { error } = await this.client.rpc("claim_username_with_outbox", {
      p_username: username,
      p_public_key: publicKey,
      p_event_id: eventId,
      p_payload: payload,
    });
    if (error) this.handleError(error);
  }

  async countUsernamesByPublicKey(publicKey: string): Promise<number> {
    const { count, error } = await this.client
      .from("usernames")
      .select("*", { count: "exact", head: true })
      .eq("public_key", publicKey);
    if (error) this.handleError(error);
    return count ?? 0;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async listUsernamesByPublicKey(publicKey: string): Promise<any[]> {
    const { data, error } = await this.client
      .from("usernames")
      .select("id, username, public_key, created_at")
      .eq("public_key", publicKey)
      .order("created_at", { ascending: true });
    if (error) this.handleError(error);
    return data ?? [];
  }

  async getProfileSettings(publicKey: string): Promise<EditableProfileRecord[]> {
    const { data, error } = await this.client
      .from("usernames")
      .select("username, public_key, profile_primary_color, avatar_url, bio, twitter_handle, discord_handle, github_handle, profile_version")
      .eq("public_key", publicKey)
      .order("created_at", { ascending: true });
    if (error) this.handleError(error);
    return (data ?? []) as EditableProfileRecord[];
  }

  async updateProfileSettings(
    publicKey: string,
    username: string,
    expectedVersion: number,
    profile: Omit<EditableProfileRecord, "username" | "public_key" | "profile_version">,
  ): Promise<
    | { status: "updated"; profile: EditableProfileRecord }
    | { status: "conflict"; currentVersion: number }
    | { status: "not_found" }
  > {
    const { data, error } = await this.client
      .from("usernames")
      .update({ ...profile, profile_version: expectedVersion + 1 })
      .eq("username", username)
      .eq("public_key", publicKey)
      .eq("profile_version", expectedVersion)
      .select("username, public_key, profile_primary_color, avatar_url, bio, twitter_handle, discord_handle, github_handle, profile_version")
      .maybeSingle();

    if (error) this.handleError(error);
    if (data) {
      return { status: "updated", profile: data as EditableProfileRecord };
    }

    // The conditional update matched no row. Re-read the authoritative version
    // so the client can reconcile; a missing row means the caller does not own it.
    const { data: current, error: lookupError } = await this.client
      .from("usernames")
      .select("username, profile_version")
      .eq("username", username)
      .eq("public_key", publicKey)
      .maybeSingle();
    if (lookupError) this.handleError(lookupError);
    return current
      ? { status: "conflict", currentVersion: (current as { profile_version: number }).profile_version }
      : { status: "not_found" };
  }

  async getKeyRotation(username: string): Promise<KeyRotationRecord | null> {
    const { data, error } = await this.client
      .from("username_key_rotations")
      .select("username, old_public_key, new_public_key, status, announced_at, effective_at, grace_ends_at, activated_at, revoked_at, nonce")
      .eq("username", username)
      .order("announced_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) this.handleError(error);
    if (!data) return null;

    const row = data as Record<string, string | null>;
    return {
      username: row.username as string,
      publicKey: row.old_public_key as string,
      newPublicKey: row.new_public_key as string,
      status: row.status as KeyRotationRecord["status"],
      announcedAt: row.announced_at as string,
      effectiveAt: row.effective_at as string,
      graceEndsAt: row.grace_ends_at,
      activatedAt: row.activated_at,
      revokedAt: row.revoked_at,
      nonce: row.nonce as string,
    };
  }

  /** True when this nonce was already used to announce a rotation for the username. */
  async hasKeyRotationNonce(username: string, nonce: string): Promise<boolean> {
    const { data, error } = await this.client
      .from("username_key_rotations")
      .select("id")
      .eq("username", username)
      .eq("nonce", nonce)
      .limit(1)
      .maybeSingle();
    if (error) this.handleError(error);
    return data !== null;
  }

  /**
   * Insert or update the rotation row for an announcement. The row is keyed by
   * (username, nonce), so later status changes update the same announcement.
   */
  async upsertKeyRotation(record: KeyRotationRecord): Promise<void> {
    const { error } = await this.client
      .from("username_key_rotations")
      .upsert(
        {
          username: record.username,
          old_public_key: record.publicKey,
          new_public_key: record.newPublicKey,
          status: record.status,
          announced_at: record.announcedAt,
          effective_at: record.effectiveAt,
          grace_ends_at: record.graceEndsAt,
          activated_at: record.activatedAt,
          revoked_at: record.revokedAt,
          nonce: record.nonce,
          idempotency_key: `${record.username}:${record.nonce}`,
        },
        { onConflict: "username,nonce" },
      );
    if (error) this.handleError(error);
  }

  async getUsername(username: string): Promise<SearchProfileResult | null> {
    const { data, error } = await this.client
      .from("usernames")
      .select("id, username, public_key, created_at, last_active_at, is_public")
      .eq("username", username.toLowerCase())
      .maybeSingle();

    if (error) this.handleError(error);
    return data as SearchProfileResult | null;
  }


  // ---------------------------------------------------------------------------
  // Reconciliation helpers
  // ---------------------------------------------------------------------------

  async fetchAllEscrows(): Promise<EscrowRecord[]> {
    const { data, error } = await this.client
      .from("escrow_records")
      .select("*")
      .order("updated_at", { ascending: true });
    if (error) this.handleError(error);
    return (data as EscrowRecord[]) ?? [];
  }

  async fetchPendingEscrows(
    statuses: EscrowDbStatus[],
    limit: number,
  ): Promise<EscrowRecord[]> {
    const { data, error } = await this.client
      .from("escrow_records")
      .select("*")
      .in("status", statuses)
      .order("updated_at", { ascending: true })
      .limit(limit);
    if (error) this.handleError(error);
    return (data as EscrowRecord[]) ?? [];
  }

  async fetchAllPayments(): Promise<PaymentRecord[]> {
    const { data, error } = await this.client
      .from("payment_records")
      .select("*")
      .order("updated_at", { ascending: true });
    if (error) this.handleError(error);
    return (data as PaymentRecord[]) ?? [];
  }

  async fetchPendingPayments(
    statuses: PaymentDbStatus[],
    limit: number,
  ): Promise<PaymentRecord[]> {
    const { data, error } = await this.client
      .from("payment_records")
      .select("*")
      .in("status", statuses)
      .order("updated_at", { ascending: true })
      .limit(limit);
    if (error) this.handleError(error);
    return (data as PaymentRecord[]) ?? [];
  }

  async fetchPaidPayments(): Promise<PaymentRecord[]> {
    const { data, error } = await this.client
      .from("payment_records")
      .select("*")
      .eq("status", PaymentDbStatus.Paid)
      .order("created_at", { ascending: false });
    if (error) this.handleError(error);
    return (data as PaymentRecord[]) ?? [];
  }

  async updateEscrowStatus(id: string, status: EscrowDbStatus): Promise<void> {
    const { error } = await this.client
      .from("escrow_records")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", id);
    if (error) this.handleError(error);
  }

  async updatePaymentStatus(
    id: string,
    status: PaymentDbStatus,
  ): Promise<void> {
    const { error } = await this.client
      .from("payment_records")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", id);
    if (error) this.handleError(error);
  }

  async flagIrreconcilableEscrow(id: string, reason: string): Promise<void> {
    const { error } = await this.client
      .from("escrow_records")
      .update({
        status: "irreconcilable",
        reconciliation_note: reason,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id);
    if (error) this.handleError(error);
  }

  async flagIrreconcilablePayment(id: string, reason: string): Promise<void> {
    const { error } = await this.client
      .from("payment_records")
      .update({
        status: "irreconcilable",
        reconciliation_note: reason,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id);
    if (error) this.handleError(error);
  }

  async checkHealth(): Promise<boolean> {
    try {
      const { error } = await this.client
        .from("usernames")
        .select("id")
        .limit(1);
      if (error) {
        this.logger.warn(`Supabase health check failed: ${error.message}`);
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `Supabase health check threw an error: ${(err as Error).message}`,
      );
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Public profile discovery helpers
  // ---------------------------------------------------------------------------

  /**
   * Search for public usernames with fuzzy matching using PostgreSQL trigram similarity
   */
  async searchPublicUsernames(
    query: string,
    limit: number = 10,
  ): Promise<SearchProfileResult[]> {
    const normalizedQuery = query.trim().toLowerCase();

    // Use PostgreSQL word_similarity for fuzzy matching
    // This requires the pg_trgm extension to be enabled
    const { data, error } = await this.client.rpc("search_usernames", {
      search_query: normalizedQuery,
      result_limit: limit,
    });

    if (error) {
      this.logger.warn(
        `PostgreSQL function search_usernames not available, using fallback: ${error.message}`,
      );
      // Fallback: simple LIKE query with wildcards
      return this.searchUsernamesFallback(normalizedQuery, limit);
    }

    // Normalize the RPC result: PostgREST may return `similarity_score` as a
    // string (e.g. numeric columns), so coerce it to a number and guarantee a
    // stable value for every row.
    return (data ?? []).map((row: SearchProfileResult) => ({
      ...row,
      similarity_score:
        row.similarity_score == null
          ? this.calculateSimpleSimilarity(row.username, normalizedQuery)
          : Number(row.similarity_score),
    }));
  }

  /**
   * Fallback search when pg_trgm is not available
   */
  private async searchUsernamesFallback(
    query: string,
    limit: number,
  ): Promise<SearchProfileResult[]> {
    // Escape special characters for LIKE query
    const escapedQuery = query.replace(/[%_]/g, "\\$&");
    const pattern = `%${escapedQuery}%`;

    const { data, error } = await this.client
      .from("usernames")
      .select("id, username, public_key, created_at, last_active_at, is_public")
      .eq("is_public", true)
      .ilike("username", pattern)
      .order("last_active_at", { ascending: false })
      .limit(limit);

    if (error) this.handleError(error);

    // Calculate simple similarity score based on position and length
    return (data ?? [])
      .map((row: SearchProfileResult) => ({
        ...row,
        similarity_score: this.calculateSimpleSimilarity(row.username, query),
      }))
      .sort(
        (a: SearchProfileResult, b: SearchProfileResult) =>
          (b.similarity_score ?? 0) - (a.similarity_score ?? 0),
      );
  }

  /**
   * Calculate simple similarity score (0-100) for fallback search
   */
  private calculateSimpleSimilarity(username: string, query: string): number {
    const lowerUsername = username.toLowerCase();
    const lowerQuery = query.toLowerCase();

    // Exact match
    if (lowerUsername === lowerQuery) return 100;

    // Starts with query
    if (lowerUsername.startsWith(lowerQuery)) return 90;

    // Contains query
    if (lowerUsername.includes(lowerQuery)) return 75;

    // Partial match with some character overlap
    const commonChars = lowerUsername
      .split("")
      .filter((c) => lowerQuery.includes(c)).length;
    const maxLen = Math.max(lowerUsername.length, lowerQuery.length);
    return Math.round((commonChars / maxLen) * 100);
  }

  /**
   * Get trending creators based on transaction volume in a time window
   */
  async getTrendingCreators(
    timeWindowHours: number,
    limit: number = 10,
  ): Promise<TrendingCreatorResult[]> {
    const cutoffTime = new Date();
    cutoffTime.setHours(cutoffTime.getHours() - timeWindowHours);

    // Query payment_records and escrow_records for volume calculation
    const { data: payments, error: paymentsError } = await this.client
      .from("payment_records")
      .select("sender_public_key, receiver_public_key, amount_usd, created_at")
      .gte("created_at", cutoffTime.toISOString())
      .in("status", ["completed", "pending"]);

    if (paymentsError) {
      this.logger.warn(
        `Failed to fetch payment records: ${paymentsError.message}`,
      );
    }

    // Aggregate volumes by public key
    const volumeMap = new Map<string, { volume: number; count: number }>();

    const processTransaction = (publicKey: string, amountUsd: number) => {
      if (!publicKey || amountUsd == null) return;

      const current = volumeMap.get(publicKey) || { volume: 0, count: 0 };
      current.volume += Number(amountUsd) || 0;
      current.count += 1;
      volumeMap.set(publicKey, current);
    };

    (payments ?? []).forEach(
      (payment: {
        sender_public_key: string;
        receiver_public_key: string;
        amount_usd: number;
      }) => {
        processTransaction(payment.sender_public_key, payment.amount_usd);
        processTransaction(payment.receiver_public_key, payment.amount_usd);
      },
    );

    // Rank all candidates by volume first. Slicing to `limit` must happen
    // *after* filtering to public profiles below, otherwise a candidate that
    // ranks in the true top-N of public profiles could be dropped here just
    // because non-public accounts occupied the top volume slots.
    const rankedCandidates = Array.from(volumeMap.entries()).sort(
      (a, b) => b[1].volume - a[1].volume,
    );

    if (rankedCandidates.length === 0) {
      return [];
    }

    const publicKeys = rankedCandidates.map(([key]) => key);
    const { data: profiles, error: profilesError } = await this.client
      .from("usernames")
      .select("id, username, public_key, created_at, last_active_at, is_public")
      .in("public_key", publicKeys)
      .eq("is_public", true);

    if (profilesError) {
      this.logger.warn(`Failed to fetch profiles: ${profilesError.message}`);
      return [];
    }

    const profileByKey = new Map(
      (profiles ?? []).map((profile: SearchProfileResult) => [
        profile.public_key,
        profile,
      ]),
    );

    // Merge volume data with profile data. Ties in volume are broken by `id`
    // so the ranking is deterministic and stable across identical requests.
    return rankedCandidates
      .filter(([key]) => profileByKey.has(key))
      .map(([key, stats]) => {
        const profile = profileByKey.get(key) as SearchProfileResult;
        return {
          ...profile,
          transaction_volume: stats.volume,
          transaction_count: stats.count,
        } as TrendingCreatorResult;
      })
      .sort((a: TrendingCreatorResult, b: TrendingCreatorResult) => {
        const diff = (b.transaction_volume || 0) - (a.transaction_volume || 0);
        return diff !== 0 ? diff : compareIdsAsc(a, b);
      })
      .slice(0, limit);
  }

  /**
   * Update last_active_at timestamp for a username
   */
  async updateUsernameActivity(username: string): Promise<void> {
    const { error } = await this.client
      .from("usernames")
      .update({ last_active_at: new Date().toISOString() })
      .eq("username", username);

    if (error) this.handleError(error);
  }

  /**
   * Get recently active users based on payment activity and profile updates
   */
  async getRecentlyActiveUsers(
    timeWindowHours: number,
    limit: number = 10,
  ): Promise<SearchProfileResult[]> {
    const cutoffTime = new Date();
    cutoffTime.setHours(cutoffTime.getHours() - timeWindowHours);

    // Query payment_records for recent activity
    const { data: payments, error: paymentsError } = await this.client
      .from("payment_records")
      .select("sender_public_key, receiver_public_key, created_at")
      .gte("created_at", cutoffTime.toISOString())
      .in("status", ["completed", "pending"]);

    if (paymentsError) {
      this.logger.warn(
        `Failed to fetch payment records for recently active: ${paymentsError.message}`,
      );
    }

    // Collect all active public keys from payments
    const activePublicKeys = new Set<string>();
    (payments ?? []).forEach(
      (payment: { sender_public_key: string; receiver_public_key: string }) => {
        if (payment.sender_public_key)
          activePublicKeys.add(payment.sender_public_key);
        if (payment.receiver_public_key)
          activePublicKeys.add(payment.receiver_public_key);
      },
    );

    // Also include users with recent profile activity
    const { data: profileActivity, error: profileError } = await this.client
      .from("usernames")
      .select("public_key")
      .gte("last_active_at", cutoffTime.toISOString())
      .eq("is_public", true);

    if (profileError) {
      this.logger.warn(
        `Failed to fetch profile activity: ${profileError.message}`,
      );
    }

    (profileActivity ?? []).forEach((profile: { public_key: string }) => {
      activePublicKeys.add(profile.public_key);
    });

    if (activePublicKeys.size === 0) {
      return [];
    }

    // Fetch public profiles for these active users. We intentionally do not
    // limit or order at the DB level here: `last_active_at` on this table can
    // be stale compared to the payment-derived activity merged in below, so
    // limiting before that merge could drop candidates that actually rank in
    // the true top-N. Ranking and limiting happen after the merge instead.
    const { data: profiles, error: profilesError } = await this.client
      .from("usernames")
      .select("id, username, public_key, created_at, last_active_at, is_public")
      .in("public_key", Array.from(activePublicKeys))
      .eq("is_public", true);

    if (profilesError) {
      this.logger.warn(`Failed to fetch profiles: ${profilesError.message}`);
      return [];
    }

    // Get the most recent activity timestamp for each user
    const activityMap = new Map<string, string>();

    // Process payment activity
    (payments ?? []).forEach(
      (payment: {
        sender_public_key: string;
        receiver_public_key: string;
        created_at: string;
      }) => {
        const timestamp = payment.created_at;
        if (payment.sender_public_key) {
          const current = activityMap.get(payment.sender_public_key);
          if (!current || timestamp > current) {
            activityMap.set(payment.sender_public_key, timestamp);
          }
        }
        if (payment.receiver_public_key) {
          const current = activityMap.get(payment.receiver_public_key);
          if (!current || timestamp > current) {
            activityMap.set(payment.receiver_public_key, timestamp);
          }
        }
      },
    );

    // Merge with profile data and sort by activity. Ties are broken by `id`
    // so the ranking is deterministic and stable across identical requests.
    return (profiles ?? [])
      .map((profile: SearchProfileResult) => ({
        ...profile,
        last_active_at:
          activityMap.get(profile.public_key) || profile.last_active_at,
      }))
      .sort((a: SearchProfileResult, b: SearchProfileResult) => {
        const aTime = new Date(a.last_active_at || a.created_at).getTime();
        const bTime = new Date(b.last_active_at || b.created_at).getTime();
        return bTime !== aTime ? bTime - aTime : compareIdsAsc(a, b);
      })
      .slice(0, limit);
  }

  /**
   * Get curated/featured usernames for discovery, ordered by manual
   * `featured_rank` (ascending, nulls last) with `id` as a deterministic
   * tiebreaker.
   */
  async getFeaturedUsernames(
    limit: number = 10,
  ): Promise<FeaturedProfileResult[]> {
    const { data, error } = await this.client
      .from("usernames")
      .select(
        "id, username, public_key, created_at, last_active_at, is_public, featured_rank",
      )
      .eq("is_public", true)
      .eq("is_featured", true)
      .order("featured_rank", { ascending: true, nullsFirst: false })
      .order("id", { ascending: true })
      .limit(limit);

    if (error) this.handleError(error);

    // Guard: only return rows explicitly marked as featured and normalize
    // `featured_rank` to `number | null` (PostgREST may return it as a string).
    return (data ?? [])
      .filter(
        (row: FeaturedProfileResult & { is_featured?: boolean }) =>
          row.is_featured === true,
      )
      .map((row: FeaturedProfileResult) => ({
        ...row,
        featured_rank:
          row.featured_rank == null ? null : Number(row.featured_rank),
      }));
  }

  /**
   * Fetch a single public profile by username
   */
  async getPublicProfile(
    username: string,
  ): Promise<SearchProfileResult | null> {
    const { data, error } = await this.client
      .from("usernames")
      .select(
        "id, username, public_key, created_at, last_active_at, is_public",
      )
      .eq("username", username)
      .eq("is_public", true)
      .single();

    if (error) {
      if (error.code === "PGRST116") return null; // not found
      this.handleError(error);
    }

    return (data as SearchProfileResult) ?? null;
  }

  /**
   * Fetch the full profile row (including presentation fields) for a public
   * profile. The `is_public = true` filter is baked into the query, so there is
   * no TOCTOU window between a visibility check and the data fetch.
   */
  async getPublicProfileForDisplay(
    username: string,
  ): Promise<ProfileResult | null> {
    const { data, error } = await this.client
      .from("usernames")
      .select(
        "id, username, public_key, created_at, is_public, primary_color, avatar_url, bio, twitter_handle, discord_handle, github_handle",
      )
      .eq("username", username)
      .eq("is_public", true)
      .maybeSingle();

    if (error) this.handleError(error);

    return (data as ProfileResult) ?? null;
  }

  /**
   * Toggle public profile visibility
   */
  async togglePublicProfile(
    username: string,
    isPublic: boolean,
  ): Promise<void> {
    const { error } = await this.client
      .from("usernames")
      .update({
        is_public: isPublic,
        last_active_at: new Date().toISOString(),
      })
      .eq("username", username);

    if (error) this.handleError(error);
  }

  /**
   * Load a profile with its presentation fields, ignoring visibility.
   *
   * Used by `GET /profile`, which the owner calls on their own profile even
   * while `is_public` is false, so the settings page can show current values
   * for a private profile. Ownership is verified by the caller.
   */
  async getProfileForOwner(username: string): Promise<ProfileResult | null> {
    const { data, error } = await this.client
      .from("usernames")
      .select(
        "id, username, public_key, created_at, is_public, primary_color, avatar_url, bio, twitter_handle, discord_handle, github_handle",
      )
      .eq("username", username)
      .maybeSingle();

    if (error) this.handleError(error);

    return (data as ProfileResult) ?? null;
  }

  /**
   * Persist the presentation fields for a profile row and return the new state.
   *
   * Returning the row rather than void lets the controller echo exactly what was
   * persisted, so the client does not have to guess how the database normalized
   * the values.
   */
  async updateProfileCustomization(
    username: string,
    customization: ProfileCustomization,
  ): Promise<ProfileResult | null> {
    const { data, error } = await this.client
      .from("usernames")
      .update({
        primary_color: customization.primary_color,
        avatar_url: customization.avatar_url,
        bio: customization.bio,
        twitter_handle: customization.twitter_handle,
        discord_handle: customization.discord_handle,
        github_handle: customization.github_handle,
        last_active_at: new Date().toISOString(),
      })
      .eq("username", username)
      .select(
        "id, username, public_key, created_at, is_public, primary_color, avatar_url, bio, twitter_handle, discord_handle, github_handle",
      )
      .maybeSingle();

    if (error) this.handleError(error);

    return (data as ProfileResult) ?? null;
  }

  async createListing(
    username: string,
    sellerPublicKey: string,
    askingPrice: number,
  ): Promise<MarketplaceListing> {
    const { data, error } = await this.client
      .from("username_marketplace")
      .insert({
        username,
        seller_public_key: sellerPublicKey,
        asking_price: askingPrice,
      })
      .select()
      .single();
    if (error) this.handleError(error);
    return data as MarketplaceListing;
  }

  async countActiveListingsBySeller(sellerPublicKey: string): Promise<number> {
    const { count, error } = await this.client
      .from("username_marketplace")
      .select("id", { count: "exact", head: true })
      .eq("seller_public_key", sellerPublicKey)
      .eq("status", "active");
    if (error) this.handleError(error);
    return count ?? 0;
  }

  async countPendingBidsByBidder(
    listingId: string,
    bidderPublicKey: string,
  ): Promise<number> {
    const { count, error } = await this.client
      .from("username_bids")
      .select("id", { count: "exact", head: true })
      .eq("listing_id", listingId)
      .eq("bidder_public_key", bidderPublicKey)
      .eq("status", "pending");
    if (error) this.handleError(error);
    return count ?? 0;
  }

  async searchActiveListings(
    query: string,
    limit: number = 10,
  ): Promise<{ listings: MarketplaceListing[]; next_cursor: string | null; has_more: boolean; total: number }> {
    const normalizedQuery = query.trim().toLowerCase();
    const effectiveLimit = Math.min(100, Math.max(1, limit));

    let dbQuery = this.client
      .from("username_marketplace")
      .select("*", { count: "exact" })
      .eq("status", "active");

    if (normalizedQuery) {
      dbQuery = dbQuery.or(`username.ilike.%${normalizedQuery}%,seller_public_key.ilike.%${normalizedQuery}%`);
    }

    const { data, error, count } = await dbQuery
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(effectiveLimit + 1);

    if (error) this.handleError(error);

    const rows = (data ?? []) as MarketplaceListing[];
    const hasMore = rows.length > effectiveLimit;
    const listings = hasMore ? rows.slice(0, effectiveLimit) : rows;

    return {
      listings,
      next_cursor: null,
      has_more: hasMore,
      total: count ?? rows.length,
    };
  }

  /**
   * Query active listings with sort, price range, and username filters,
   * using cursor-based pagination.
   *
   * The cursor filter mirrors the pattern used by `getActiveListings`
   * above rather than the generic `applyCursorFilter` util: it fetches
   * `limit + 1` rows ordered by (sortColumn, id) and decodes an opaque
   * `{ pk, id }` cursor where `pk` is the value of whatever column is
   * currently being sorted on.
   */
  async queryActiveListings(options: {
    limit: number;
    cursor: string | null;
    sortColumn: 'created_at' | 'asking_price';
    ascending: boolean;
    minPrice?: number;
    maxPrice?: number;
    username?: string;
  }): Promise<{ listings: MarketplaceListing[]; next_cursor: string | null; has_more: boolean; total: number }> {
    const effectiveLimit = Math.min(100, Math.max(1, options.limit));
    const { sortColumn, ascending } = options;

    let query = this.client
      .from('username_marketplace')
      .select('*', { count: 'exact' })
      .eq('status', 'active');

    if (options.minPrice !== undefined) {
      query = query.gte('asking_price', options.minPrice);
    }
    if (options.maxPrice !== undefined) {
      query = query.lte('asking_price', options.maxPrice);
    }
    if (options.username) {
      query = query.ilike('username', `%${options.username.trim().toLowerCase()}%`);
    }

    if (options.cursor) {
      try {
        const json = Buffer.from(options.cursor, 'base64url').toString('utf-8');
        const parsed = JSON.parse(json);
        if (typeof parsed.pk === 'string' && typeof parsed.id === 'string') {
          const cmpOp = ascending ? 'gt' : 'lt';
          query = query[cmpOp](sortColumn, parsed.pk).or(
            `${sortColumn}.eq.${parsed.pk},id.${cmpOp}.${parsed.id}`,
          );
        }
      } catch {
        // invalid cursor – start from beginning
      }
    }

    query = query
      .order(sortColumn, { ascending })
      .order('id', { ascending })
      .limit(effectiveLimit + 1);

    const { data, error, count } = await query;
    if (error) this.handleError(error);

    const rows = (data ?? []) as MarketplaceListing[];
    const hasMore = rows.length > effectiveLimit;
    const listings = hasMore ? rows.slice(0, effectiveLimit) : rows;

    let nextCursor: string | null = null;
    if (hasMore && listings.length > 0) {
      const last = listings[listings.length - 1] as unknown as Record<string, unknown>;
      nextCursor = Buffer.from(
        JSON.stringify({ pk: String(last[sortColumn]), id: String(last['id']) }),
        'utf-8',
      ).toString('base64url');
    }

    return {
      listings,
      next_cursor: nextCursor,
      has_more: hasMore,
      total: count ?? 0,
    };
  }

  /**
   * Batch-fetch bids for a set of listing ids, used to attach bid summary
   * data to a page of listings without an N+1 query per listing.
   */
  async getBidsForListingIds(listingIds: string[]): Promise<MarketplaceBid[]> {
    if (listingIds.length === 0) {
      return [];
    }
    const { data, error } = await this.client
      .from('username_bids')
      .select('*')
      .in('listing_id', listingIds);
    if (error) this.handleError(error);
    return (data ?? []) as MarketplaceBid[];
  }

  async getBidsByListingIdPaginated(
    listingId: string,
    limit: number,
    cursor: string | null,
  ): Promise<{ bids: MarketplaceBid[]; next_cursor: string | null; has_more: boolean }> {
    const effectiveLimit = Math.min(100, Math.max(1, limit));

    let query = this.client
      .from('username_bids')
      .select('*')
      .eq('listing_id', listingId);

    if (cursor) {
      try {
        const json = Buffer.from(cursor, 'base64url').toString('utf-8');
        const parsed = JSON.parse(json);
        if (typeof parsed.pk === 'string' && typeof parsed.id === 'string') {
          query = query
            .lt('created_at', parsed.pk)
            .or(`created_at.eq.${parsed.pk},id.lt.${parsed.id}`);
        }
      } catch {
        // invalid cursor
      }
    }

    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(effectiveLimit + 1);

    const { data, error } = await query;
    if (error) this.handleError(error);

    const rows = (data ?? []) as MarketplaceBid[];
    const hasMore = rows.length > effectiveLimit;
    const bids = hasMore ? rows.slice(0, effectiveLimit) : rows;

    let nextCursor: string | null = null;
    if (hasMore && bids.length > 0) {
      const last = bids[bids.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ pk: last.created_at, id: last.id }),
        'utf-8',
      ).toString('base64url');
    }

    return { bids, next_cursor: nextCursor, has_more: hasMore };
  }

  async getListingById(listingId: string): Promise<MarketplaceListing | null> {
    const { data, error } = await this.client
      .from("username_marketplace")
      .select("*")
      .eq("id", listingId)
      .maybeSingle();
    if (error) this.handleError(error);
    return data as MarketplaceListing | null;
  }

  async getActiveListingByUsername(
    username: string,
  ): Promise<MarketplaceListing | null> {
    const { data, error } = await this.client
      .from("username_marketplace")
      .select("*")
      .eq("username", username)
      .eq("status", "active")
      .maybeSingle();
    if (error) this.handleError(error);
    return data as MarketplaceListing | null;
  }

  async cancelListing(listingId: string): Promise<void> {
    const { error } = await this.client
      .from("username_marketplace")
      .update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", listingId);
    if (error) this.handleError(error);
  }

  async placeBid(
    listingId: string,
    bidderPublicKey: string,
    bidAmount: number,
    signature: string,
    signedAt: number,
  ): Promise<MarketplaceBid> {
    const { data, error } = await this.client
      .from("username_bids")
      .insert({
        listing_id: listingId,
        bidder_public_key: bidderPublicKey,
        bid_amount: bidAmount,
        signature,
        signed_at: new Date(signedAt).toISOString(),
      })
      .select()
      .single();
    if (error) this.handleError(error);
    return data as MarketplaceBid;
  }

  async getBidsByListingId(listingId: string): Promise<MarketplaceBid[]> {
    const { data, error } = await this.client
      .from("username_bids")
      .select("*")
      .eq("listing_id", listingId)
      .order("bid_amount", { ascending: false });
    if (error) this.handleError(error);
    return (data ?? []) as MarketplaceBid[];
  }

  async getBidById(bidId: string): Promise<MarketplaceBid | null> {
    const { data, error } = await this.client
      .from("username_bids")
      .select("*")
      .eq("id", bidId)
      .maybeSingle();
    if (error) this.handleError(error);
    return data as MarketplaceBid | null;
  }

  async isMarketplacePaymentTxUsed(
    txHash: string,
    excludeBidId?: string,
  ): Promise<boolean> {
    const normalized = txHash.trim().toLowerCase();
    let query = this.client
      .from("username_bids")
      .select("id")
      .eq("payment_tx_hash", normalized)
      .eq("status", "accepted")
      .limit(1);

    if (excludeBidId) {
      query = query.neq("id", excludeBidId);
    }

    const { data, error } = await query.maybeSingle();
    if (error) this.handleError(error);
    if (data) return true;

    const { data: soldListing, error: listingError } = await this.client
      .from("username_marketplace")
      .select("id")
      .eq("payment_tx_hash", normalized)
      .eq("status", "sold")
      .limit(1)
      .maybeSingle();
    if (listingError) this.handleError(listingError);
    return Boolean(soldListing);
  }

  async acceptBid(
    listingId: string,
    bidId: string,
    sellerPublicKey: string,
    payment: VerifiedMarketplacePayment,
  ): Promise<void> {
    if (
      !payment?.paymentTxHash ||
      !/^[0-9a-f]{64}$/i.test(payment.paymentTxHash.trim())
    ) {
      throw new Error(
        "PAYMENT_REQUIRED: A valid 64-character Stellar transaction hash is required to accept a bid",
      );
    }
    if (
      payment.verifiedAmount === undefined ||
      payment.verifiedAmount === null ||
      !Number.isFinite(payment.verifiedAmount) ||
      payment.verifiedAmount <= 0 ||
      !payment.verifiedPayer ||
      !payment.verifiedRecipient
    ) {
      throw new Error(
        "PAYMENT_NOT_VERIFIED: Verified on-chain payment details are required to accept a bid",
      );
    }

    const { error } = await this.client.rpc("accept_username_bid", {
      p_listing_id: listingId,
      p_bid_id: bidId,
      p_seller_public_key: sellerPublicKey,
      p_payment_tx_hash: payment.paymentTxHash.trim().toLowerCase(),
      p_verified_amount: payment.verifiedAmount,
      p_verified_payer: payment.verifiedPayer,
      p_verified_recipient: payment.verifiedRecipient,
    });
    if (error) this.handleError(error);
  }

  async fetchVerifiedAssets(): Promise<VerifiedAssetDbRecord[]> {
    const { data, error } = await this.client
      .from("verified_assets")
      .select("*")
      .order("code", { ascending: true });
    if (error) this.handleError(error);
    return (data ?? []) as VerifiedAssetDbRecord[];
  }

  async searchVerifiedAssets(query: string): Promise<VerifiedAssetDbRecord[]> {
    const pattern = `%${query.trim().toLowerCase()}%`;
    const { data, error } = await this.client
      .from("verified_assets")
      .select("*")
      .or(`code.ilike.${pattern},issuer.ilike.${pattern}`)
      .order("code", { ascending: true });
    if (error) this.handleError(error);
    return (data ?? []) as VerifiedAssetDbRecord[];
  }

  async upsertVerifiedAsset(asset: {
    code: string;
    issuer: string | null;
    type: "native" | "credit_alphanum4" | "credit_alphanum12";
    decimals: number;
    icon_url: string | null;
    verified: boolean;
  }): Promise<VerifiedAssetDbRecord> {
    let selectQuery = this.client
      .from("verified_assets")
      .select("*")
      .eq("code", asset.code);

    if (asset.issuer === null) {
      selectQuery = selectQuery.is("issuer", null);
    } else {
      selectQuery = selectQuery.eq("issuer", asset.issuer);
    }

    const { data: existing, error: selectError } = await selectQuery.maybeSingle();
    if (selectError) this.handleError(selectError);

    if (existing) {
      const { data, error } = await this.client
        .from("verified_assets")
        .update({
          type: asset.type,
          decimals: asset.decimals,
          icon_url: asset.icon_url,
          verified: asset.verified,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id)
        .select()
        .single();
      if (error) this.handleError(error);
      return data as VerifiedAssetDbRecord;
    } else {
      const { data, error } = await this.client
        .from("verified_assets")
        .insert({
          code: asset.code,
          issuer: asset.issuer,
          type: asset.type,
          decimals: asset.decimals,
          icon_url: asset.icon_url,
          verified: asset.verified,
        })
        .select()
        .single();
      if (error) this.handleError(error);
      return data as VerifiedAssetDbRecord;
    }
  }

  async updateAssetVerificationStatus(
    code: string,
    issuer: string | null,
    verified: boolean,
  ): Promise<VerifiedAssetDbRecord | null> {
    let query = this.client
      .from("verified_assets")
      .update({
        verified,
        updated_at: new Date().toISOString(),
      })
      .eq("code", code);

    if (issuer === null) {
      query = query.is("issuer", null);
    } else {
      query = query.eq("issuer", issuer);
    }

    const { data, error } = await query.select().maybeSingle();
    if (error) this.handleError(error);
    return data as VerifiedAssetDbRecord | null;
  }

  // ---------------------------------------------------------------------------
  // Username on-chain claim reconciliation (issue #193)
  // ---------------------------------------------------------------------------

  /**
   * Paginated list of `claimed` usernames for on-chain reconciliation.
   * `cursor` is the ISO `created_at` timestamp of the last processed row.
   */
  async fetchClaimedUsernames(
    limit: number,
    cursor?: string,
  ): Promise<Array<{ id: string; username: string; public_key: string; created_at: string; last_active_at: string | null }>> {
    let query = this.client
      .from("usernames")
      .select("id, username, public_key, created_at, last_active_at")
      .eq("ownership_status", "claimed")
      .order("created_at", { ascending: true })
      .limit(limit);
    if (cursor) {
      query = query.gt("created_at", cursor);
    }
    const { data, error } = await query;
    if (error) this.handleError(error);
    return (data ?? []) as Array<{ id: string; username: string; public_key: string; created_at: string; last_active_at: string | null }>;
  }

  /**
   * Flag a username for on-chain reconciliation review (account not found on Horizon).
   * Sets `ownership_status = 'flagged'` and records the flag timestamp.
   */
  async flagUsernameForReview(username: string, reason: string): Promise<void> {
    const { error } = await this.client
      .from("usernames")
      .update({ ownership_status: "flagged", squatting_flagged_at: new Date().toISOString() })
      .eq("username", username);
    if (error) this.handleError(error);
    this.logger.log(`Username '${username}' flagged for review: ${reason}`);
  }

  /**
   * Restore a flagged username back to `claimed` status after admin review.
   */
  async unflagUsername(username: string): Promise<void> {
    const { error } = await this.client
      .from("usernames")
      .update({ ownership_status: "claimed", squatting_flagged_at: null })
      .eq("username", username);
    if (error) this.handleError(error);
  }

  /**
   * Return the lightweight ownership/activity state for a single username.
   */
  async getOwnershipStatus(
    username: string,
  ): Promise<{ ownership_status: string; last_active_at: string | null; public_key: string } | null> {
    const { data, error } = await this.client
      .from("usernames")
      .select("ownership_status, last_active_at, public_key")
      .eq("username", username)
      .maybeSingle();
    if (error) this.handleError(error);
    return data as { ownership_status: string; last_active_at: string | null; public_key: string } | null;
  }

  /**
   * Persist a username reconciliation run report for audit / diagnostics.
   * Idempotent on `run_id`.
   */
  async persistUsernameReconciliationRun(report: {
    runId: string;
    startedAt: string;
    completedAt: string;
    durationMs: number;
    processed: number;
    confirmed: number;
    flagged: number;
    skipped: number;
  }): Promise<void> {
    const { error } = await this.client
      .from("username_reconciliation_runs")
      .upsert(
        {
          run_id: report.runId,
          started_at: report.startedAt,
          completed_at: report.completedAt,
          duration_ms: report.durationMs,
          processed: report.processed,
          confirmed: report.confirmed,
          flagged: report.flagged,
          skipped: report.skipped,
          report,
        },
        { onConflict: "run_id" },
      );
    if (error) this.handleError(error);
  }
}

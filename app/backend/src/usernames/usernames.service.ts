import { Inject, Injectable } from "@nestjs/common";
import { decodeCursor } from "../common/pagination/cursor.util";
import { AppConfigService } from "../config";
import { DiscoveryCacheService } from "./cache/discovery-cache.service";
import { buildDeterministicEventId } from "../events/outbox/outbox.types";
import {
  USERNAME_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_PATTERN,
} from "./constants";
import {
  UsernameLimitExceededError,
  UsernameValidationError,
  UsernameErrorCode,
  UsernameClaimInvalidError,
  ProfileVisibilityError,
  ProfileVisibilityErrorCode,
  KeyRotationError,
  KeyRotationErrorCode,
} from "./errors";
import type {
  KeyRotationRecord,
  KeyRotationStatus,
} from "./key-rotation.types";
import { ProfileSettingsDto } from "../dto/username/profile-settings.dto";
import { MetricsService } from "../metrics/metrics.service";

const CLAIM_TOLERANCE_MS = 5 * 60 * 1000;
const CLAIM_PREFIX = "QuickEx username claim";

/** Domain separator for key rotation challenges (issue #742). */
export const KEY_ROTATION_CHALLENGE_PREFIX = "QuickEx username key rotation";
/** Challenge nonces and expiries are valid for at most this long. */
export const KEY_ROTATION_CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Default delay before an announced rotation can be activated. */
export const KEY_ROTATION_DEFAULT_ACTIVATION_DELAY_MS = 24 * 60 * 60 * 1000;

/**
 * Build the challenge both keys must sign. Both signatures cover the same
 * bytes, so a rotation cannot name an address its holder did not approve.
 */
export function buildKeyRotationChallenge(input: {
  username: string;
  oldKey: string;
  newKey: string;
  nonce: string;
  expiresAt: string;
}): string {
  return [
    KEY_ROTATION_CHALLENGE_PREFIX,
    input.username,
    input.oldKey,
    input.newKey,
    input.nonce,
    input.expiresAt,
  ].join("\n");
}

function verifyDetachedSignature(
  publicKey: string,
  message: string,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  try {
    return Keypair.fromPublicKey(publicKey).verify(
      Buffer.from(message, "utf8"),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** Shorten a Stellar key for audit logs. Routing keeps the full key. */
function truncateKeyForLog(key: string): string {
  return key.length <= 8 ? key : `${key.slice(0, 4)}...${key.slice(-4)}`;
}

type DiscoveryOperation =
  | "search"
  | "trending"
  | "recently_active"
  | "featured";
import {
  USERNAMES_REPOSITORY,
  type UsernamesRepository,
  type SearchProfileResult,
  type TrendingCreatorResult,
  type FeaturedProfileResult,
  type MarketplaceListing,
  type UsernameRow,
  type ProfileCustomization,
  type ProfileResult,
} from "./usernames.repository";
import type { UpdateProfileDto } from "../dto/profile/update-profile.dto";
import { ProfileResponseDto, toProfileResponse } from "../dto/profile/profile-response.dto";

/**
 * Pick the value to persist for one field of a partial profile update.
 *
 * `undefined` means the caller did not mention the field, so the stored value
 * is kept. `null` means the caller cleared it. The DTO has already collapsed
 * `""` to `null` and trimmed the rest, so the stored value never changes shape.
 */
function resolveField(
  submitted: string | null | undefined,
  stored: string | null,
): string | null {
  return submitted === undefined ? stored : submitted;
}

@Injectable()
export class UsernamesService {
  private readonly logger = new Logger(UsernamesService.name);

  constructor(
    @Inject(USERNAMES_REPOSITORY)
    private readonly usernamesRepository: UsernamesRepository,
    private readonly config: AppConfigService,
    private readonly cache: DiscoveryCacheService,
    private readonly rankingService: UsernameRankingService,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Emit structured logs and metrics for a discovery call without logging PII.
   * `queryHash` is a hashed form of any user-supplied query string.
   */
  private recordDiscovery(
    operation: DiscoveryOperation,
    startedAt: number,
    outcome: {
      cacheHit: boolean;
      resultCount: number;
      queryHash?: string;
      failureReason?: string;
    },
  ): void {
    const latencyMs = Date.now() - startedAt;
    const status = outcome.failureReason ? "failure" : "success";
    const labels = {
      operation,
      status,
      cache: outcome.cacheHit ? "hit" : "miss",
    };

    this.metrics.incrementCounter("discovery_requests_total", 1, labels);
    this.metrics.observeHistogram(
      "discovery_request_duration_ms",
      latencyMs,
      labels,
    );
    this.metrics.observeHistogram(
      "discovery_result_count",
      outcome.resultCount,
      labels,
    );

    if (outcome.failureReason) {
      this.metrics.incrementCounter("discovery_failures_total", 1, {
        operation,
        reason: outcome.failureReason,
      });
    }

    this.logger.log({
      event: "discovery_call",
      operation,
      status,
      cache: labels.cache,
      latencyMs,
      resultCount: outcome.resultCount,
      queryHash: outcome.queryHash,
      failureReason: outcome.failureReason,
    });
  }

  /**
   * Normalize username for storage (lowercase).
   */
  normalizeUsername(username: string): string {
    return username.trim().toLowerCase();
  }

  /**
   * Validate format server-side (length and pattern). DTO already validates; this is a safeguard.
   */
  validateFormat(username: string): void {
    const normalized = this.normalizeUsername(username);
    if (
      normalized.length < USERNAME_MIN_LENGTH ||
      normalized.length > USERNAME_MAX_LENGTH
    ) {
      throw new UsernameValidationError(
        UsernameErrorCode.INVALID_FORMAT,
        `Username must be between ${USERNAME_MIN_LENGTH} and ${USERNAME_MAX_LENGTH} characters`,
        "username",
      );
    }
    if (!USERNAME_PATTERN.test(normalized)) {
      throw new UsernameValidationError(
        UsernameErrorCode.INVALID_FORMAT,
        `Username must contain only lowercase letters, numbers, and underscores`,
        "username",
      );
    }
  }

  async create(username: string, publicKey: string): Promise<{ ok: true }> {
    const normalized = this.normalizeUsername(username);
    this.validateFormat(username);

    const maxPerWallet = this.config.maxUsernamesPerWallet;
    if (typeof maxPerWallet === "number" && maxPerWallet > 0) {
      const count = await this.countByPublicKey(publicKey);
      if (count >= maxPerWallet) {
        throw new UsernameLimitExceededError(publicKey, maxPerWallet);
      }
    }

    await this.usernamesRepository.claimUsernameWithOutbox(
      normalized,
      publicKey,
      buildDeterministicEventId("username.claimed", normalized),
      {
        username: normalized,
        publicKey,
        timestamp: new Date().toISOString(),
      },
    );

    return { ok: true };
  }

  async verifyAndCreateClaim(
    username: string,
    signature: string,
    publicKey: string,
  ): Promise<{ ok: true }> {
    const normalized = this.normalizeUsername(username);
    this.validateFormat(username);

    const separator = signature.indexOf(".");
    if (separator <= 0 || separator === signature.length - 1) {
      throw new UsernameClaimInvalidError();
    }

    const timestamp = signature.slice(0, separator);
    const encodedSignature = signature.slice(separator + 1);
    const timestampMs = Number(timestamp);
    if (!Number.isSafeInteger(timestampMs) || Math.abs(Date.now() - timestampMs) > CLAIM_TOLERANCE_MS) {
      throw new UsernameClaimInvalidError("Username claim signature has expired");
    }

    let verified = false;
    try {
      const keypair = Keypair.fromPublicKey(publicKey);
      verified = keypair.verify(
        Buffer.from(`${CLAIM_PREFIX}\n${normalized}\n${timestamp}`, "utf8"),
        Buffer.from(encodedSignature, "base64"),
      );
    } catch {
      throw new UsernameClaimInvalidError();
    }
    if (!verified) throw new UsernameClaimInvalidError();

    try {
      const horizonUrl = this.config.horizonUrl ??
        (this.config.network === "mainnet"
          ? "https://horizon.stellar.org"
          : "https://horizon-testnet.stellar.org");
      await new Horizon.Server(horizonUrl).loadAccount(publicKey);
    } catch {
      throw new UsernameClaimInvalidError("Claiming account was not found on the Stellar network");
    }

    return this.create(normalized, publicKey);
  }

  /**
   * Count usernames registered for a wallet (for limit enforcement).
   */
  async countByPublicKey(publicKey: string): Promise<number> {
    return this.usernamesRepository.countUsernamesByPublicKey(publicKey);
  }

  /**
   * List usernames for a wallet.
   */
  async listByPublicKey(publicKey: string): Promise<UsernameRow[]> {
    return this.usernamesRepository.listUsernamesByPublicKey(publicKey);
  }

  async getProfileSettings(publicKey: string): Promise<EditableProfileRecord[]> {
    return this.supabase.getProfileSettings(publicKey);
  }

  async updateProfileSettings(
    dto: ProfileSettingsDto,
  ): Promise<
    | { status: "updated"; profile: EditableProfileRecord }
    | { status: "conflict"; currentVersion: number }
    | { status: "not_found" }
  > {
    const normalized = this.normalizeUsername(dto.username);
    const startedAt = Date.now();

    // Enforce ownership: the caller must own the username they are editing.
    const owned = await this.listByPublicKey(dto.publicKey);
    const existing = owned.find((u) => u.username === normalized);

    if (!existing) {
      this.logProfileUpdate("not_found", normalized, dto.publicKey, startedAt, {
        reason: "ownership_or_missing",
      });
      return { status: "not_found" };
    }

    const current = await this.supabase.getProfileSettings(dto.publicKey);
    const currentRecord = current.find((p) => p.username === normalized);

    if (!currentRecord) {
      this.logProfileUpdate("not_found", normalized, dto.publicKey, startedAt, {
        reason: "settings_missing",
      });
      return { status: "not_found" };
    }

    const nextSettings = {
      profile_primary_color: dto.primaryColor,
      avatar_url: dto.avatarUrl?.trim() || null,
      bio: dto.bio,
      twitter_handle: dto.twitterHandle,
      discord_handle: dto.discordHandle,
      github_handle: dto.githubHandle,
    };

    // Idempotency: identical payload at the same version is a no-op.
    if (
      currentRecord.profile_version === dto.version &&
      this.isSameProfileSettings(currentRecord, nextSettings)
    ) {
      this.logProfileUpdate("noop", normalized, dto.publicKey, startedAt, {
        version: dto.version,
      });
      return { status: "updated", profile: currentRecord };
    }

    // Optimistic concurrency: only apply when the stored version matches.
    if (currentRecord.profile_version !== dto.version) {
      this.logProfileUpdate("conflict", normalized, dto.publicKey, startedAt, {
        expectedVersion: dto.version,
        actualVersion: currentRecord.profile_version,
      });
      return { status: "conflict", currentVersion: currentRecord.profile_version };
    }

    const result = await this.supabase.updateProfileSettings(
      dto.publicKey,
      normalized,
      dto.version,
      nextSettings,
    );

    if (result.status === "updated") {
      this.logProfileUpdate("updated", normalized, dto.publicKey, startedAt, {
        version: dto.version,
        nextVersion: dto.version + 1,
      });
    } else {
      this.logProfileUpdate(result.status, normalized, dto.publicKey, startedAt, {
        expectedVersion: dto.version,
      });
    }

    return result;
  }

  /**
   * Compare persisted profile settings against an incoming payload to detect
   * idempotent (no-op) updates.
   */
  private isSameProfileSettings(
    current: EditableProfileRecord,
    next: {
      profile_primary_color: string | null;
      avatar_url: string | null;
      bio: string | null;
      twitter_handle: string | null;
      discord_handle: string | null;
      github_handle: string | null;
    },
  ): boolean {
    const normalize = (value: string | null | undefined) =>
      value === undefined || value === null || value === "" ? null : value;

    return (
      normalize(current.profile_primary_color) ===
        normalize(next.profile_primary_color) &&
      normalize(current.avatar_url) === normalize(next.avatar_url) &&
      normalize(current.bio) === normalize(next.bio) &&
      normalize(current.twitter_handle) === normalize(next.twitter_handle) &&
      normalize(current.discord_handle) === normalize(next.discord_handle) &&
      normalize(current.github_handle) === normalize(next.github_handle)
    );
  }

  /**
   * Structured logging/metrics for profile settings updates.
   */
  private logProfileUpdate(
    outcome: "updated" | "conflict" | "not_found" | "noop",
    username: string,
    publicKey: string,
    startedAt: number,
    extra: Record<string, unknown> = {},
  ): void {
    const payload = {
      event: "profile_settings_update",
      outcome,
      username,
      publicKey,
      durationMs: Date.now() - startedAt,
      ...extra,
    };
    if (outcome === "updated" || outcome === "noop") {
      this.logger.log(payload);
    } else {
      this.logger.warn(payload);
    }
  }

  async searchDiscovery(
    query: string,
    limit: number = 10,
    cursor?: string,
  ): Promise<{ results: Array<{ kind: 'profile' | 'listing'; id: string; username: string; publicKey?: string; sellerPublicKey?: string; similarityScore?: number; askingPrice?: number; status?: string; lastActiveAt?: string; createdAt: string; }>; total: number; next_cursor: string | null; has_more: boolean; empty: boolean }> {
    const normalizedQuery = this.normalizeUsername(query);

    if (!normalizedQuery || normalizedQuery.length < 2) {
      return {
        results: [],
        total: 0,
        next_cursor: null,
        has_more: false,
        empty: true,
      };
    }

    const effectiveLimit = Math.min(100, Math.max(1, limit));
    const decodedCursor = cursor ? decodeCursor(cursor) : null;
    const fetchWindow = decodedCursor ? 100 : effectiveLimit + 1;

    const [profilesResult, listingsResult] = await Promise.all([
      this.usernamesRepository.searchPublicUsernames(normalizedQuery, fetchWindow),
      this.usernamesRepository.searchActiveListings(normalizedQuery, fetchWindow),
    ]);

    const profileResults = profilesResult.map((profile) => ({
      kind: 'profile' as const,
      id: profile.id,
      username: profile.username,
      publicKey: profile.public_key,
      similarityScore: profile.similarity_score,
      lastActiveAt: profile.last_active_at || profile.created_at,
      createdAt: profile.created_at,
    }));

    const listingResults = listingsResult.listings.map((listing: MarketplaceListing) => ({
      kind: 'listing' as const,
      id: listing.id,
      username: listing.username,
      sellerPublicKey: listing.seller_public_key,
      askingPrice: listing.asking_price,
      status: listing.status,
      createdAt: listing.created_at,
    }));

    // Apply configurable ranking weights (loaded from feature_flags, cached 60 s).
    const weights = await this.rankingService.getWeights();
    const combined = this.rankingService.rank(
      [...profileResults, ...listingResults],
      weights,
    );

    const hasMore = combined.length > effectiveLimit;
    const data = hasMore ? combined.slice(0, effectiveLimit) : combined;

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const last = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ pk: last.createdAt, id: last.id }),
        'utf-8',
      ).toString('base64url');
    }

    return {
      results: data,
      total: combined.length,
      next_cursor: nextCursor,
      has_more: hasMore,
      empty: data.length === 0,
    };
  }

  /**
   * Search for public usernames with fuzzy matching.
   * Returns profiles sorted by similarity score.
   */
  async searchPublicUsernames(
    query: string,
    limit: number = 10,
    cursor?: string,
  ): Promise<{ data: SearchProfileResult[]; next_cursor: string | null; has_more: boolean }> {
    const startedAt = Date.now();
    const normalizedQuery = this.normalizeUsername(query);
    const queryHash = hashForLog(normalizedQuery);

    const decodedCursor = cursor ? decodeCursor(cursor) : null;

    if (!normalizedQuery || normalizedQuery.length < 2) {
      this.recordDiscovery("search", startedAt, {
        cacheHit: false,
        resultCount: 0,
        queryHash,
        failureReason: "invalid_query",
      });
      throw new UsernameValidationError(
        UsernameErrorCode.INVALID_FORMAT,
        "Search query must be at least 2 characters",
        "query",
      );
    }

    const effectiveLimit = Math.min(100, Math.max(1, limit));
    const fetchWindow = decodedCursor ? 100 : effectiveLimit + 1;

    const cachedResults = this.cache.getSearchResults(normalizedQuery, fetchWindow);
    let results: SearchProfileResult[];
    let cacheHit = false;
    if (cachedResults) {
      results = cachedResults;
      cacheHit = true;
    } else {
      results = await this.usernamesRepository.searchPublicUsernames(
        normalizedQuery,
        fetchWindow,
      );
      this.cache.setSearchResults(normalizedQuery, fetchWindow, results);
    }

    let windowed = results;
    if (decodedCursor) {
      const cursorIndex = results.findIndex(
        (row) =>
          row.id === decodedCursor.id && row.created_at === decodedCursor.pk,
      );
      if (cursorIndex >= 0) {
        windowed = results.slice(cursorIndex + 1);
      } else {
        // Fallback comparator for cursor continuity when the exact row is no longer in range.
        windowed = results.filter(
          (row) =>
            row.created_at < decodedCursor.pk ||
            (row.created_at === decodedCursor.pk && row.id < decodedCursor.id),
        );
      }
    }

    const hasMore = windowed.length > effectiveLimit;
    const data = hasMore ? windowed.slice(0, effectiveLimit) : windowed;

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const last = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ pk: last.created_at, id: last.id }),
        "utf-8",
      ).toString("base64url");
    }

    // Update activity timestamp for clicked results (async, non-blocking)
    if (data.length > 0) {
      this.usernamesRepository.updateUsernameActivity(data[0].username).catch(() => {
        // Ignore errors - activity tracking is best-effort
      });
    }

    this.recordDiscovery("search", startedAt, {
      cacheHit,
      resultCount: data.length,
      queryHash,
    });

    return { data, next_cursor: nextCursor, has_more: hasMore };
  }

  /**
   * Get trending creators based on transaction volume.
   * Defaults to last 24 hours, configurable via timeWindowHours.
   */
  async getTrendingCreators(
    timeWindowHours: number = 24,
    limit: number = 10,
    cursor?: string,
  ): Promise<{ data: TrendingCreatorResult[]; next_cursor: string | null; has_more: boolean }> {
    const startedAt = Date.now();
    const decodedCursor = cursor ? decodeCursor(cursor) : null;

    if (timeWindowHours < 1 || timeWindowHours > 720) {
      this.recordDiscovery("trending", startedAt, {
        cacheHit: false,
        resultCount: 0,
        failureReason: "invalid_time_window",
      });
      throw new UsernameValidationError(
        UsernameErrorCode.INVALID_FORMAT,
        "Time window must be between 1 and 720 hours",
        "timeWindowHours",
      );
    }

    const effectiveLimit = Math.min(100, Math.max(1, limit));
    const fetchWindow = decodedCursor ? 100 : effectiveLimit + 1;

    const cachedResults = this.cache.getTrendingResults(timeWindowHours, fetchWindow);
    let results: TrendingCreatorResult[];
    let cacheHit = false;
    if (cachedResults) {
      results = cachedResults;
      cacheHit = true;
    } else {
      results = await this.usernamesRepository.getTrendingCreators(
        timeWindowHours,
        fetchWindow,
      );
      this.cache.setTrendingResults(timeWindowHours, fetchWindow, results);
    }

    let windowed = results;
    if (decodedCursor) {
      const cursorVolume = Number(decodedCursor.pk);
      const cursorIndex = results.findIndex(
        (row) =>
          row.id === decodedCursor.id &&
          row.transaction_volume === cursorVolume,
      );
      if (cursorIndex >= 0) {
        windowed = results.slice(cursorIndex + 1);
      } else {
        // Fallback comparator for cursor continuity when the exact row is no
        // longer in range (matches the volume DESC, id ASC ranking order).
        windowed = results.filter((row) =>
          row.transaction_volume !== cursorVolume
            ? row.transaction_volume < cursorVolume
            : row.id > decodedCursor.id,
        );
      }
    }

    const hasMore = windowed.length > effectiveLimit;
    const data = hasMore ? windowed.slice(0, effectiveLimit) : windowed;

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const last = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ pk: String(last.transaction_volume), id: last.id }),
        "utf-8",
      ).toString("base64url");
    }

    this.recordDiscovery("trending", startedAt, {
      cacheHit,
      resultCount: data.length,
    });

    return { data, next_cursor: nextCursor, has_more: hasMore };
  }

  /**
   * Get recently active users based on payment activity and profile updates.
   * Defaults to last 24 hours, configurable via timeWindowHours.
   */
  async getRecentlyActiveUsers(
    timeWindowHours: number = 24,
    limit: number = 10,
    cursor?: string,
  ): Promise<{ data: SearchProfileResult[]; next_cursor: string | null; has_more: boolean }> {
    const startedAt = Date.now();
    const decodedCursor = cursor ? decodeCursor(cursor) : null;

    if (timeWindowHours < 1 || timeWindowHours > 168) {
      this.recordDiscovery("recently_active", startedAt, {
        cacheHit: false,
        resultCount: 0,
        failureReason: "invalid_time_window",
      });
      throw new UsernameValidationError(
        UsernameErrorCode.INVALID_FORMAT,
        "Time window must be between 1 and 168 hours",
        "timeWindowHours",
      );
    }

    const effectiveLimit = Math.min(100, Math.max(1, limit));
    const fetchWindow = decodedCursor ? 100 : effectiveLimit + 1;

    const cachedResults = this.cache.getRecentlyActiveResults(timeWindowHours, fetchWindow);
    let results: SearchProfileResult[];
    let cacheHit = false;
    if (cachedResults) {
      results = cachedResults;
      cacheHit = true;
    } else {
      results = await this.usernamesRepository.getRecentlyActiveUsers(
        timeWindowHours,
        fetchWindow,
      );
      this.cache.setRecentlyActiveResults(timeWindowHours, fetchWindow, results);
    }

    let windowed = results;
    if (decodedCursor) {
      const cursorIndex = results.findIndex(
        (row) =>
          row.id === decodedCursor.id &&
          (row.last_active_at || row.created_at) === decodedCursor.pk,
      );
      if (cursorIndex >= 0) {
        windowed = results.slice(cursorIndex + 1);
      } else {
        // Fallback comparator for cursor continuity when the exact row is no
        // longer in range (matches the last_active_at DESC, id ASC ranking).
        windowed = results.filter((row) => {
          const rowKey = row.last_active_at || row.created_at;
          return rowKey !== decodedCursor.pk
            ? rowKey < decodedCursor.pk
            : row.id > decodedCursor.id;
        });
      }
    }

    const hasMore = windowed.length > effectiveLimit;
    const data = hasMore ? windowed.slice(0, effectiveLimit) : windowed;

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const last = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          pk: last.last_active_at || last.created_at,
          id: last.id,
        }),
        "utf-8",
      ).toString("base64url");
    }

    this.recordDiscovery("recently_active", startedAt, {
      cacheHit,
      resultCount: data.length,
    });

    return { data, next_cursor: nextCursor, has_more: hasMore };
  }

  /**
   * Get curated/featured creators for discovery.
   * Ordered by manual `featured_rank` (ascending, nulls last) with `id` as a
   * deterministic tiebreaker.
   */
  async getFeaturedCreators(
    limit: number = 10,
    cursor?: string,
  ): Promise<{ data: FeaturedProfileResult[]; next_cursor: string | null; has_more: boolean }> {
    const startedAt = Date.now();
    const decodedCursor = cursor ? decodeCursor(cursor) : null;

    const effectiveLimit = Math.min(100, Math.max(1, limit));
    const fetchWindow = decodedCursor ? 100 : effectiveLimit + 1;
    const results = await this.usernamesRepository.getFeaturedUsernames(fetchWindow);

    let windowed = results;
    if (decodedCursor) {
      const cursorRank =
        decodedCursor.pk === "" ? null : Number(decodedCursor.pk);
      const cursorIndex = results.findIndex(
        (row) => row.id === decodedCursor.id,
      );
      if (cursorIndex >= 0) {
        windowed = results.slice(cursorIndex + 1);
      } else {
        // Fallback comparator for cursor continuity when the exact row is no
        // longer in range (matches featured_rank ASC nulls-last, id ASC).
        const rankValue = (rank: number | null) =>
          rank === null ? Number.MAX_SAFE_INTEGER : rank;
        windowed = results.filter((row) => {
          const rowRank = rankValue(row.featured_rank);
          const targetRank = rankValue(cursorRank);
          return rowRank !== targetRank
            ? rowRank > targetRank
            : row.id > decodedCursor.id;
        });
      }
    }

    const hasMore = windowed.length > effectiveLimit;
    const data = hasMore ? windowed.slice(0, effectiveLimit) : windowed;

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const last = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          pk: last.featured_rank === null ? "" : String(last.featured_rank),
          id: last.id,
        }),
        "utf-8",
      ).toString("base64url");
    }

    this.recordDiscovery("featured", startedAt, {
      cacheHit: false,
      resultCount: data.length,
    });

    return { data, next_cursor: nextCursor, has_more: hasMore };
  }

  /**
   * Fetch a single public profile by username, with caching.
   */
  async getPublicProfile(username: string): Promise<SearchProfileResult | null> {
    const normalized = this.normalizeUsername(username);

    const cached = this.cache.getProfile(normalized);
    if (cached) return cached;

    const profile = await this.usernamesRepository.getPublicProfile(normalized);
    if (profile) {
      this.cache.setProfile(normalized, profile);
    }
    return profile;
  }

  /**
   * Set the visibility level (private | unlisted | public) for a username.
   *
   * - Verifies ownership against the wallet's registered usernames.
   * - Is idempotent: repeated writes of the same level succeed without error.
   * - Enforces optimistic concurrency via `expectedVersion` when provided.
   * - Invalidates all discovery caches that may contain the username.
   */
  async setVisibility(
    username: string,
    publicKey: string,
    level: ProfileVisibility,
    expectedVersion?: number,
  ): Promise<{ username: string; visibility: ProfileVisibility; version: number }> {
    const normalized = this.normalizeUsername(username);

    if (!VISIBILITY_LEVELS.includes(level)) {
      throw new ProfileVisibilityError(
        ProfileVisibilityErrorCode.INVALID_VISIBILITY,
        `Visibility must be one of: ${VISIBILITY_LEVELS.join(", ")}`,
        "visibility",
      );
    }

    await this.assertOwnership(normalized, publicKey);

    const current = await this.supabase.getProfileVisibility(normalized);

    // Idempotent: same level requested, no write needed.
    if (current && current.visibility === level) {
      if (
        typeof expectedVersion === "number" &&
        current.version !== expectedVersion
      ) {
        throw new ProfileVisibilityError(
          ProfileVisibilityErrorCode.VERSION_CONFLICT,
          "Profile visibility version conflict",
          "profileVersion",
        );
      }
      return {
        username: normalized,
        visibility: current.visibility,
        version: current.version,
      };
    }

    if (
      typeof expectedVersion === "number" &&
      current &&
      current.version !== expectedVersion
    ) {
      throw new ProfileVisibilityError(
        ProfileVisibilityErrorCode.VERSION_CONFLICT,
        "Profile visibility version conflict",
        "profileVersion",
      );
    }

    const updated = await this.supabase.setProfileVisibility(normalized, level);

    // Invalidate all caches that may contain this username so visibility
    // changes are reflected immediately on subsequent reads.
    this.cache.invalidateForUsername(normalized);

    return {
      username: normalized,
      visibility: updated.visibility,
      version: updated.version,
    };
  }

  /**
   * Read the current visibility level for a username.
   */
  async getVisibility(
    username: string,
  ): Promise<{ username: string; visibility: ProfileVisibility; version: number }> {
    const normalized = this.normalizeUsername(username);
    this.validateFormat(normalized);

    const current = await this.supabase.getProfileVisibility(normalized);
    if (!current) {
      throw new ProfileVisibilityError(
        ProfileVisibilityErrorCode.NOT_FOUND,
        "Username not found",
        "username",
      );
    }

    return {
      username: normalized,
      visibility: current.visibility,
      version: current.version,
    };
  }

  /**
   * Announce a key rotation (issue #742).
   *
   * Requires two Ed25519 signatures over the same domain-separated challenge,
   * one from the outgoing key and one from the incoming key. Proving control of
   * both keys stops a typo or phishing payload from moving a username to an
   * address its owner cannot use. Nonces are single-use and the challenge
   * expires within 5 minutes. The backend only verifies signatures and never
   * holds private keys.
   */
  async announceKeyRotation(input: {
    username: string;
    publicKey: string;
    newPublicKey: string;
    nonce: string;
    expiresAt: string;
    oldSignature?: string;
    newSignature?: string;
    correlationId?: string;
  }): Promise<KeyRotationStatus> {
    const normalized = this.normalizeUsername(input.username);
    this.validateFormat(normalized);
    await this.assertOwnership(normalized, input.publicKey);

    if (!input.newPublicKey || input.newPublicKey === input.publicKey) {
      throw new KeyRotationError(
        KeyRotationErrorCode.INVALID_NEW_KEY,
        "New public key must differ from the current key",
        "newPublicKey",
      );
    }
    try {
      Keypair.fromPublicKey(input.newPublicKey);
    } catch {
      throw new KeyRotationError(
        KeyRotationErrorCode.INVALID_NEW_KEY,
        "New public key is not a valid Stellar account",
        "newPublicKey",
      );
    }
    if (!input.nonce) {
      throw new KeyRotationError(
        KeyRotationErrorCode.INVALID_NONCE,
        "A nonce is required to announce a key rotation",
        "nonce",
      );
    }

    const now = Date.now();
    const expiresAtMs = Date.parse(input.expiresAt);
    if (
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= now ||
      expiresAtMs - now > KEY_ROTATION_CHALLENGE_TTL_MS
    ) {
      throw new KeyRotationError(
        KeyRotationErrorCode.CHALLENGE_EXPIRED,
        "Rotation challenge has expired or its expiry is outside the 5-minute window",
        "expiresAt",
      );
    }

    const challenge = buildKeyRotationChallenge({
      username: normalized,
      oldKey: input.publicKey,
      newKey: input.newPublicKey,
      nonce: input.nonce,
      expiresAt: input.expiresAt,
    });
    const oldSigned = verifyDetachedSignature(input.publicKey, challenge, input.oldSignature);
    const newSigned = verifyDetachedSignature(input.newPublicKey, challenge, input.newSignature);
    if (!oldSigned || !newSigned) {
      this.logKeyRotation("rejected_unauthorized", normalized, input);
      throw new KeyRotationError(
        KeyRotationErrorCode.ROTATION_NOT_AUTHORIZED,
        "Rotation requires valid signatures from both the current and the new key",
        "signature",
      );
    }

    // Single-use nonces: a consumed payload fails the same way every time.
    if (await this.supabase.hasKeyRotationNonce(normalized, input.nonce)) {
      throw new KeyRotationError(
        KeyRotationErrorCode.NONCE_REPLAYED,
        "This key rotation nonce has already been used",
        "nonce",
      );
    }

    // The incoming key must not already control a username.
    const holders = await this.supabase.listUsernamesByPublicKey(input.newPublicKey);
    if (holders.length > 0) {
      throw new KeyRotationError(
        KeyRotationErrorCode.ROTATION_KEY_IN_USE,
        "The new public key is already associated with a username",
        "newPublicKey",
      );
    }

    const existing = await this.supabase.getKeyRotation(normalized);
    if (existing?.status === "announced") {
      throw new KeyRotationError(
        KeyRotationErrorCode.ROTATION_ALREADY_PENDING,
        "A key rotation is already pending for this username",
        "username",
      );
    }
    if (existing?.status === "effective") {
      throw new KeyRotationError(
        KeyRotationErrorCode.ROTATION_ALREADY_ACTIVE,
        "Key rotation is already active for this username",
        "username",
      );
    }

    const announcedAt = new Date(now);
    const effectiveAt = new Date(now + this.keyRotationActivationDelayMs());
    const record: KeyRotationRecord = {
      username: normalized,
      publicKey: input.publicKey,
      newPublicKey: input.newPublicKey,
      status: "announced",
      announcedAt: announcedAt.toISOString(),
      effectiveAt: effectiveAt.toISOString(),
      // The outgoing key stays valid until the rotation takes effect.
      graceEndsAt: effectiveAt.toISOString(),
      activatedAt: null,
      revokedAt: null,
      nonce: input.nonce,
    };

    await this.supabase.upsertKeyRotation(record);
    this.cache.invalidateForUsername(normalized);
    this.logKeyRotation("announced", normalized, input);

    return this.toKeyRotationStatus(record);
  }

  /**
   * Activate an announced rotation once the activation delay has elapsed. The
   * new key becomes authoritative. Activation is idempotent.
   */
  async activateKeyRotation(
    username: string,
    publicKey: string,
  ): Promise<KeyRotationStatus> {
    const normalized = this.normalizeUsername(username);
    await this.assertOwnership(normalized, publicKey);

    const existing = await this.supabase.getKeyRotation(normalized);
    if (!existing) {
      throw new KeyRotationError(
        KeyRotationErrorCode.NOT_ANNOUNCED,
        "No key rotation has been announced for this username",
        "username",
      );
    }
    if (existing.status === "revoked") {
      throw new KeyRotationError(
        KeyRotationErrorCode.ROTATION_REVOKED,
        "Key rotation has been cancelled",
        "username",
      );
    }
    if (existing.status === "effective") {
      return this.toKeyRotationStatus(existing);
    }
    if (Date.now() < Date.parse(existing.effectiveAt)) {
      throw new KeyRotationError(
        KeyRotationErrorCode.NOT_EFFECTIVE,
        "Key rotation cannot be activated before its activation delay has elapsed",
        "username",
      );
    }

    const updated: KeyRotationRecord = {
      ...existing,
      status: "effective",
      activatedAt: new Date().toISOString(),
    };

    await this.supabase.upsertKeyRotation(updated);
    this.cache.invalidateForUsername(normalized);
    this.logKeyRotation("activated", normalized, { publicKey: existing.publicKey, newPublicKey: existing.newPublicKey });

    return this.toKeyRotationStatus(updated);
  }

  /**
   * Cancel a pending rotation during the cancellation window. Only the outgoing
   * key may cancel, and only before the activation delay has elapsed.
   */
  async revokeKeyRotation(
    username: string,
    publicKey: string,
  ): Promise<KeyRotationStatus> {
    const normalized = this.normalizeUsername(username);
    await this.assertOwnership(normalized, publicKey);

    const existing = await this.supabase.getKeyRotation(normalized);
    if (!existing) {
      throw new KeyRotationError(
        KeyRotationErrorCode.NOT_ANNOUNCED,
        "No key rotation has been announced for this username",
        "username",
      );
    }
    if (existing.publicKey !== publicKey) {
      throw new KeyRotationError(
        KeyRotationErrorCode.ROTATION_NOT_AUTHORIZED,
        "Only the current key can cancel a rotation",
        "publicKey",
      );
    }
    if (existing.status === "revoked") {
      return this.toKeyRotationStatus(existing);
    }
    if (existing.status !== "announced") {
      throw new KeyRotationError(
        KeyRotationErrorCode.CANCEL_WINDOW_CLOSED,
        "Key rotation can no longer be cancelled",
        "username",
      );
    }
    if (Date.now() >= Date.parse(existing.effectiveAt)) {
      throw new KeyRotationError(
        KeyRotationErrorCode.CANCEL_WINDOW_CLOSED,
        "The cancellation window for this key rotation has closed",
        "username",
      );
    }

    const updated: KeyRotationRecord = {
      ...existing,
      status: "revoked",
      revokedAt: new Date().toISOString(),
    };

    await this.supabase.upsertKeyRotation(updated);
    this.cache.invalidateForUsername(normalized);
    this.logKeyRotation("cancelled", normalized, { publicKey: existing.publicKey, newPublicKey: existing.newPublicKey });

    return this.toKeyRotationStatus(updated);
  }

  /**
   * Read the current key rotation status for a username.
   */
  async getKeyRotationStatus(username: string): Promise<KeyRotationStatus> {
    const normalized = this.normalizeUsername(username);
    this.validateFormat(normalized);

    const existing = await this.supabase.getKeyRotation(normalized);
    if (!existing) {
      return {
        username: normalized,
        publicKey: "",
        newPublicKey: null,
        status: "none",
        announcedAt: null,
        graceEndsAt: null,
        activatedAt: null,
        revokedAt: null,
        oldKeyAccepted: false,
      };
    }

    return this.toKeyRotationStatus(existing);
  }

  /** Activation delay from config, falling back to the 24-hour default. */
  private keyRotationActivationDelayMs(): number {
    const configured = this.config.keyRotationActivationDelayMs;
    return typeof configured === "number" && configured >= 0
      ? configured
      : KEY_ROTATION_DEFAULT_ACTIVATION_DELAY_MS;
  }

  /**
   * Audit log for rotation lifecycle events. Keys are truncated; correlation
   * IDs tie the entry to the originating request.
   */
  private logKeyRotation(
    outcome: string,
    username: string,
    keys: { publicKey?: string; newPublicKey?: string; correlationId?: string },
  ): void {
    this.logger.log({
      event: "key_rotation",
      outcome,
      username,
      publicKey: keys.publicKey ? truncateKeyForLog(keys.publicKey) : undefined,
      newPublicKey: keys.newPublicKey ? truncateKeyForLog(keys.newPublicKey) : undefined,
      correlationId: keys.correlationId,
    });
  }

  /**
   * Verify ownership of a username by a wallet public key.
   */
  private async assertOwnership(
    normalizedUsername: string,
    publicKey: string,
  ): Promise<void> {
    const usernames = await this.listByPublicKey(publicKey);
    const owned = usernames.find((u) => u.username === normalizedUsername);

    if (!owned) {
      throw new UsernameValidationError(
        UsernameErrorCode.NOT_FOUND,
        "Username not found or does not belong to this wallet",
        "username",
      );
    }
  }

  private toKeyRotationStatus(record: KeyRotationRecord): KeyRotationStatus {
    const oldKeyAccepted =
      record.status === "announced" &&
      record.graceEndsAt !== null &&
      Date.now() < Date.parse(record.graceEndsAt);
    await this.usernamesRepository.togglePublicProfile(normalized, isPublic);

    return {
      username: record.username,
      publicKey: record.publicKey,
      newPublicKey: record.newPublicKey,
      status: record.status,
      announcedAt: record.announcedAt,
      graceEndsAt: record.graceEndsAt,
      activatedAt: record.activatedAt,
      revokedAt: record.revokedAt,
      oldKeyAccepted,
    };
  }

  async getProfileByUsername(username: string): Promise<SearchProfileResult> {
    const normalized = this.normalizeUsername(username);
    this.validateFormat(normalized);

    const result = await this.usernamesRepository.getUsername(normalized);
    if (!result) {
      throw new UsernameValidationError(
        UsernameErrorCode.NOT_FOUND,
        "Username not found",
        "username",
      );
    }

    return result;
  }

  /**
   * Load a profile's editable fields for its owning wallet.
   *
   * Ownership is verified against `public_key` rather than trusting the caller's
   * claim, matching `togglePublicProfile`. A mismatch is reported as "not found"
   * rather than "forbidden" so the endpoint cannot be used to discover which
   * usernames exist.
   */
  async getOwnedProfile(
    username: string,
    publicKey: string,
  ): Promise<ProfileResult> {
    const normalized = this.normalizeUsername(username);
    this.validateFormat(normalized);

    const profile = await this.usernamesRepository.getProfileForOwner(normalized);
    if (!profile || profile.public_key !== publicKey) {
      throw this.profileNotOwnedError();
    }

    return profile;
  }

  /**
   * Persist the presentation fields of a profile owned by `publicKey`.
   *
   * Fields the caller omitted are left as they are, so this is a partial update
   * rather than a full-document replace.
   *
   * @throws UsernameValidationError NOT_FOUND when the profile does not exist or
   * is owned by a different wallet.
   */
  async updateOwnedProfile(dto: UpdateProfileDto): Promise<ProfileResult> {
    const normalized = this.normalizeUsername(dto.username);
    this.validateFormat(normalized);

    const current = await this.getOwnedProfile(normalized, dto.publicKey);

    // Start from the stored values and overlay only what the caller sent, so an
    // omitted field is genuinely untouched rather than nulled out.
    const customization: ProfileCustomization = {
      primary_color: resolveField(dto.primaryColor, current.primary_color),
      avatar_url: resolveField(dto.avatarUrl, current.avatar_url),
      bio: resolveField(dto.bio, current.bio),
      twitter_handle: resolveField(dto.twitterHandle?.replace(/^@/, ''), current.twitter_handle),
      discord_handle: resolveField(dto.discordHandle?.replace(/^@/, ''), current.discord_handle),
      github_handle: resolveField(dto.githubHandle?.replace(/^@/, ''), current.github_handle),
    };

    const updated = await this.usernamesRepository.updateProfileCustomization(
      normalized,
      customization,
    );

    if (!updated) {
      // The row existed moments ago, so a null here means it was deleted
      // concurrently rather than that the update was rejected.
      throw new UsernameValidationError(
        UsernameErrorCode.NOT_FOUND,
        "Username not found",
        "username",
      );
    }

    // The public profile surface reads from cache, so a customization change
    // has to be visible on the next public read, not the next one.
    this.cache.invalidateForUsername(normalized);

    return updated;
  }

  private profileNotOwnedError(): UsernameValidationError {
    return new UsernameValidationError(
      UsernameErrorCode.NOT_FOUND,
      "Username not found or does not belong to this wallet",
      "username",
    );
  }

  /**
   * Presentation fields for an already-confirmed *public* profile.
   *
   * Separate from `getOwnedProfile` because the public route has no wallet
   * identity to verify against: `is_public` is the gate, and the caller must
   * have established it first. Returns `null` for every field when the row is
   * missing, so the public response shape stays stable.
   *
   * Reads through the repository rather than the discovery cache on purpose.
   * That cache is keyed by username and already holds the visibility-filtered
   * `SearchProfileResult` for public reads, so writing a wider row under the
   * same key would make the shape that cache returns depend on call order.
   */
  async getPublicCustomization(
    username: string,
  ): Promise<ProfileCustomization> {
    const normalized = this.normalizeUsername(username);

    const profile = await this.usernamesRepository.getProfileForOwner(normalized);
    if (!profile) {
      return {
        primary_color: null,
        avatar_url: null,
        bio: null,
        twitter_handle: null,
        discord_handle: null,
        github_handle: null,
      };
    }

    return {
      primary_color: profile.primary_color,
      avatar_url: profile.avatar_url,
      bio: profile.bio,
      twitter_handle: profile.twitter_handle,
      discord_handle: profile.discord_handle,
      github_handle: profile.github_handle,
    };
  }

  /**
   * Load the full public profile (camelCase) in a single query with the
   * `is_public = true` filter baked in. Returns null if the profile doesn't
   * exist or is private. This replaces the two-step read that had a TOCTOU
   * window and emitted snake_case keys.
   */
  async getPublicProfileForDisplay(
    username: string,
  ): Promise<ProfileResponseDto | null> {
    const normalized = this.normalizeUsername(username);
    const profile = await this.usernamesRepository.getPublicProfileForDisplay(
      normalized,
    );
    if (!profile) {
      return null;
    }
    return toProfileResponse(profile);
  }
}

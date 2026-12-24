import {
  BadRequestException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from "@nestjs/common";
import * as crypto from "crypto";

import { PathPreviewService } from "./path-preview.service";
import type { CreateQuoteDto, QuoteResponseDto, QuotePathDto } from "./dto/quote.dto";

const DEFAULT_SLIPPAGE_BPS = 50; // 0.5%
const DEFAULT_TTL_SECONDS = 30;
const CACHE_TTL_MS = 10_000; // 10 seconds
const PREFLIGHT_TIMEOUT_MS = 1_500;
const BASE_RESERVE_STROOPS = 5_000_000n; // 0.5 XLM per base reserve
const STROOPS_PER_UNIT = 10_000_000n;
const QUOTE_KEY_PREFIX = "quickex:quote:";
const PATH_CACHE_KEY_PREFIX = "quickex:path-cache:";

interface StoredQuote {
  response: QuoteResponseDto;
  expiresAt: Date;
  fetchedAt: number;
  cacheSource: "hit" | "miss";
}

interface CacheEntry {
  paths: QuotePathDto[];
  horizonUrl: string;
  fetchedAt: number;
}

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  limit?: string;
  is_authorized?: boolean;
  selling_liabilities?: string;
}

interface HorizonAccount {
  subentry_count?: number;
  balances?: HorizonBalance[];
}

/**
 * Minimal Redis client surface used by QuoteService. Compatible with ioredis
 * and node-redis v4 clients. When no client is provided (or Redis is disabled)
 * the service falls back to in-memory Maps for local/test environments.
 */
export interface QuoteRedisClient {
  get(key: string): Promise<string | null>;
  setex(key: string, ttlSeconds: number, value: string): Promise<unknown>;
  del?(key: string): Promise<unknown>;
}

@Injectable()
export class QuoteService implements OnModuleDestroy {
  private readonly logger = new Logger(QuoteService.name);
  /** In-memory fallback store — used only when Redis is disabled in local/test. */
  private readonly store = new Map<string, StoredQuote>();
  /** In-memory fallback cache for Horizon/Soroban path preview results. */
  private readonly cache = new Map<string, CacheEntry>();
  private readonly redis: QuoteRedisClient | null;
  private readonly useRedis: boolean;

  constructor(
    private readonly pathPreview: PathPreviewService,
    redisClient?: QuoteRedisClient,
  ) {
    const redisDisabled = process.env.QUOTE_REDIS_DISABLED === "true";
    const isProduction = process.env.NODE_ENV === "production";
    this.redis = redisClient ?? null;
    this.useRedis = !redisDisabled && this.redis !== null;

    if (!this.useRedis) {
      if (isProduction) {
        this.logger.warn(
          "QuoteService is running in production without Redis; quotes and path cache are process-local and will not be shared across replicas.",
        );
      } else {
        this.logger.warn(
          "QuoteService Redis disabled; using in-memory fallback (local/test only).",
        );
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.store.clear();
    this.cache.clear();
  }

  private getCacheKey(dto: CreateQuoteDto): string {
    const dest = dto.destinationAsset.issuer
      ? `${dto.destinationAsset.code}:${dto.destinationAsset.issuer}`
      : dto.destinationAsset.code;
    const sources = dto.sourceAssets
      .map((a) => (a.issuer ? `${a.code}:${a.issuer}` : a.code))
      .join(",");
    const slippage = dto.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
    return `${dest}|${dto.destinationAmount}|${sources}|${slippage}`;
  }

  private async getPathCache(cacheKey: string): Promise<CacheEntry | null> {
    if (this.useRedis && this.redis) {
      try {
        const raw = await this.redis.get(`${PATH_CACHE_KEY_PREFIX}${cacheKey}`);
        if (!raw) return null;
        return JSON.parse(raw) as CacheEntry;
      } catch (err) {
        this.logger.warn(`Redis path-cache get failed: ${(err as Error).message}`);
        return null;
      }
    }
    return this.cache.get(cacheKey) ?? null;
  }

  private async setPathCache(cacheKey: string, entry: CacheEntry): Promise<void> {
    if (this.useRedis && this.redis) {
      try {
        const ttlSeconds = Math.max(1, Math.ceil(CACHE_TTL_MS / 1000));
        await this.redis.setex(
          `${PATH_CACHE_KEY_PREFIX}${cacheKey}`,
          ttlSeconds,
          JSON.stringify(entry),
        );
        return;
      } catch (err) {
        this.logger.warn(`Redis path-cache set failed: ${(err as Error).message}`);
      }
    }
    this.cache.set(cacheKey, entry);
  }

  private async setStoredQuote(quoteId: string, quote: StoredQuote): Promise<void> {
    if (this.useRedis && this.redis) {
      try {
        const ttlSeconds = Math.max(
          1,
          Math.ceil((quote.expiresAt.getTime() - Date.now()) / 1000),
        );
        await this.redis.setex(
          `${QUOTE_KEY_PREFIX}${quoteId}`,
          ttlSeconds,
          JSON.stringify(quote),
        );
        return;
      } catch (err) {
        this.logger.warn(`Redis quote set failed: ${(err as Error).message}`);
      }
    }
    this.store.set(quoteId, quote);
  }

  private async getStoredQuote(quoteId: string): Promise<StoredQuote | null> {
    if (this.useRedis && this.redis) {
      try {
        const raw = await this.redis.get(`${QUOTE_KEY_PREFIX}${quoteId}`);
        if (!raw) return null;
        return JSON.parse(raw) as StoredQuote;
      } catch (err) {
        this.logger.warn(`Redis quote get failed: ${(err as Error).message}`);
        return null;
      }
    }
    return this.store.get(quoteId) ?? null;
  }

  async createQuote(dto: CreateQuoteDto): Promise<QuoteResponseDto> {
    const slippageBps = dto.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const ttl = dto.ttlSeconds ?? DEFAULT_TTL_SECONDS;

    const cacheKey = this.getCacheKey(dto);
    const now = Date.now();
    const cached = await this.getPathCache(cacheKey);

    let useCache = false;
    let quotePaths: QuotePathDto[] = [];
    let horizonUrlStr = "";
    let fetchedAt = now;
    let cacheSource: "hit" | "miss" = "miss";

    if (cached && !dto.revalidate) {
      const isExpired = now - cached.fetchedAt > CACHE_TTL_MS;
      if (!isExpired) {
        useCache = true;
        quotePaths = cached.paths;
        horizonUrlStr = cached.horizonUrl;
        fetchedAt = cached.fetchedAt;
        cacheSource = "hit";
        this.logger.debug(`Cache hit for key: ${cacheKey}`);
      }
    }

    if (!useCache) {
      const { paths, horizonUrl } = await this.pathPreview.previewPaths({
        destinationAmount: dto.destinationAmount,
        destinationAsset: dto.destinationAsset,
        sourceAssets: dto.sourceAssets,
      });

      if (paths.length === 0) {
        throw new BadRequestException({
          code: "NO_PATH_FOUND",
          message: "No payment path found for the requested asset pair.",
        });
      }

      const slippageFactor = 1 + slippageBps / 10_000;

      quotePaths = paths.map((p) => {
        const srcNum = parseFloat(p.sourceAmount);
        const srcWithSlippage = isFinite(srcNum)
          ? (srcNum * slippageFactor).toFixed(7)
          : p.sourceAmount;

        const destNum = parseFloat(p.destinationAmount);
        const platformFee = isFinite(destNum) ? (destNum * 0.01).toFixed(7) : "0.0000000";
        const networkFee = "0.0000100"; // 100 stroops
        // Combining fees of potentially different assets into a single string is non-trivial without an oracle, 
        // but for API consistency we return the platform fee as the total fee (assuming the user pays network fee separately in XLM).
        const totalFee = platformFee;

        return {
          sourceAsset: p.sourceAsset,
          sourceAmount: p.sourceAmount,
          sourceAmountWithSlippage: srcWithSlippage,
          destinationAsset: p.destinationAsset,
          destinationAmount: p.destinationAmount,
          pathHops: p.pathHops,
          rateDescription: p.rateDescription,
          feeBreakdown: {
            networkFee,
            platformFee,
            totalFee,
          },
        };
      });

      horizonUrlStr = horizonUrl;
      fetchedAt = now;
      cacheSource = "miss";

      await this.setPathCache(cacheKey, {
        paths: quotePaths,
        horizonUrl,
        fetchedAt,
      });
      this.logger.debug(`Cache miss/refresh for key: ${cacheKey}`);
    }

    const quoteId = `qx_${crypto.randomBytes(12).toString("hex")}`;
    const expiresAt = new Date(now + ttl * 1000);

    let preflight: QuoteResponseDto["preflight"];
    if (dto.preflight) {
      // Preflight is a best-effort feasibility signal — never blocks quote creation
      preflight = await this.runPreflight(dto, quotePaths, horizonUrlStr);
      this.logger.debug(
        `Preflight for quote ${quoteId}: feasible=${String(preflight.feasible)} reason=${preflight.reason ?? "none"}`,
      // Check if at least one candidate path is feasible (has sufficient liquidity and non-zero amount)
      if (!quotePaths || quotePaths.length === 0) {
        preflight = { feasible: false, error: "NO_PATH_FOUND" };
      } else {
        const primaryPath = quotePaths[0];
        const srcNum = parseFloat(primaryPath.sourceAmount);
        const destNum = parseFloat(primaryPath.destinationAmount);

        if (!isFinite(srcNum) || srcNum <= 0 || !isFinite(destNum) || destNum <= 0) {
          preflight = { feasible: false, error: "INSUFFICIENT_LIQUIDITY" };
        } else {
          preflight = { feasible: true };
        }
      }
      this.logger.debug(
        `Preflight requested for quote ${quoteId} (feasible: ${preflight.feasible}${preflight.error ? `, reason: ${preflight.error}` : ""})`,
      );
    }

    const age = Math.max(0, Math.floor((now - fetchedAt) / 1000));

    const response: QuoteResponseDto = {
      quoteId,
      paths: quotePaths,
      expiresAt: expiresAt.toISOString(),
      maxSlippageBps: slippageBps,
      horizonUrl: horizonUrlStr,
      preflight,
      age,
      cacheSource,
    };

    await this.setStoredQuote(quoteId, { response, expiresAt, fetchedAt, cacheSource });
    this.logger.log(`Quote created: ${quoteId} expires ${expiresAt.toISOString()}`);

    // Evict expired entries lazily to avoid unbounded growth (in-memory fallback only)
    if (!this.useRedis) {
      this.evictExpired();
    }

    return response;
  }

  private async runPreflight(
    dto: CreateQuoteDto,
    paths: QuotePathDto[],
    horizonUrl: string,
  ): Promise<NonNullable<QuoteResponseDto["preflight"]>> {
    if (paths.length === 0) {
      return this.recordPreflight(false, "NO_LIQUID_PATH");
    }

    const sourceAccount = dto.sourceAccount;
    const destinationAccount = dto.destinationAccount;

    if (!sourceAccount || !destinationAccount) {
      // Without account context we cannot verify balances/trustlines; treat as unavailable.
      return this.recordPreflight(null, "PREFLIGHT_UNAVAILABLE");
    }

    const baseUrl = (horizonUrl || process.env.HORIZON_URL || "https://horizon.stellar.org").replace(/\/$/, "");

    let source: HorizonAccount | null;
    let destination: HorizonAccount | null;
    try {
      [source, destination] = await Promise.all([
        this.fetchAccount(baseUrl, sourceAccount),
        this.fetchAccount(baseUrl, destinationAccount),
      ]);
    } catch (err) {
      this.logger.warn(`Preflight Horizon lookup failed: ${(err as Error).message}`);
      return this.recordPreflight(null, "PREFLIGHT_UNAVAILABLE");
    }

    if (source === null) {
      return this.recordPreflight(false, "ACCOUNT_NOT_FOUND");
    }
    if (destination === null) {
      return this.recordPreflight(false, "ACCOUNT_NOT_FOUND");
    }

    // Destination trustline / limit checks for non-native destination assets.
    const destAsset = dto.destinationAsset;
    if (destAsset.code !== "XLM" || destAsset.issuer) {
      const trustline = (destination.balances ?? []).find(
        (b) =>
          b.asset_type !== "native" &&
          b.asset_code === destAsset.code &&
          b.asset_issuer === destAsset.issuer,
      );
      if (!trustline) {
        return this.recordPreflight(false, "MISSING_DESTINATION_TRUSTLINE");
      }
      if (trustline.is_authorized === false) {
        return this.recordPreflight(false, "MISSING_DESTINATION_TRUSTLINE");
      }
      if (trustline.limit !== undefined) {
        const limit = this.toStroops(trustline.limit);
        const current = this.toStroops(trustline.balance);
        const incoming = this.toStr

/* … truncated 4091 chars — edit only what you need near the top … */
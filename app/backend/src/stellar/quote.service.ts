import {
  BadRequestException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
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

@Injectable()
export class QuoteService {
  private readonly logger = new Logger(QuoteService.name);
  /** In-memory store — sufficient for debugging/dispute resolution per spec. */
  private readonly store = new Map<string, StoredQuote>();
  /** Cache for Horizon/Soroban path preview results. */
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly pathPreview: PathPreviewService) {}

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

  async createQuote(dto: CreateQuoteDto): Promise<QuoteResponseDto> {
    const slippageBps = dto.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const ttl = dto.ttlSeconds ?? DEFAULT_TTL_SECONDS;

    const cacheKey = this.getCacheKey(dto);
    const now = Date.now();
    const cached = this.cache.get(cacheKey);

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

      this.cache.set(cacheKey, {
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

    this.store.set(quoteId, { response, expiresAt, fetchedAt, cacheSource });
    this.logger.log(`Quote created: ${quoteId} expires ${expiresAt.toISOString()}`);

    // Evict expired entries lazily to avoid unbounded growth
    this.evictExpired();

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
        const incoming = this.toStroops(dto.destinationAmount);
        if (limit !== null && current !== null && incoming !== null && current + incoming > limit) {
          return this.recordPreflight(false, "TRUSTLINE_LIMIT_EXCEEDED");
        }
      }
    }

    // Source balance check: native XLM must cover base reserve + subentries + selling liabilities + payment.
    const sourceAsset = paths[0].sourceAsset;
    const requiredSource = paths[0].sourceAmountWithSlippage ?? paths[0].sourceAmount;
    const requiredStroops = this.toStroops(requiredSource);

    if (sourceAsset.code === "XLM" && !sourceAsset.issuer) {
      const native = (source.balances ?? []).find((b) => b.asset_type === "native");
      const available = native ? this.toStroops(native.balance) : 0n;
      const sellingLiabilities = native?.selling_liabilities
        ? this.toStroops(native.selling_liabilities) ?? 0n
        : 0n;
      const subentries = BigInt(source.subentry_count ?? 0);
      const reserve = BASE_RESERVE_STROOPS * (2n + subentries);
      const spendable = (available ?? 0n) - reserve - sellingLiabilities;
      if (requiredStroops === null || spendable < requiredStroops) {
        return this.recordPreflight(false, "INSUFFICIENT_BALANCE");
      }
    } else {
      const line = (source.balances ?? []).find(
        (b) =>
          b.asset_type !== "native" &&
          b.asset_code === sourceAsset.code &&
          b.asset_issuer === sourceAsset.issuer,
      );
      if (!line || line.is_authorized === false) {
        return this.recordPreflight(false, "INSUFFICIENT_BALANCE");
      }
      const available = this.toStroops(line.balance) ?? 0n;
      const sellingLiabilities = line.selling_liabilities
        ? this.toStroops(line.selling_liabilities) ?? 0n
        : 0n;
      if (requiredStroops === null || available - sellingLiabilities < requiredStroops) {
        return this.recordPreflight(false, "INSUFFICIENT_BALANCE");
      }
    }

    return this.recordPreflight(true);
  }

  private async fetchAccount(baseUrl: string, accountId: string): Promise<HorizonAccount | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PREFLIGHT_TIMEOUT_MS);
    try {
      const res = await fetch(`${baseUrl}/accounts/${encodeURIComponent(accountId)}`, {
        signal: controller.signal,
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        throw new Error(`Horizon responded with ${res.status}`);
      }
      return (await res.json()) as HorizonAccount;
    } finally {
      clearTimeout(timer);
    }
  }

  private toStroops(value: string | undefined): bigint | null {
    if (value === undefined) return null;
    const num = Number(value);
    if (!isFinite(num)) return null;
    return BigInt(Math.round(num * Number(STROOPS_PER_UNIT)));
  }

  private recordPreflight(
    feasible: boolean | null,
    reason?: string,
  ): NonNullable<QuoteResponseDto["preflight"]> {
    const result = feasible === null ? "unavailable" : feasible ? "feasible" : "infeasible";
    const reasonLabel = reason ?? "none";
    this.logger.debug(`quote_preflight_total{result=${result},reason=${reasonLabel}} 1`);
    return reason ? { feasible, reason } : { feasible };
  }

  getQuote(quoteId: string): QuoteResponseDto {
    const entry = this.store.get(quoteId);
    if (!entry) {
      throw new NotFoundException({ code: "QUOTE_NOT_FOUND", message: "Quote not found." });
    }
    if (entry.expiresAt <= new Date()) {
      this.store.delete(quoteId);
      throw new GoneException({ code: "QUOTE_EXPIRED", message: "Quote has expired." });
    }
    const age = Math.max(0, Math.floor((Date.now() - entry.fetchedAt) / 1000));
    return {
      ...entry.response,
      age,
    };
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.store) {
      if (entry.expiresAt.getTime() <= now) this.store.delete(id);
    }
    for (const [key, entry] of this.cache) {
      if (entry.fetchedAt + CACHE_TTL_MS <= now) this.cache.delete(key);
    }
  }
}

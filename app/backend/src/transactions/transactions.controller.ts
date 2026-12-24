import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  GoneException,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags, ApiHeader } from "@nestjs/swagger";
import type { Request, Response } from "express";
import { createHash } from "crypto";
import { Networks, TransactionBuilder } from "@stellar/stellar-sdk";

import {
  GetTransactionsQueryDto,
  TransactionResponseDto,
} from "./dto/transaction.dto";
import { HorizonService } from "./horizon.service";

import { ApiKeyGuard } from "../auth/guards/api-key.guard";
import { RateLimitTier } from "../auth/decorators/rate-limit-group.decorator";
import { TESTNET_CONTRACT_WRITES_FLAG } from "../feature-flags/contract-write-kill-switch.constants";
import { EmergencyClassification } from "../feature-flags/emergency-entrypoint-registry";
import { NetworkSafetyGuard } from "../feature-flags/network-safety.guard";
import { RequiresFlag } from "../feature-flags/requires-flag.decorator";
import {
  ComposeTransactionDto,
  SimulateOperationDto,
  SubmitSignedTransactionDto,
} from "./dto/compose-transaction.dto";
import { TransactionsService } from "./transaction.service";
import { ContractMethodAllowlistGuard } from "../contracts/contract-method-allowlist.guard";
import {
  IdempotencyInterceptor,
  IDEMPOTENCY_KEY_HEADER,
} from "../common/idempotency/idempotency.interceptor";

const MAX_XDR_BYTES = 100_000;
const MAX_FEE_STROOPS = 10_000_000n;
const ALLOWED_OPERATION_TYPES = new Set([
  "payment",
  "pathPaymentStrictReceive",
  "pathPaymentStrictSend",
  "invokeHostFunction",
  "changeTrust",
]);

function correlationIdOf(req: Request): string | undefined {
  return (req as unknown as Record<string, unknown>)["correlationId"] as
    | string
    | undefined;
}

@ApiTags("transactions")
@ApiHeader({
  name: "X-API-Key",
  description: "Optional API key for higher rate limits",
  required: false,
})
@ApiHeader({
  name: IDEMPOTENCY_KEY_HEADER,
  description:
    "Optional. Supply a unique key to make this mutation idempotent: retries with the same key and body return the original response; reuse with a different body is rejected.",
  required: false,
})
@UseGuards(ApiKeyGuard)
@UseInterceptors(IdempotencyInterceptor)
@Controller("transactions")
export class TransactionsController {
  private readonly logger = new Logger(TransactionsController.name);

  constructor(
    private readonly horizonService: HorizonService,
    private readonly transactionService: TransactionsService,
    private readonly tracing: SentryTracingService,
  ) {}

  private hasApiKey(req: Request): boolean {
    const value = req.headers["x-api-key"];
    return typeof value === "string" && value.length > 0;
  }

  /**
   * ETag-based caching for the expensive compose/simulate operations.
   * The cache key is the SHA-256 of the serialized request body. When the
   * client sends an If-None-Match header matching the computed ETag we return
   * 304 Not Modified. Requests carrying an X-API-Key header bypass the cache.
   */
  private async respondWithEtagCache(
    route: EtagCacheRoute,
    payload: unknown,
    req: Request,
    res: Response,
    compute: () => Promise<object>,
  ): Promise<unknown> {
    if (this.hasApiKey(req)) {
      const result = await compute();
      return { ...result, correlationId: correlationIdOf(req) };
    }

    const etag = this.etagCache.computeCacheKey(payload);
    res.setHeader("ETag", `"${etag}"`);
    res.setHeader("Cache-Control", "no-cache");

    const clientEtag = req.headers["if-none-match"];
    const cached = this.etagCache.get(route, etag);

    if (clientEtag && (clientEtag === `"${etag}"` || clientEtag === "*")) {
      if (cached !== undefined) {
        res.status(HttpStatus.NOT_MODIFIED);
        return;
      }
      this.logger.warn(`Conditional ETag miss [${route}]: ${etag}`);
    }

    if (cached !== undefined) {
      return { ...(cached as object), correlationId: correlationIdOf(req) };
    }

    const result = await compute();
    this.etagCache.set(route, etag, result);
    return { ...result, correlationId: correlationIdOf(req) };
  }

  /**
   * Enforce strict XDR policy before relaying a signed envelope to Horizon:
   * byte-size + envelope-version limits, network passphrase match, operation
   * allowlist (with QUICKEX_CONTRACT_ID scoping for invokeHostFunction),
   * bounded timeBounds.maxTime, and a fee ceiling.
   */
  private validateSubmissionXdr(xdr: string): void {
    if (typeof xdr !== "string" || xdr.length === 0) {
      throw new BadRequestException("MALFORMED_XDR");
    }
    if (Buffer.byteLength(xdr, "utf8") > MAX_XDR_BYTES) {
      throw new BadRequestException("MALFORMED_XDR");
    }

    const activePassphrase =
      process.env.STELLAR_NETWORK_PASSPHRASE ??
      (process.env.STELLAR_NETWORK === "public" ? Networks.PUBLIC : Networks.TESTNET);

    let parsed: ReturnType<typeof TransactionBuilder.fromXDR>;
    try {
      parsed = TransactionBuilder.fromXDR(xdr, activePassphrase);
    } catch {
      throw new BadRequestException("MALFORMED_XDR");
    }

    const envelope = parsed as unknown as {
      feeSource?: () => string;
      innerTransaction?: { operations?: unknown[]; timeBounds?: { maxTime?: string | number } };
      operations?: unknown[];
      timeBounds?: { maxTime?: string | number };
      fee?: string | number;
    };

    const isFeeBump = typeof envelope.feeSource === "function";
    const inner = isFeeBump ? envelope.innerTransaction : envelope;
    if (!inner || !Array.isArray(inner.operations)) {
      throw new BadRequestException("MALFORMED_XDR");
    }

    const maxTimeRaw = inner.timeBounds?.maxTime;
    const maxTime = maxTimeRaw === undefined ? 0 : Number(maxTimeRaw);
    if (!Number.isFinite(maxTime) || maxTime <= 0) {
      throw new BadRequestException("MALFORMED_XDR");
    }
    if (maxTime * 1000 < Date.now()) {
      throw new GoneException("TRANSACTION_EXPIRED");
    }

    const feeRaw = isFeeBump ? envelope.fee : envelope.fee;
    const fee = BigInt(feeRaw ?? 0);
    if (fee < 0n || fee > MAX_FEE_STROOPS) {
      throw new BadRequestException("MALFORMED_XDR");
    }

    const quickexContractId = process.env.QUICKEX_CONTRACT_ID;
    for (const op of inner.operations) {
      const opType = (op as { type?: string }).type;
      if (!opType || !ALLOWED_OPERATION_TYPES.has(opType)) {
        throw new ForbiddenException("UNAUTHORIZED");
      }
      if (opType === "invokeHostFunction") {
        const hostFn = (op as { func?: { invokeContract?: () => { contractId?: () => { toString?: () => string } } } }).func;
        const contractId = hostFn?.invokeContract?.()?.contractId?.()?.toString?.();
        if (!quickexContractId || contractId !== quickexContractId) {
          throw new ForbiddenException("UNAUTHORIZED");
        }
      }
    }
  }

  /**
   * Serialize concurrent submissions sharing the same (sourceAccount, Idempotency-Key)
   * so only one upstream Horizon POST can occur. The in-flight map is keyed by the
   * composite idempotency key and holds the pending promise; a second caller awaits
   * the same promise and receives the identical result. A different xdr_sha256 for
   * the same key is rejected with 409 DUPLICATE_TRANSACTION.
   */
  private readonly inFlightSubmissions = new Map<
    string,
    { xdrSha256: string; promise: Promise<unknown> }
  >();

  private async submitWithIdempotency(
    sourceAccount: string,
    idempotencyKey: string,
    xdr: string,
    submit: () => Promise<unknown>,
  ): Promise<unknown> {
    const compositeKey = `${sourceAccount}:${idempotencyKey}`;
    const xdrSha256 = createHash("sha256").update(xdr, "utf8").digest("hex");

    const existing = this.inFlightSubmissions.get(compositeKey);
    if (existing) {
      if (existing.xdrSha256 !== xdrSha256) {
        throw new ConflictException("DUPLICATE_TRANSACTION");
      }
      return existing.promise;
    }

    const promise = (async () => {
      try {
        return await submit();
      } finally {
        this.inFlightSubmissions.delete(compositeKey);
      }
    })();

    this.inFlightSubmissions.set(compositeKey, { xdrSha256, promise });
    return promise;
  }

  @Get()
  @RateLimitTier("public-read")
  @ApiOperation({
    summary: "Fetch recent Stellar transactions (payments)",
    description:
      "Fetches recent payment operations for a given account with caching and resilience. " +
      "Results are cached with configurable TTL (default 60 seconds) and support pagination via cursor. " +
      "Implements exponential backoff for Horizon API resilience and graceful degradation on failures. " +
      "This endpoint is rate-limited; API keys receive higher limits.",
  })
  @ApiResponse({
    status: 200,
    description: "List of normalized payment items",
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: "Invalid query parameters",
  })
  @ApiResponse({
    status: 429,
    description: "Rate limit exceeded",
  })
  @ApiResponse({
    status: 503,
    description:
      "Horizon service rate limit exceeded, unavailable, or backoff in effect",
  })
  @ApiResponse({
    status: 502,
    description: "Bad gateway when Horizon returns server errors",
  })
  async getTransactions(
    @Query() query: GetTransactionsQueryDto,
  ): Promise<TransactionResponseDto> {
    const { accountId, asset, limit, cursor } = query;

    return this.horizonService.getPayments(accountId, asset, limit, cursor);
  }
  @Post("compose")
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(NetworkSafetyGuard, ContractMethodAllowlistGuard)
  @RequiresFlag(TESTNET_CONTRACT_WRITES_FLAG)
  @EmergencyClassification(
    "blocked",
    "Composes a Soroban contract write transaction; must be halted during an incident to prevent on-chain mutations.",
  )
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async compose(@Body() dto: ComposeTransactionDto, @Req() req: Request) {
    const result = await this.transactionService.composeTransaction(dto);
    const result = await this.tracing.traceCompose(
      `compose:${dto.contractId}::${dto.method}`,
      () => this.transactionService.composeTransaction(dto),
    );
    return { ...result, correlationId: correlationIdOf(req) };
  }

  @Post("build")
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(NetworkSafetyGuard, ContractMethodAllowlistGuard)
  @RequiresFlag(TESTNET_CONTRACT_WRITES_FLAG)
  @EmergencyClassification(
    "blocked",
    "Builds unsigned Soroban XDR — same write pipeline as compose; blocked during emergency.",
  )
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({
    summary:
      "Build unsigned Soroban transaction XDR with canonical memo/params",
  })
  async buildUnsignedXdr(
    @Body() dto: ComposeTransactionDto,
    @Req() req: Request,
  ) {
    const result = await this.transactionService.composeTransaction(dto);
    return { ...result, correlationId: correlationIdOf(req) };
  }

  @Post("simulate")
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(NetworkSafetyGuard, ContractMethodAllowlistGuard)
  @RequiresFlag(TESTNET_CONTRACT_WRITES_FLAG)
  @EmergencyClassification(
    "blocked",
    "Simulates contract operations via Soroban RPC; submits to the RPC network, must stop when the kill switch fires.",
  )
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({
    summary: "Simulate contract operations with deterministic failure reasons",
  })
  async simulateOperation(
    @Body() dto: SimulateOperationDto,
    @Req() req: Request,
  ) {
    const result = await this.transactionService.simulateOperation(dto);
    return { ...result, correlationId: correlationIdOf(req) };
  }

  @Post("submit")
  @RateLimitTier("mutation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(NetworkSafetyGuard, ContractMethodAllowlistGuard)
  @RequiresFlag(TESTNET_CONTRACT_WRITES_FLAG)
  @EmergencyClassification(
    "blocked",
    "Submits a signed transaction to the Stellar network — highest-risk write; must be blocked immediately on emergency.",
  )
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async submit(
    @Body() dto: SubmitSignedTransactionDto,
    @Req() req: Request,
  ) {
    this.validateSubmissionXdr(dto.xdr);

    const idempotencyKey =
      (req.headers["idempotency-key"] as string | undefined) ??
      (req.headers["Idempotency-Key"] as string | undefined);

    const sourceAccount = dto.sourceAccount ?? "";

    const doSubmit = async () => {
      try {
        return await this.transactionService.submitSignedTransaction(dto);
      } catch (err) {
        // Reconcile Horizon tx_bad_seq / already-applied responses by checking
        // GET /transactions/{hash} before marking failed.
        const message = err instanceof Error ? err.message : String(err);
        if (
          message.includes("tx_bad_seq") ||
          message.includes("tx_already_applied") ||
          message.includes("already applied")
        ) {
          const txHash = (dto as { txHash?: string }).txHash;
          if (txHash) {
            const existing = await this.horizonService.getTransaction(txHash);
            if (existing && (existing as { successful?: boolean }).successful) {
              return { ...existing, status: "confirmed" };
            }
          }
        }
        throw err;
      }
    };

    if (idempotencyKey) {
      return this.submitWithIdempotency(
        sourceAccount,
        idempotencyKey,
        dto.xdr,
        doSubmit,
      );
    }

    return doSubmit();
  }
}

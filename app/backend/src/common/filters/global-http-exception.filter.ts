import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { ThrottlerException } from "@nestjs/throttler";
import { Request, Response } from "express";
import { AppConfigService } from "../../config";
import { MetricsService } from "../../metrics/metrics.service";
import { ErrorCatalog } from "../errors";

interface ErrorResponseBody {
  error: {
    code: string;
    message: string | string[];
    /** Stable trace identifier — always present on every error response. */
    traceId?: string;
    /** Stable alias for traceId — used by clients to trace requests */
    request_id?: string;
    correlationId?: string;
    details?: unknown;
  };
}

const DEFAULT_CODE = "INTERNAL_ERROR";
const DEFAULT_MESSAGE = "An unexpected error occurred";

type ValidationExceptionPayload = {
  code: "VALIDATION_ERROR";
  message?: string;
  fields: unknown;
};

type BusinessExceptionPayload = {
  message?: string | string[];
  code?: string;
  field?: string;
  /**
   * Structured diagnostics. Carried through to `error.details` so callers of
   * e.g. the indexer lag guard receive the ledger numbers that explain *why*
   * the request was rejected, rather than only a generic code.
   */
  details?: unknown;
};

type HttpExceptionResponse =
  | string
  | ValidationExceptionPayload
  | BusinessExceptionPayload;

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalHttpExceptionFilter.name);

  constructor(
    private readonly config: AppConfigService,
    private readonly metricsService?: MetricsService,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const isProduction = this.config.isProduction;

    // Extract correlation ID for traceability, falling back to the
    // async-local context when the request-scoped value is missing.
    const correlationId =
      ((request as Record<string, unknown>)["correlationId"] as
        | string
        | undefined) ?? getCorrelationId();

    // Always emit the correlation ID response header before writing the body.
    if (correlationId) {
      response.setHeader("X-Correlation-ID", correlationId);
      response.setHeader("x-request-id", correlationId);
      response.setHeader("x-correlation-id", correlationId);
    }

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: string = "INTERNAL_SERVER_ERROR";
    let message: string | string[] = "An unexpected error occurred";
    let details: unknown = undefined;

    if (exception instanceof ThrottlerException) {
      status = HttpStatus.TOO_MANY_REQUESTS;
      code = "RATE_LIMIT_EXCEEDED";
      const retryAfterSeconds = this.getRetryAfterSeconds(response);

      message =
        retryAfterSeconds > 0
          ? `Too many requests. Retry after ${retryAfterSeconds} seconds.`
          : "Too many requests. Please try again later.";

      details = {
        retryAfterSeconds,
      };

      const reqRecord = request as Record<string, unknown>;
      const rateLimitContext =
        (reqRecord["rateLimitContext"] as
          | { group?: string; tier?: string; keyType?: string }
          | undefined) ?? {};

      const route = this.resolveRoute(request);

      this.metricsService?.recordRateLimitedRequest(
        request.method,
        route,
        rateLimitContext.tier ?? rateLimitContext.group ?? "public",
        rateLimitContext.keyType ?? "ip",
      );
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse() as HttpExceptionResponse;

      if (typeof res === "string") {
        message = res;
        const explicitCode = (exception as HttpException & { horizonCode?: string }).horizonCode;
        code = explicitCode || this.getCodeForStatus(status);
      } else if (typeof res === "object" && res !== null) {
        // ✅ VALIDATION ERRORS
        if ("fields" in res) {
          const validation = res as ValidationExceptionPayload;

          return response.status(status).json({
            error: {
              code: "VALIDATION_ERROR",
              message: validation.message ?? "Validation failed",
              ...(correlationId ? { request_id: correlationId, correlationId } : {}),
              details: { fields: validation.fields ?? [] }
            },
          });
        }

        // ✅ BUSINESS ERRORS
        const business = res as BusinessExceptionPayload;

        const explicitCode = (exception as HttpException & { horizonCode?: string }).horizonCode;
        code = explicitCode || business.code || this.getCodeForStatus(status);
        message = business.message ?? exception.message;

        if (business.field) {
          details = { field: business.field };
        }

        if (business.details !== undefined) {
          const base =
            typeof details === "object" && details !== null
              ? (details as Record<string, unknown>)
              : {};
          const extra =
            typeof business.details === "object" && business.details !== null
              ? (business.details as Record<string, unknown>)
              : { detail: business.details };
          details = { ...base, ...extra };
        }
      }
    } else if (exception instanceof Error) {
      message = isProduction ? "Internal server error" : exception.message;
      code = "INTERNAL_SERVER_ERROR";

      // Log the full stack for server errors
      this.logger.error(
        `Unhandled exception: ${exception.message}`,
        exception.stack,
      );
    }

    const body: ErrorResponseBody = {
      error: {
        code,
        message,
        ...(correlationId ? { request_id: correlationId, correlationId } : {}),
        ...(details ? { details } : {}),
      },
    };

    response.status(status).json(body);
  }

  private getCodeForStatus(status: number): string {
    const entry = Object.values(ErrorCatalog).find(e => e.status === status);
    return entry ? entry.code : "INTERNAL_SERVER_ERROR";
  }

  private getRetryAfterSeconds(response: Response): number {
    const retryAfter = response.getHeader("Retry-After");
    if (typeof retryAfter === "string") {
      const parsed = Number(retryAfter);
      if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
    }

    return 0;
  }

  private resolveRoute(request: Request): string {
    const routePath = request.route?.path;
    const baseUrl = request.baseUrl ?? "";

    if (typeof routePath === "string" && routePath.length > 0) {
      return `${baseUrl}${routePath}`;
    }

    return request.path ?? request.url;
  }
}

import { Injectable, Logger, NestMiddleware } from "@nestjs/common";
import { createHash } from "crypto";
import { Request, Response, NextFunction } from "express";
import { AppConfigService } from "../config/app-config.service";
import { MetricsService } from "../metrics/metrics.service";

/** Only read-only methods may ever be mirrored. */
const SHADOW_SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Routes that must never be shadowed, even when listed in
 * SHADOW_TRAFFIC_ENDPOINTS. Matched as path prefixes (case-insensitive).
 */
const SHADOW_DENIED_PREFIXES = [
  "/admin",
  "/api-keys",
  "/privacy",
  "/transactions/submit",
];

/** Hard timeout for a single shadow request. */
export const SHADOW_REQUEST_TIMEOUT_MS = 500;

/** Maximum number of shadow requests in flight at once. */
export const SHADOW_MAX_IN_FLIGHT = 20;

/**
 * Headers that carry credentials or wallet signatures. Stripped before any
 * request is mirrored.
 */
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "set-cookie",
  "x-auth-token",
  "access-token",
  "x-wallet-signature",
  "x-wallet-address",
  "x-signature",
  "x-quickex-signature",
  "x-qx-signature",
  "x-anchor-signature",
  "x-webhook-signature",
  "x-hub-signature",
  "x-hub-signature-256",
]);

/**
 * ShadowTrafficMiddleware duplicates read-only requests to production
 * for testing and validation purposes without affecting the staging response.
 *
 * This middleware:
 * - Only operates when SHADOW_TRAFFIC_ENABLED is true
 * - Only shadows GET requests (read-only)
 * - Samples requests based on SHADOW_TRAFFIC_SAMPLE_RATE
 * - Only shadows endpoints listed in SHADOW_TRAFFIC_ENDPOINTS
 * - Never blocks or modifies the original request/response
 * - Logs all shadow attempts for monitoring
 *
 * CRITICAL: This middleware NEVER performs writes and is clearly gated behind
 * environment variables.
 */
@Injectable()
export class ShadowTrafficMiddleware implements NestMiddleware {
  private readonly logger = new Logger(ShadowTrafficMiddleware.name);
  private shadowEndpoints: Set<string>;
  private inFlight = 0;

  constructor(
    private readonly config: AppConfigService,
    private readonly metricsService: MetricsService,
  ) {
    // Parse shadow endpoints from comma-separated string
    const endpointsStr = this.config.shadowTrafficEndpoints;
    this.shadowEndpoints = new Set(
      endpointsStr
        .split(",")
        .map((e) => e.trim())
        .filter((e) => e.length > 0),
    );
  }

  use(req: Request, res: Response, next: NextFunction) {
    // Skip if shadow traffic is not enabled
    if (!this.config.shadowTrafficEnabled) {
      return next();
    }

    // Only shadow read-only methods; mutating methods are never mirrored.
    if (!SHADOW_SAFE_METHODS.has(req.method.toUpperCase())) {
      return next();
    }

    // Explicitly deny sensitive or mutating routes.
    if (this.isDeniedPath(req.path)) {
      return next();
    }

    // Check if this endpoint should be shadowed
    const shouldShadow = this.shouldShadowEndpoint(req.path);
    if (!shouldShadow) {
      return next();
    }

    // Apply deterministic sampling rate
    if (!this.shouldSample(req.originalUrl)) {
      this.metricsService.recordShadowTrafficRequest(
        req.method,
        req.path,
        res.statusCode,
        "skipped",
      );
      return next();
    }

    // Bound concurrency: drop the shadow rather than queue it.
    if (this.inFlight >= SHADOW_MAX_IN_FLIGHT) {
      this.metricsService.recordShadowTrafficRequest(
        req.method,
        req.path,
        res.statusCode,
        "skipped",
      );
      return next();
    }

    // Fire and forget - shadow the request
    this.shadowRequest(req);

    // Continue with original request without waiting
    next();
  }

  /**
   * Whether the path falls under a denied (sensitive/mutating) prefix
   */
  private isDeniedPath(path: string): boolean {
    const normalized = path.toLowerCase();
    return SHADOW_DENIED_PREFIXES.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
    );
  }

  /**
   * Check if the endpoint should be shadowed
   */
  private shouldShadowEndpoint(path: string): boolean {
    for (const endpoint of this.shadowEndpoints) {
      if (path.startsWith(endpoint)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Deterministic sampling: the same URL always gets the same decision for a
   * given sample rate, so results are reproducible across runs.
   */
  private shouldSample(key: string): boolean {
    const sampleRate = this.config.shadowTrafficSampleRate;
    if (sampleRate <= 0) return false;
    if (sampleRate >= 1) return true;
    const digest = createHash("sha256").update(key).digest();
    const bucket = digest.readUInt32BE(0) / 0x100000000;
    return bucket < sampleRate;
  }

  /**
   * Shadow the request to production
   * This is fire-and-forget and never affects the original response
   */
  private shadowRequest(req: Request): void {
    const productionUrl = this.config.productionBaseUrl;

    if (!productionUrl) {
      this.logger.warn(
        "Shadow traffic enabled but PRODUCTION_BASE_URL not configured",
      );
      return;
    }

    // Build the shadow URL
    const shadowUrl = `${productionUrl}${req.originalUrl}`;

    // Log shadow attempt
    this.logger.debug(
      `Shadowing request: ${req.method} ${req.path} -> ${shadowUrl}`,
    );

    // Fire and forget - use fetch with a hard timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      SHADOW_REQUEST_TIMEOUT_MS,
    );
    this.inFlight++;

    fetch(shadowUrl, {
      method: req.method,
      headers: this.sanitiseHeaders(req.headers),
      signal: controller.signal,
    })
      .then((response) => {
        clearTimeout(timeoutId);
        this.inFlight--;
        this.metricsService.recordShadowTrafficRequest(
          req.method,
          req.path,
          response.status,
          "success",
        );
        this.logger.debug(
          `Shadow request successful: ${req.method} ${req.path} -> ${response.status}`,
        );
      })
      .catch((error) => {
        clearTimeout(timeoutId);
        this.inFlight--;
        this.metricsService.recordShadowTrafficRequest(
          req.method,
          req.path,
          0,
          "error",
        );

        // Log errors but don't fail the original request
        if (error.name === "AbortError") {
          this.logger.warn(`Shadow request timeout: ${req.method} ${req.path}`);
        } else {
          this.logger.warn(
            `Shadow request failed: ${req.method} ${req.path} - ${error.message}`,
          );
        }
      });
  }

  /**
   * Sanitize headers to remove sensitive information
   * Never forward authentication tokens or API keys to production
   */
  private sanitiseHeaders(headers: Request["headers"]): Record<string, string> {
    const sanitized: Record<string, string> = {};

    for (const [key, value] of Object.entries(headers)) {
      if (SENSITIVE_HEADERS.has(key.toLowerCase())) {
        continue; // Skip sensitive headers
      }

      if (typeof value === "string") {
        sanitized[key] = value;
      } else if (Array.isArray(value)) {
        sanitized[key] = value.join(",");
      }
    }

    // Add shadow marker header for production to identify shadow traffic
    sanitized["X-Shadow-Traffic"] = "true";

    return sanitized;
  }
}

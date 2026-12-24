import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  UseInterceptors,
} from "@nestjs/common";
import { createHash } from "crypto";
import type { Request, Response } from "express";
import { Observable, map } from "rxjs";

export interface ETagOptions {
  /**
   * `auto` (default): private when the request carries credentials, public
   * otherwise. `private`: always private, for endpoints whose payload is
   * never shared across callers.
   */
  visibility?: "auto" | "private";
}

/** Request headers that identify an authenticated caller. */
const CREDENTIAL_HEADERS = ["authorization", "x-api-key", "cookie"] as const;

function hasCredentials(req: Request): boolean {
  return CREDENTIAL_HEADERS.some((header) => req.headers[header] !== undefined);
}

/**
 * Weak ETag derived from the SHA-256 of the serialized payload. Any change to
 * the body changes the tag, so writes invalidate cached representations
 * without any explicit bookkeeping.
 */
export function computeWeakEtag(body: unknown): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(body))
    .digest("hex");
  return `W/"${digest}"`;
}

/**
 * Adds an ETag, Cache-Control and Vary to GET responses.
 *
 * When the client's If-None-Match matches the ETag, Express's own conditional
 * GET handling (res.send -> req.fresh) answers 304 Not Modified with an empty
 * body. Relying on that path keeps the status decision out of the interceptor,
 * because Nest sets the route status after interceptors run.
 */
@Injectable()
export class ETagInterceptor implements NestInterceptor {
  constructor(private readonly options: ETagOptions = {}) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    if (req.method !== "GET" && req.method !== "HEAD") {
      return next.handle();
    }

    return next.handle().pipe(
      map((body) => {
        if (body === undefined || body === null || res.headersSent) {
          return body;
        }
        // Streams, files and SSE are not JSON payloads; leave them untouched.
        if (typeof body !== "object") {
          return body;
        }

        const isPrivate =
          this.options.visibility === "private" || hasCredentials(req);

        res.vary("X-API-Key");
        res.vary("Origin");
        res.setHeader(
          "Cache-Control",
          isPrivate ? "private, no-cache" : "public, max-age=0, must-revalidate",
        );
        res.setHeader("ETag", computeWeakEtag(body));
        return body;
      }),
    );
  }
}

/** Applies ETag handling to a route or controller. */
export function ETag(options?: ETagOptions): MethodDecorator & ClassDecorator {
  return UseInterceptors(new ETagInterceptor(options));
}

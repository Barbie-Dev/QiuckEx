import { Injectable, NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";

/** Maximum allowed nesting depth for a JSON request body. */
export const JSON_MAX_DEPTH = 12;

/** Keys that enable prototype pollution when merged into plain objects. */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type JsonPayloadViolation = "depth" | "forbidden-key";

/**
 * Walks a parsed JSON value iteratively (no recursion, so a hostile payload
 * cannot exhaust the call stack) and reports the first violation found.
 */
export function findJsonPayloadViolation(
  root: unknown,
  maxDepth = JSON_MAX_DEPTH,
): JsonPayloadViolation | null {
  const stack: Array<{ value: unknown; depth: number }> = [
    { value: root, depth: 1 },
  ];

  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (value === null || typeof value !== "object") {
      continue;
    }
    if (depth > maxDepth) {
      return "depth";
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        stack.push({ value: item, depth: depth + 1 });
      }
      continue;
    }

    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return "forbidden-key";
      }
      stack.push({
        value: (value as Record<string, unknown>)[key],
        depth: depth + 1,
      });
    }
  }

  return null;
}

/**
 * Rejects JSON bodies that are too deeply nested or contain prototype-pollution
 * keys, before any controller or DTO transform runs. Responds with the same
 * `VALIDATION_ERROR` code used by the global ValidationPipe.
 *
 * Registered in AppModule after the body parser, so `req.body` is populated.
 */
@Injectable()
export class JsonPayloadGuardMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    if (req.body === undefined || req.body === null) {
      return next();
    }

    const violation = findJsonPayloadViolation(req.body);
    if (violation === null) {
      return next();
    }

    const message =
      violation === "depth"
        ? `JSON body exceeds maximum nesting depth of ${JSON_MAX_DEPTH}`
        : "JSON body contains a forbidden key";

    res.status(400).json({
      code: "VALIDATION_ERROR",
      message,
      fields: [],
    });
  }
}

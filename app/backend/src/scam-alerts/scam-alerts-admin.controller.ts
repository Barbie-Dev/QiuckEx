import { Body, Controller, Headers, HttpCode, HttpStatus, Param, Post, Req, UseGuards } from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Request } from "express";

import { ApiKeyGuard } from "../auth/guards/api-key.guard";
import { RequireScopes } from "../auth/decorators/require-scopes.decorator";
import { RateLimitGroupTag } from "../auth/decorators/rate-limit-group.decorator";
import { ScamAlertOverrideService } from "./overrides/scam-alert-override.service";

class CreateScamAlertOverrideBody {
  merchantAddress?: string;
  /** Omit or null for every overridable rule. */
  ruleIds?: string[] | null;
  /** Mandatory audit reason (at least 10 characters). */
  reason?: string;
  /** ISO-8601 expiry, at most 90 days ahead. */
  expiresAt?: string;
}

class RevokeScamAlertOverrideBody {
  reason?: string;
}

type ApiKeyRequest = Request & { apiKey?: { id: string; scopes: string[] } };

function actorOf(request: ApiKeyRequest): string {
  const id = request.apiKey?.id;
  return id ? `api-key:${id}` : "api-key:unidentified";
}

/**
 * Admin surface for false-positive overrides (issue #747). Every route requires the
 * `admin` scope, and every mutation is audit-logged with its reason.
 */
@ApiTags("scam-alerts-admin")
@ApiHeader({ name: "X-API-Key", description: "Admin-scoped API key", required: true })
@UseGuards(ApiKeyGuard)
@RequireScopes("admin")
@RateLimitGroupTag("authenticated")
@Controller("admin/scam-alerts")
export class ScamAlertsAdminController {
  constructor(private readonly overrides: ScamAlertOverrideService) {}

  @Post("overrides")
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: "Create a false-positive override for a verified merchant",
    description:
      "Suppresses the named alerts (or all overridable alerts) for one merchant address until expiresAt. " +
      "Rules stay active for everyone else. Blacklist and external-address alerts cannot be overridden.",
  })
  @ApiResponse({ status: 201, description: "Override created" })
  @ApiResponse({ status: 400, description: "Invalid address, reason, expiry or rule id" })
  async createOverride(
    @Body() body: CreateScamAlertOverrideBody,
    @Req() request: ApiKeyRequest,
    @Headers("x-correlation-id") correlationId?: string,
  ) {
    return this.overrides.createOverride({
      merchantAddress: body.merchantAddress,
      ruleIds: body.ruleIds,
      reason: body.reason,
      expiresAt: body.expiresAt,
      actor: actorOf(request),
      correlationId,
    });
  }

  @Post("overrides/:id/revoke")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Revoke a false-positive override",
    description: "Ends the override immediately on this replica and within the cache TTL elsewhere. Requires a reason.",
  })
  @ApiResponse({ status: 200, description: "Override revoked (or already revoked)" })
  @ApiResponse({ status: 404, description: "Unknown override" })
  async revokeOverride(
    @Param("id") id: string,
    @Body() body: RevokeScamAlertOverrideBody,
    @Req() request: ApiKeyRequest,
    @Headers("x-correlation-id") correlationId?: string,
  ) {
    return this.overrides.revokeOverride({
      overrideId: id,
      reason: body.reason,
      actor: actorOf(request),
      correlationId,
    });
  }
}

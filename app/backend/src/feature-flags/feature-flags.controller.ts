import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Request } from 'express';

import {
  FeatureFlagQueryDto,
  FeatureFlagSnapshotQueryDto,
  FeatureFlagSnapshotResponseDto,
  UpdateFeatureFlagDto,
} from './feature-flags.dto';
import { FeatureFlagsService } from './feature-flags.service';
import { RateLimitTier } from '../auth/decorators/rate-limit-group.decorator';
import { ApiKeyGuard } from '../auth/guards/api-key.guard';
import { RequireScopes } from '../auth/decorators/require-scopes.decorator';

/**
 * Express request enriched by `ApiKeyGuard`. The guard validates the
 * `x-api-key` header and attaches the resolved key record, which is the only
 * trustworthy source of actor identity for admin mutations.
 */
type AdminRequest = Request & {
  apiKey?: {
    id?: string;
    name?: string;
  };
};

/**
 * Derive the audited actor from the authenticated API key rather than a
 * client-supplied header. Falls back to a generic label only when the guard
 * did not attach a key (e.g. a route intentionally left public).
 */
function resolveAdminActor(req: AdminRequest): string {
  const name = req.apiKey?.name?.trim();
  if (name) return name;

  const id = req.apiKey?.id?.trim();
  if (id) return id;

  return 'admin-api';
}

@ApiTags('feature-flags')
@ApiHeader({
  name: 'X-Admin-Actor',
  description:
    'Actor identity for audit attribution when an API key is not present. ' +
    'Required for admin write operations when no X-API-Key header is provided.',
  required: false,
})
@Controller()
export class FeatureFlagsController {
  constructor(
    private readonly featureFlagsService: FeatureFlagsService,
    private readonly auditService: AuditService,
  ) {}

  @Get('admin/feature-flags')
  @UseGuards(ApiKeyGuard)
  @RequireScopes('admin')
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'List feature flags and flag store status' })
  async listFlags() {
    return this.featureFlagsService.listFlags();
  }

  @Patch('admin/feature-flags/username.ranking_weights')
  @ApiOperation({
    summary: 'Update username search ranking weights',
    description:
      'Updates the `username.ranking_weights` feature flag metadata with new ranking ' +
      'weights. Weights are relative—they are normalised internally before scoring so ' +
      'the caller need not ensure they sum to 1. ' +
      '\n\n**Ranking formula (after normalisation):**\n' +
      '```\n' +
      'score = w_similarity   * normalizedSimilarity\n' +
      '      + w_txVolume     * normalizedTxVolume\n' +
      '      + w_lastActiveAt * normalizedRecency\n' +
      '      + w_isFeatured   * (isFeatured ? 1 : 0)\n' +
      '```\n' +
      'Changes take effect within 60 seconds (cache TTL).',
  })
  @ApiBody({ type: UpdateRankingWeightsDto })
  @ApiResponse({ status: 200, description: 'Ranking weights updated' })
  async updateRankingWeights(
    @Body() body: UpdateRankingWeightsDto,
    @Headers('x-admin-actor') actorHeader?: string,
  ) {
    const actor = actorHeader?.trim() || 'admin-ui';
    const FLAG_KEY = 'username.ranking_weights';
    // Load the current flag so we can merge the incoming partial weights into
    // the existing metadata rather than replacing unmentioned keys.
    const current = await this.featureFlagsService.getFlagOrThrow(FLAG_KEY);
    const currentMeta = (current.metadata ?? {}) as Record<string, unknown>;
    const mergedMeta: Record<string, unknown> = {
      ...currentMeta,
      ...(body.similarity !== undefined ? { similarity: body.similarity } : {}),
      ...(body.transactionVolume !== undefined ? { transactionVolume: body.transactionVolume } : {}),
      ...(body.lastActiveAt !== undefined ? { lastActiveAt: body.lastActiveAt } : {}),
      ...(body.isFeatured !== undefined ? { isFeatured: body.isFeatured } : {}),
    };
    return this.featureFlagsService.updateFlag(FLAG_KEY, { metadata: mergedMeta }, actor);
  }

  @Get('admin/feature-flags/:key')
  @UseGuards(ApiKeyGuard)
  @RequireScopes('admin')
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Get a single feature flag' })
  async getFlag(@Param('key') key: string) {
    return this.featureFlagsService.getFlagOrThrow(key);
  }

  @Patch('admin/feature-flags/:key')
  @UseGuards(ApiKeyGuard)
  @RequireScopes('admin')
  @RateLimitTier("mutation")
  @ApiOperation({ summary: 'Update a feature flag and audit the change' })
  @ApiResponse({ status: 200, description: 'Feature flag updated successfully' })
  @ApiResponse({ status: 403, description: 'Anonymous changes are blocked' })
  async updateFlag(
    @Param('key') key: string,
    @Body() body: UpdateFeatureFlagDto,
    @Req() req: AdminRequest,
  ) {
    const actor = resolveAdminActor(req);
    return this.featureFlagsService.updateFlag(key, body, actor);
  }

  @Get('feature-flags/:key/evaluate')
  @RateLimitTier("public-read")
  @ApiOperation({ summary: 'Evaluate a feature flag for user/environment context' })
  async evaluateFlag(
    @Param('key') key: string,
    @Query() query: FeatureFlagQueryDto,
  ) {
    return this.featureFlagsService.evaluateFlag(key, query);
  }

  @Get('feature-flags/snapshot')
  @RateLimitTier("public-read")
  @ApiOperation({
    summary: 'Feature flag snapshot',
    description:
      'Returns a read-only snapshot of effective feature flags for clients and admin tooling. ' +
      'Sensitive/internal flags are excluded. When X-Preview-Scope header is present, ' +
      'preview override status is included.',
  })
  async getSnapshot(
    @Query() query: FeatureFlagSnapshotQueryDto,
    @Req() req: Request,
  ): Promise<FeatureFlagSnapshotResponseDto> {
    return this.featureFlagsService.getSnapshot(
      query.environment,
      req.previewScope,
    );
  }
}

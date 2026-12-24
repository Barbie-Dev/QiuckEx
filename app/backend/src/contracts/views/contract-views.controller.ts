import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ApiKeyGuard } from '../../auth/guards/api-key.guard';
import { RateLimitGroupTag, RateLimitTier } from '../../auth/decorators/rate-limit-group.decorator';
import {
  ContractViewsService,
  type ContractMetadataView,
  type EscrowSummaryView,
  type FeeConfigView,
  type LinkSummaryView,
  type PauseStateView,
  type PrivacyAwareEscrowView,
} from './contract-views.service';

@ApiTags('contracts')
@ApiHeader({
  name: 'X-API-Key',
  description: 'Optional API key for higher rate limits.',
  required: false,
})
@RateLimitGroupTag('public')
@UseGuards(ApiKeyGuard)
@Controller('v1/contracts/views')
export class ContractViewsController {
  constructor(private readonly views: ContractViewsService) {}

  @Get('fee-config')
  @RateLimitTier('public-read')
  @ApiOperation({
    summary: 'Current fee configuration',
    description:
      'Returns the fee basis points, fee recipient address, and minimum fee ' +
      'currently set on the contract.  Results are cached for 15 s.',
  })
  @ApiResponse({ status: 200, description: 'Fee configuration.' })
  getFeeConfig(): Promise<FeeConfigView> {
    return this.views.getFeeConfig();
  }

  @Get('pause-state')
  @RateLimitTier('public-read')
  @ApiOperation({
    summary: 'Contract pause state',
    description:
      'Returns whether the contract is currently paused and, if so, the ledger ' +
      'at which it was paused.  Results are cached for 15 s.',
  })
  @ApiResponse({ status: 200, description: 'Pause state.' })
  getPauseState(): Promise<PauseStateView> {
    return this.views.getPauseState();
  }

  @Get('metadata')
  @RateLimitTier('public-read')
  @ApiOperation({
    summary: 'Contract metadata',
    description:
      'Returns the contract name, version, network, and deploy ledger.  Safe to ' +
      'call on page load for a sanity-check against expected contract config.',
  })
  @ApiResponse({ status: 200, description: 'Contract metadata.' })
  getMetadata(): Promise<ContractMetadataView> {
    return this.views.getContractMetadata();
  }

  @Get('escrow/:id')
  @RateLimitTier('public-read')
  @ApiOperation({
    summary: 'Escrow summary by ID',
    description:
      'Fetches the current on-chain state of a single escrow record.  Includes ' +
      'expiry status so the UI can render "expired" without a separate ledger lookup.',
  })
  @ApiParam({ name: 'id', description: 'On-chain escrow identifier' })
  @ApiResponse({ status: 200, description: 'Escrow summary.' })
  @ApiResponse({ status: 404, description: 'Escrow not found or TTL expired.' })
  getEscrow(@Param('id') id: string): Promise<EscrowSummaryView> {
    return this.views.getEscrowSummary(id);
  }

  @Get('escrow/:id/details')
  @ApiOperation({
    summary: 'Detailed escrow view with privacy-aware field redaction',
    description:
      'Returns a detailed view of the escrow with privacy-aware field redaction. ' +
      'Sensitive fields (amount, owner, arbiter, memo) are redacted when the ' +
      'escrow owner has privacy enabled and the caller is not the owner or arbiter.',
  })
  @ApiParam({ name: 'id', description: 'On-chain escrow identifier' })
  @ApiParam({ name: 'caller', description: 'Caller address for privacy check', required: false })
  @ApiResponse({ status: 200, description: 'Detailed escrow view.' })
  @ApiResponse({ status: 404, description: 'Escrow not found or TTL expired.' })
  getEscrowDetails(
    @Param('id') id: string,
    @Param('caller') caller?: string,
  ): Promise<PrivacyAwareEscrowView> {
    return this.views.getEscrowDetails(id, caller ?? '');
  }

  @Get('link/:identifier')
  @RateLimitTier('public-read')
  @ApiOperation({
    summary: 'Payment link summary by slug or ID',
    description:
      'Returns the on-chain summary for a payment link so the UI can render ' +
      'amount, asset, and active state without hitting the indexer.',
  })
  @ApiParam({ name: 'identifier', description: 'Link slug or on-chain ID' })
  @ApiResponse({ status: 200, description: 'Link summary.' })
  @ApiResponse({ status: 404, description: 'Link not found or TTL expired.' })
  getLink(@Param('identifier') identifier: string): Promise<LinkSummaryView> {
    return this.views.getLinkSummary(identifier);
  }
}
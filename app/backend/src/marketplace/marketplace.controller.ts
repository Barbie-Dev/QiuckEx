import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  TooManyRequestsException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { MarketplaceService } from './marketplace.service';
import { RateLimitTier } from '../auth/decorators/rate-limit-group.decorator';
import {
  ListUsernameDto,
  PlaceBidDto,
  AcceptBidDto,
  CancelListingDto,
  MarketplaceListingDetailDto,
  GetMarketplaceListingsDto,
} from './dto';
import { MarketplaceError, MarketplaceErrorCode } from './errors';

@ApiTags('marketplace')
@Controller('marketplace')
export class MarketplaceController {
  constructor(private readonly marketplaceService: MarketplaceService) {}

  @Post('list')
  @RateLimitTier('mutation')
  @ApiOperation({ summary: 'List a username for sale' })
  @ApiBody({ type: ListUsernameDto })
  @ApiResponse({ status: 201, description: 'Listing created' })
  @ApiResponse({ status: 400, description: 'Invalid input' })
  @ApiResponse({ status: 403, description: 'Username not owned by this wallet' })
  @ApiResponse({ status: 409, description: 'Username already listed' })
  async listUsername(@Body() body: ListUsernameDto) {
    try {
      const listing = await this.marketplaceService.listUsername(
        body.username,
        body.sellerPublicKey,
        body.askingPrice,
      );
      return { listing };
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Get()
  @RateLimitTier('search')
  @ApiOperation({ summary: 'Get active listings with sort, filter, and pagination' })
  @ApiQuery({ name: 'limit', required: false, example: 20, description: 'Items per page (1-100)' })
  @ApiQuery({ name: 'cursor', required: false, description: 'Opaque pagination cursor' })
  @ApiQuery({ name: 'sort', required: false, enum: ['newest', 'ending_soon', 'price_asc', 'price_desc'] })
  @ApiQuery({ name: 'min_price', required: false, description: 'Minimum asking price (inclusive)' })
  @ApiQuery({ name: 'max_price', required: false, description: 'Maximum asking price (inclusive)' })
  @ApiQuery({ name: 'username', required: false, description: 'Filter by username substring' })
  @ApiResponse({ status: 200, description: 'List of active listings with bid summary data' })
  @ApiResponse({ status: 400, description: 'Invalid sort, filter, or pagination parameters' })
  async getActiveListings(@Query() query: GetMarketplaceListingsDto) {
    try {
      return await this.marketplaceService.queryListings(query);
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Get(':listingId/detail')
  @RateLimitTier('public-read')
  @ApiOperation({ summary: 'Get listing detail with bids and action hints' })
  @ApiParam({ name: 'listingId', description: 'Listing UUID' })
  @ApiQuery({
    name: 'viewerPublicKey',
    required: false,
    description: 'Optional viewer wallet for bid eligibility hints',
  })
  @ApiResponse({ status: 200, description: 'Listing detail payload' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  async getListingDetail(
    @Param('listingId') listingId: string,
    @Query('viewerPublicKey') viewerPublicKey?: string,
  ): Promise<MarketplaceListingDetailDto> {
    try {
      const detail = await this.marketplaceService.getListingDetail(
        listingId,
        viewerPublicKey?.trim() || null,
      );
      return detail;
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Get(':listingId')
  @RateLimitTier('public-read')
  @ApiOperation({ summary: 'Get a specific listing' })
  @ApiParam({ name: 'listingId', description: 'Listing UUID' })
  @ApiResponse({ status: 200, description: 'Listing details' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  async getListing(@Param('listingId') listingId: string) {
    try {
      const listing = await this.marketplaceService.getListing(listingId);
      return { listing };
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Delete(':listingId')
  @RateLimitTier('mutation')
  @ApiOperation({ summary: 'Cancel a listing' })
  @ApiParam({ name: 'listingId', description: 'Listing UUID' })
  @ApiBody({ type: CancelListingDto })
  @ApiResponse({ status: 200, description: 'Listing cancelled' })
  @ApiResponse({ status: 403, description: 'Not the seller' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  @ApiResponse({ status: 429, description: 'Marketplace action limit exceeded' })
  async cancelListing(
    @Param('listingId') listingId: string,
    @Body() body: CancelListingDto,
  ) {
    try {
      await this.marketplaceService.cancelListing(listingId, body.sellerPublicKey);
      return { ok: true };
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Post(':listingId/bid')
  @RateLimitTier('mutation')
  @ApiOperation({ summary: 'Place a bid on a listing' })
  @ApiParam({ name: 'listingId', description: 'Listing UUID' })
  @ApiBody({ type: PlaceBidDto })
  @ApiResponse({ status: 201, description: 'Bid placed' })
  @ApiResponse({ status: 400, description: 'Seller cannot bid on own listing' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  @ApiResponse({ status: 429, description: 'Marketplace action limit exceeded' })
  async placeBid(
    @Param('listingId') listingId: string,
    @Body() body: PlaceBidDto,
  ) {
    try {
      const bid = await this.marketplaceService.placeBid(
        listingId,
        body.bidderPublicKey,
        body.bidAmount,
        body.signature,
        body.signedAt,
      );
      return { bid };
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Get(':listingId/bids')
  @RateLimitTier('public-read')
  @ApiOperation({ summary: 'Get all bids for a listing' })
  @ApiParam({ name: 'listingId', description: 'Listing UUID' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (1-100)', example: 20 })
  @ApiQuery({ name: 'cursor', required: false, description: 'Opaque pagination cursor' })
  @ApiResponse({ status: 200, description: 'List of bids' })
  @ApiResponse({ status: 404, description: 'Listing not found' })
  async getBids(
    @Param('listingId') listingId: string,
    @Query('limit') limit = 20,
    @Query('cursor') cursor?: string,
  ) {
    try {
      const result = await this.marketplaceService.getBids(listingId, Number(limit), cursor ?? null);
      return {
        bids: result.bids,
        next_cursor: result.next_cursor,
        has_more: result.has_more,
      };
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  @Post(':listingId/accept-bid/:bidId')
  @RateLimitTier('mutation')
  @ApiOperation({ summary: 'Accept a bid — atomically transfers username ownership after verifying on-chain payment' })
  @ApiParam({ name: 'listingId', description: 'Listing UUID' })
  @ApiParam({ name: 'bidId', description: 'Bid UUID' })
  @ApiBody({ type: AcceptBidDto })
  @ApiResponse({ status: 200, description: 'Bid accepted and ownership transferred' })
  @ApiResponse({ status: 400, description: 'Bid not pending, listing not active, or payment missing/unverified/mismatched' })
  @ApiResponse({ status: 403, description: 'Not the seller' })
  @ApiResponse({ status: 404, description: 'Listing or bid not found' })
  @ApiResponse({ status: 409, description: 'Payment transaction already used' })
  async acceptBid(
    @Param('listingId') listingId: string,
    @Param('bidId') bidId: string,
    @Body() body: AcceptBidDto,
  ) {
    try {
      await this.marketplaceService.acceptBid(
        listingId,
        bidId,
        body.sellerPublicKey,
        body.paymentTxHash,
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof MarketplaceError) {
        this.throwHttp(err);
      }
      throw err;
    }
  }

  private throwHttp(err: MarketplaceError): never {
    switch (err.code) {
      case MarketplaceErrorCode.LISTING_NOT_FOUND:
      case MarketplaceErrorCode.BID_NOT_FOUND:
        throw new NotFoundException({ code: err.code, message: err.message });
      case MarketplaceErrorCode.UNAUTHORIZED:
      case MarketplaceErrorCode.USERNAME_NOT_OWNED:
        throw new ForbiddenException({ code: err.code, message: err.message });
      case MarketplaceErrorCode.ALREADY_LISTED:
      case MarketplaceErrorCode.PAYMENT_ALREADY_USED:
        throw new ConflictException({ code: err.code, message: err.message });
      case MarketplaceErrorCode.LISTING_LIMIT_REACHED:
      case MarketplaceErrorCode.BID_LIMIT_REACHED:
        throw new TooManyRequestsException({ code: err.code, message: err.message });
      case MarketplaceErrorCode.COMPLIANCE_RESTRICTED:
        throw new ForbiddenException({ code: err.code, message: err.message });
      default:
        throw new BadRequestException({ code: err.code, message: err.message });
    }
  }
}

import {
  BadRequestException,
  Controller,
  Get,
  HttpException,
  Logger,
  NotFoundException,
  Query,
  ServiceUnavailableException,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiResponse, ApiHeader } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from "class-validator";

import { HorizonService } from "../transactions/horizon.service";
import { ApiKeyGuard } from "../auth/guards/api-key.guard";
import { DataFreshnessInterceptor } from "../indexer-lag/data-freshness.interceptor";
import { PaymentsService } from "./payments.service";
import { RateLimitTier } from "../auth/decorators/rate-limit-group.decorator";

export class RecentPaymentsQuery {
  @IsString()
  @IsNotEmpty()
  @Matches(/^G[A-Z2-7]{55}$/)
  address: string;

  @IsOptional()
  @IsString()
  since?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 20;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,40}$/)
  cursor?: string;
}

@ApiTags("payments")
@ApiHeader({
  name: "X-API-Key",
  description: "Optional API key for higher rate limits",
  required: false,
})
@UseGuards(ApiKeyGuard)
@UseInterceptors(DataFreshnessInterceptor)
@Controller("payments")
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get("recent")
  @RateLimitTier("search")
  @ApiOperation({
    summary: "Fetch recent payments for an address",
    description:
      "Returns read-only Stellar payment operations ordered newest first. " +
      "Use nextCursor to fetch the next page; requests are safe to retry.",
  })
  @ApiResponse({ status: 200, description: "List of recent payments" })
  @ApiResponse({ status: 400, description: "Malformed query or expired cursor" })
  @ApiResponse({ status: 401, description: "Invalid optional API key" })
  @ApiResponse({ status: 503, description: "Horizon is unavailable" })
  async recent(@Query() query: RecentPaymentsQuery) {
    const { address, since, limit } = query;

    return this.paymentsService.getRecentPayments({
      address,
      since,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

import { Body, Controller, Header, Post, UseGuards } from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from "@nestjs/swagger";
import { IsNotEmpty, IsObject, IsString } from "class-validator";
import { PrivacyService, StealthEnvelope } from "./privacy.service";
import {
  ExcludePrivacyTelemetry,
  PRIVACY_DEBUG_WARNING,
  PrivacyDebugGuard,
} from "./privacy-debug.guard";
import { RateLimitTier } from "../auth/decorators/rate-limit-group.decorator";
import { RequireApiKey } from "../auth/decorators/require-api-key.decorator";
import { RequireScopes } from "../auth/decorators/require-scopes.decorator";
import { ApiKeyGuard } from "../auth/guards/api-key.guard";

export class EncryptRecipientDto {
  @IsString()
  @IsNotEmpty()
  recipientAddress!: string;

  @IsString()
  @IsNotEmpty()
  recipientViewPublicKeyPem!: string;
}

export class DeriveSecretDto {
  @IsString()
  @IsNotEmpty()
  privateKeyPem!: string;

  @IsString()
  @IsNotEmpty()
  publicKeyPem!: string;
}

export class DecryptEnvelopeDto {
  @IsObject()
  @IsNotEmpty()
  envelope!: StealthEnvelope;

  @IsString()
  @IsNotEmpty()
  recipientViewPrivateKeyPem!: string;
}

class DeletionChallengeDto {
  subject!: string;
  subjectKind?: DeletionSubjectKind;
}

class DeletionRequestDto {
  subject?: string;
  subjectKind?: DeletionSubjectKind;
  challengeId!: string;
  signature!: string;
}

type ApiKeyRequest = Request & { apiKey?: { id: string; scopes: string[] } };

function actorOf(request: ApiKeyRequest): string {
  const id = request.apiKey?.id;
  return id ? `api-key:${id}` : `anonymous:${request.ip ?? "unknown"}`;
}

@ApiTags("privacy")
@Controller("privacy")
export class PrivacyController {
  constructor(
    private readonly privacyService: PrivacyService,
    private readonly deletionRequestService: DeletionRequestService,
  ) {}

  @Post("encrypt-recipient")
  @RateLimitTier("mutation")
  @ApiOperation({
    summary: "Encrypt recipient metadata using recipient view public key",
    description:
      "Production-safe non-custodial stealth encryption. Accepts only the recipient's public view key (SPKI PEM); private keys never leave the client.",
  })
  encryptRecipient(@Body() body: EncryptRecipientDto) {
    return this.privacyService.encryptRecipientForViewKey(
      body.recipientAddress,
      body.recipientViewPublicKeyPem,
    );
  }

  @Post("derive-shared-secret")
  @RateLimitTier("mutation")
  @UseGuards(PrivacyDebugGuard, ApiKeyGuard)
  @RequireApiKey()
  @RequireScopes("admin")
  @ExcludePrivacyTelemetry()
  @ApiBearerAuth()
  @ApiHeader({
    name: "X-API-Key",
    description: "Admin-scoped API key (local/dev debug only)",
    required: true,
  })
  @Header("X-Privacy-Debug-Warning", PRIVACY_DEBUG_WARNING)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary:
      "Derive X25519 shared secret (local/dev-only admin debug endpoint; disabled in production)",
    deprecated: true,
    description:
      "WARNING: Local/dev-only integration testing helper. Disabled in production and gated behind PRIVACY_DEBUG_ENDPOINTS_ENABLED=true plus an admin-scoped API key. Production stealth-address flows must perform ECDH derivation client-side.",
  })
  deriveSharedSecret(@Body() body: DeriveSecretDto) {
    return {
      sharedSecretHex: this.privacyService.deriveSharedSecretHex(
        body.privateKeyPem,
        body.publicKeyPem,
      ),
      warning: PRIVACY_DEBUG_WARNING,
    };
  }

  @Post("decrypt-recipient")
  @RateLimitTier("mutation")
  @UseGuards(PrivacyDebugGuard, ApiKeyGuard)
  @RequireApiKey()
  @RequireScopes("admin")
  @ExcludePrivacyTelemetry()
  @ApiBearerAuth()
  @ApiHeader({
    name: "X-API-Key",
    description: "Admin-scoped API key (local/dev debug only)",
    required: true,
  })
  @Header("X-Privacy-Debug-Warning", PRIVACY_DEBUG_WARNING)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary:
      "Decrypt recipient metadata envelope (local/dev-only admin debug endpoint; disabled in production)",
    deprecated: true,
    description:
      "WARNING: Local/dev-only integration testing helper. Disabled in production and gated behind PRIVACY_DEBUG_ENDPOINTS_ENABLED=true plus an admin-scoped API key. Production stealth-address flows must decrypt envelopes client-side.",
  })
  decryptRecipient(@Body() body: DecryptEnvelopeDto) {
    return {
      recipientAddress: this.privacyService.decryptRecipientEnvelope(
        body.envelope,
        body.recipientViewPrivateKeyPem,
      ),
      warning: PRIVACY_DEBUG_WARNING,
    };
  }

  // ── Retention & deletion (issue #307) ──────────────────────────────────

  @Get("retention-policy")
  @RateLimitGroupTag("public")
  @UseGuards(ApiKeyGuard)
  @ApiOperation({
    summary: "Get the published retention and deletion policy",
    description:
      "Machine-readable view of docs/policies/DATA-RETENTION-PRIVACY-POLICY.md: categories, retention windows, " +
      "deletion methods, holds, SLA and error codes. Contains no personal data.",
  })
  @ApiResponse({ status: 200, description: "Retention policy document" })
  getRetentionPolicy() {
    return this.deletionRequestService.getPolicy();
  }

  @Post("deletion-requests/challenge")
  @HttpCode(HttpStatus.OK)
  @RateLimitGroupTag("public")
  @UseGuards(ApiKeyGuard)
  @ApiOperation({
    summary: "Issue a single-use proof-of-control challenge",
    description:
      "Returns the canonical string the subject must sign with their Stellar key (self-custody: QuickEx never " +
      "holds keys). TTL is the policy challengeTtlSeconds (900s) and the challenge is single-use.",
  })
  @ApiResponse({ status: 200, description: "Challenge issued" })
  @ApiResponse({ status: 403, description: "DELETION_INTAKE_DISABLED" })
  @ApiResponse({ status: 404, description: "DELETION_SUBJECT_NOT_FOUND" })
  issueDeletionChallenge(@Body() body: DeletionChallengeDto) {
    return this.deletionRequestService.issueChallenge({
      subject: body.subject,
      subjectKind: body.subjectKind,
    });
  }

  @Post("deletion-requests")
  @HttpCode(HttpStatus.ACCEPTED)
  @RateLimitGroupTag("public")
  @UseGuards(ApiKeyGuard)
  @ApiHeader({
    name: "Idempotency-Key",
    required: false,
    description: "Replay-safe key; the same key + payload returns the original request.",
  })
  @ApiOperation({
    summary: "Request deletion of your data (202 Accepted)",
    description:
      "Verifies the signed challenge, then schedules deletion per the published retention schedule. Financial " +
      "records are pseudonymized under hold; on-chain data cannot be deleted. Only a salted subject hash is stored.",
  })
  @ApiResponse({ status: 202, description: "Request accepted with SLA dates and per-category outcomes" })
  @ApiResponse({ status: 401, description: "DELETION_SIGNATURE_INVALID" })
  @ApiResponse({ status: 409, description: "DELETION_REQUEST_DUPLICATE or DELETION_IDEMPOTENCY_CONFLICT" })
  @ApiResponse({ status: 410, description: "DELETION_CHALLENGE_EXPIRED" })
  createDeletionRequest(
    @Body() body: DeletionRequestDto,
    @Req() request: ApiKeyRequest,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-correlation-id") correlationId?: string,
  ) {
    return this.deletionRequestService.createRequest({
      subject: body.subject,
      subjectKind: body.subjectKind,
      challengeId: body.challengeId,
      signature: body.signature,
      idempotencyKey: idempotencyKey ?? null,
      actor: actorOf(request),
      correlationId,
    });
  }

  @Post("deletion-requests/:id/cancel")
  @HttpCode(HttpStatus.OK)
  @RateLimitGroupTag("public")
  @UseGuards(ApiKeyGuard)
  @ApiParam({ name: "id", description: "Deletion request id" })
  @ApiOperation({
    summary: "Cancel a pending deletion request during its cooling-off window",
    description:
      "Requires a fresh signed challenge for the same subject. After the cooling-off window or once execution " +
      "begins the request cannot be cancelled (DELETION_NOT_CANCELLABLE / DELETION_ALREADY_EXECUTED).",
  })
  @ApiResponse({ status: 200, description: "Request cancelled (idempotent when already cancelled)" })
  cancelDeletionRequest(
    @Param("id") id: string,
    @Body() body: DeletionRequestDto,
    @Req() request: ApiKeyRequest,
    @Headers("x-correlation-id") correlationId?: string,
  ) {
    return this.deletionRequestService.cancelRequest({
      requestId: id,
      challengeId: body.challengeId,
      signature: body.signature,
      actor: actorOf(request),
      correlationId,
    });
  }

  @Get("deletion-requests/:id")
  @RequireScopes("admin")
  @RateLimitGroupTag("authenticated")
  @UseGuards(ApiKeyGuard)
  @ApiParam({ name: "id", description: "Deletion request id" })
  @ApiOperation({
    summary: "Read a deletion request (admin scoped)",
    description:
      "Returns status, SLA dates, per-category outcomes, any holds, and the salted subject hash (never the raw subject).",
  })
  @ApiResponse({ status: 200, description: "Deletion request record" })
  @ApiResponse({ status: 404, description: "Unknown request" })
  getDeletionRequest(@Param("id") id: string) {
    return this.deletionRequestService.getRequest(id);
  }
}

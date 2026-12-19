import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Account,
  FeeBumpTransaction,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

/**
 * Maximum accepted size (bytes) of a submitted base64 XDR envelope.
 * Prevents memory/CPU abuse from oversized payloads before decoding.
 */
const MAX_XDR_BYTES = 16 * 1024;

/**
 * Maximum fee (in stroops) the backend will relay for a single transaction.
 * Guards against fee-drain / griefing via absurd fee ceilings.
 */
const MAX_FEE_STROOPS = 10_000_000n; // 1 XLM

/**
 * Operations the backend is permitted to relay on behalf of QuickEx.
 * Anything else (accountMerge, setOptions, etc.) is rejected before Horizon.
 */
const ALLOWED_OPERATION_TYPES = new Set<string>([
  'payment',
  'pathPaymentStrictReceive',
  'pathPaymentStrictSend',
  'invokeHostFunction',
  'changeTrust',
]);

export interface SubmitTransactionResult {
  hash: string;
  status: string;
  [key: string]: unknown;
}

@Injectable()
export class TransactionsService {
  private readonly logger = new Logger(TransactionsService.name);

  constructor(private readonly configService: ConfigService) {}

  /**
   * Resolve the active Stellar network passphrase from configuration.
   * Defaults to testnet when unset to avoid accidentally relaying mainnet XDR.
   */
  private getNetworkPassphrase(): string {
    const configured = this.configService.get<string>('STELLAR_NETWORK_PASSPHRASE');
    if (configured && configured.trim().length > 0) {
      return configured.trim();
    }
    const network = (this.configService.get<string>('STELLAR_NETWORK') ?? 'testnet').toLowerCase();
    return network === 'mainnet' || network === 'public' ? Networks.PUBLIC : Networks.TESTNET;
  }

  private getQuickExContractId(): string | undefined {
    const contractId = this.configService.get<string>('QUICKEX_CONTRACT_ID');
    return contractId && contractId.trim().length > 0 ? contractId.trim() : undefined;
  }

  /**
   * Decode and validate a submitted XDR envelope against the active network
   * passphrase, envelope version, size, fee ceiling, timebounds and operation
   * allowlist. Throws before any Horizon call is made.
   */
  private validateEnvelope(xdrBase64: string): Transaction | FeeBumpTransaction {
    if (typeof xdrBase64 !== 'string' || xdrBase64.trim().length === 0) {
      throw new BadRequestException('MALFORMED_XDR');
    }

    const trimmed = xdrBase64.trim();
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_XDR_BYTES) {
      throw new BadRequestException('MALFORMED_XDR');
    }

    const passphrase = this.getNetworkPassphrase();

    let parsed: Transaction | FeeBumpTransaction;
    try {
      parsed = TransactionBuilder.fromXDR(trimmed, passphrase);
    } catch {
      // Wrong network passphrase or corrupt XDR both surface here.
      throw new BadRequestException('MALFORMED_XDR');
    }

    // Enforce envelope version: only v1 transactions and fee-bump envelopes.
    if (parsed instanceof FeeBumpTransaction) {
      const inner = parsed.innerTransaction;
      if (!(inner instanceof Transaction)) {
        throw new BadRequestException('MALFORMED_XDR');
      }
      this.validateFeeCeiling(parsed.fee);
      this.validateTimeBounds(inner);
      this.validateOperations(inner.operations);
      return parsed;
    }

    if (!(parsed instanceof Transaction)) {
      throw new BadRequestException('MALFORMED_XDR');
    }

    this.validateFeeCeiling(parsed.fee);
    this.validateTimeBounds(parsed);
    this.validateOperations(parsed.operations);
    return parsed;
  }

  private validateFeeCeiling(fee: string): void {
    let feeValue: bigint;
    try {
      feeValue = BigInt(fee);
    } catch {
      throw new BadRequestException('MALFORMED_XDR');
    }
    if (feeValue < 0n || feeValue > MAX_FEE_STROOPS) {
      throw new BadRequestException('MALFORMED_XDR');
    }
  }

  private validateTimeBounds(tx: Transaction): void {
    const timeBounds = tx.timeBounds;
    if (!timeBounds || !timeBounds.maxTime) {
      throw new BadRequestException('MALFORMED_XDR');
    }
    const maxTime = Number(timeBounds.maxTime);
    if (!Number.isFinite(maxTime) || maxTime <= 0) {
      throw new BadRequestException('MALFORMED_XDR');
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (maxTime <= nowSeconds) {
      throw new GoneException('TRANSACTION_EXPIRED');
    }
  }

  private validateOperations(operations: Operation[]): void {
    if (!operations || operations.length === 0) {
      throw new BadRequestException('MALFORMED_XDR');
    }

    const quickExContractId = this.getQuickExContractId();

    for (const op of operations) {
      if (!ALLOWED_OPERATION_TYPES.has(op.type)) {
        throw new ForbiddenException('UNAUTHORIZED');
      }

      if (op.type === 'invokeHostFunction') {
        const contractId = this.extractInvokeContractId(op);
        if (!contractId || !quickExContractId || contractId !== quickExContractId) {
          throw new ForbiddenException('UNAUTHORIZED');
        }
      }
    }
  }

  /**
   * Extract the target contract id from an invokeHostFunction operation.
   * Returns undefined when the invocation does not target a single contract.
   */
  private extractInvokeContractId(op: Operation): string | undefined {
    const hostFunction = (op as unknown as { func?: xdr.HostFunction }).func;
    if (!hostFunction) {
      return undefined;
    }
    try {
      const invokeContract = hostFunction.invokeContract();
      const contractAddress = invokeContract.contractAddress();
      const contractId = contractAddress.contractId();
      return StrKey.encodeContract(contractId);
    } catch {
      return undefined;
    }
  }

  /**
   * Submit a signed transaction envelope to Horizon after strict policy
   * validation. Non-allowlisted operations, wrong-network XDR, expired
   * timebounds and excessive fees are rejected before touching Horizon.
   */
  async submitTransaction(xdrBase64: string): Promise<SubmitTransactionResult> {
    const envelope = this.validateEnvelope(xdrBase64);

    const horizonUrl = this.configService.get<string>('HORIZON_URL');
    if (!horizonUrl) {
      throw new BadRequestException('HORIZON_NOT_CONFIGURED');
    }

    const response = await fetch(`${horizonUrl.replace(/\/$/, '')}/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: envelope.toXDR() }).toString(),
    });

    const payload = (await response.json()) as SubmitTransactionResult & {
      extras?: { result_codes?: unknown };
    };

    if (!response.ok) {
      this.logger.warn(`Horizon rejected transaction: ${JSON.stringify(payload)}`);
      throw new BadRequestException(payload?.extras?.result_codes ?? 'TRANSACTION_REJECTED');
    }

    return payload;
  }
}

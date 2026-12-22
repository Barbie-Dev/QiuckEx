import { Injectable, Logger, NotFoundException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Horizon } from '@stellar/stellar-sdk';

export interface ReceiptRecord {
  receipt_id: string;
  tx_hash: string;
  public_key: string;
  asset_issuer: string | null;
  asset_code: string | null;
  amount: string | null;
  fee_breakdown: Record<string, unknown> | null;
  ledger_timestamp: string | null;
  status: 'pending' | 'confirmed' | 'failed';
  is_public: boolean;
  created_at: string;
}

export interface ReceiptView {
  receiptId: string;
  txHash: string;
  publicKey: string;
  assetIssuer: string | null;
  assetCode: string | null;
  amount: string | null;
  feeBreakdown: Record<string, unknown> | null;
  ledgerTimestamp: string | null;
  status: 'pending' | 'confirmed' | 'failed';
  createdAt: string;
}
/**
 * ReceiptsService
 *
 * Orchestrates calls to Horizon, Soroban RPC, and the indexer/database,
 * then hands raw data to ReceiptNormalizer to produce a stable receipt.
 *
 * Location: app/backend/src/receipts/receipts.service.ts
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Inject,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ReceiptNormalizer,
  HorizonOperation,
  HorizonTransaction,
  SorobanRpcResult,
} from './normalizers/receipt.normalizer';
import { NormalizedReceipt } from './schemas/receipt.schema';
import { GetReceiptByTxDto, GetReceiptsByAddressDto } from './dto/receipt.dto';
import {
  RECEIPT_METADATA_REPOSITORY,
  type IndexerMetadata,
  type ReceiptMetadataRepository,
} from './receipt-metadata.repository';

@Injectable()
export class ReceiptsService {
  private readonly logger = new Logger(ReceiptsService.name);
  private readonly supabase: SupabaseClient;
  private readonly horizon: Horizon.Server;

  constructor(private readonly config: ConfigService) {
    this.supabase = createClient(
      this.config.get<string>('SUPABASE_URL') ?? '',
      this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { persistSession: false } },
    );
    this.horizon = new Horizon.Server(
      this.config.get<string>('HORIZON_URL') ?? 'https://horizon.stellar.org',
    );
  private readonly horizonUrl: string;
  private readonly sorobanRpcUrl: string;
  private readonly network: 'testnet' | 'mainnet';

  constructor(
    private readonly normalizer: ReceiptNormalizer,
    private readonly config: ConfigService,
    @Inject(RECEIPT_METADATA_REPOSITORY)
    private readonly receiptMetadataRepository: ReceiptMetadataRepository,
  ) {
    const network = this.config.get<'testnet' | 'mainnet'>(
      'STELLAR_NETWORK',
      'testnet',
    );
    this.network = network;
    this.horizonUrl =
      network === 'mainnet'
        ? 'https://horizon.stellar.org'
        : 'https://horizon-testnet.stellar.org';
    this.sorobanRpcUrl =
      network === 'mainnet'
        ? 'https://mainnet.stellar.validationcloud.io/v1/soroban/rpc'
        : 'https://soroban-testnet.stellar.org';
  }

  /**
   * Read-through: return a durable receipt from Supabase when present,
   * otherwise hydrate from Horizon/Soroban, verify finality, and persist.
   */
  async getReceipt(
    receiptId: string,
    requesterPublicKey?: string,
  ): Promise<ReceiptView> {
    const existing = await this.findByReceiptId(receiptId);
    if (existing) {
      this.assertAuthorized(existing, requesterPublicKey);
      return this.toView(existing);
    }

    const hydrated = await this.hydrateFromHorizon(receiptId);
    if (!hydrated) {
      throw new NotFoundException(`Receipt ${receiptId} not found`);
    }

    const persisted = await this.persistReceipt(hydrated);
    this.assertAuthorized(persisted, requesterPublicKey);
    return this.toView(persisted);
  }

  async getReceiptByTxHash(
    txHash: string,
    requesterPublicKey?: string,
  ): Promise<ReceiptView> {
    const existing = await this.findByTxHash(txHash);
    if (existing) {
      this.assertAuthorized(existing, requesterPublicKey);
      return this.toView(existing);
    }

    const hydrated = await this.hydrateFromHorizon(txHash);
    if (!hydrated) {
      throw new NotFoundException(`Receipt for tx ${txHash} not found`);
    }

    const persisted = await this.persistReceipt(hydrated);
    this.assertAuthorized(persisted, requesterPublicKey);
    return this.toView(persisted);
  }

  private async findByReceiptId(receiptId: string): Promise<ReceiptRecord | null> {
    const { data, error } = await this.supabase
      .from('payment_receipts')
      .select('*')
      .eq('receipt_id', receiptId)
      .maybeSingle();
    if (error) {
      this.logger.error(`Supabase lookup failed: ${error.message}`);
      throw error;
    }
    return (data as ReceiptRecord) ?? null;
  }

  private async findByTxHash(txHash: string): Promise<ReceiptRecord | null> {
    const { data, error } = await this.supabase
      .from('payment_receipts')
      .select('*')
      .eq('tx_hash', txHash)
      .maybeSingle();
    if (error) {
      this.logger.error(`Supabase lookup failed: ${error.message}`);
      throw error;
    }
    return (data as ReceiptRecord) ?? null;
  }

  /**
   * Hydrate a receipt from Horizon and verify on-chain finality before
   * marking it confirmed. Returns null when the transaction is unknown.
   */
  private async hydrateFromHorizon(
    identifier: string,
  ): Promise<Omit<ReceiptRecord, 'created_at'> | null> {
    try {
      const tx = await this.horizon.transactions().transaction(identifier).call();
      const confirmed = tx.successful === true;
      const ledgerTimestamp = tx.created_at ?? null;
      const feeBreakdown = {
        fee_charged: tx.fee_charged ?? null,
        max_fee: tx.max_fee ?? null,
      };
      return {
        receipt_id: identifier,
        tx_hash: tx.hash,
        public_key: tx.source_account,
        asset_issuer: null,
        asset_code: null,
        amount: null,
        fee_breakdown: feeBreakdown,
        ledger_timestamp: ledgerTimestamp,
        status: confirmed ? 'confirmed' : 'failed',
        is_public: false,
      const res = await fetch(this.sorobanRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTransaction',
          params: { hash: txHash },
        }),
      });

      if (!res.ok) return null;
      const json = await res.json();
      const rpcResult = json.result;

      if (!rpcResult || rpcResult.status === 'NOT_FOUND') {
        return { status: 'NOT_FOUND', txHash };
      }

      // Extract receipt reference from contract events (SC-W7-07)
      let receiptReference: string | undefined;
      if (rpcResult.events && Array.isArray(rpcResult.events)) {
        // Look for receipt reference in escrow-related events
        const receiptRefEvent = rpcResult.events.find((event: { topics?: string[]; value?: { receipt_reference?: string } }) => {
          const topics = event.topics || [];
          const topicStr = topics[0];
          // Check for escrow events that contain receipt_reference
          return (
            topicStr === 'TOPIC_ESCROW' &&
            (topics[1] === 'EscrowDeposited' ||
             topics[1] === 'EscrowWithdrawn' ||
             topics[1] === 'EscrowRefunded' ||
             topics[1] === 'RefundFinalized' ||
             topics[1] === 'EscrowFinalized')
          );
        });

        if (receiptRefEvent && receiptRefEvent.value) {
          // Extract receipt_reference from event payload
          // The payload structure depends on Soroban event encoding
          try {
            const eventData = receiptRefEvent.value;
            if (eventData.receipt_reference) {
              receiptReference = eventData.receipt_reference;
            }
          } catch (decodeErr) {
            this.logger.debug(`Failed to decode receipt reference from event: ${decodeErr}`);
          }
        }
      }

      return {
        status: rpcResult.status,
        txHash,
        contractId: rpcResult.contractId,
        functionName: rpcResult.functionName,
        args: rpcResult.args,
        returnValue: rpcResult.returnValue,
        cpuInstructions: rpcResult.resultMetaXdr
          ? undefined  // Would decode XDR here in production
          : undefined,
        errorCode: rpcResult.errorCode,
        errorMessage: rpcResult.errorMessage,
        resourceFee: rpcResult.feeCharged,
        receiptReference,
      };
    } catch (err) {
      this.logger.warn(`Horizon hydration failed for ${identifier}: ${(err as Error).message}`);
      return null;
    }
  }

  private async persistReceipt(
    record: Omit<ReceiptRecord, 'created_at'>,
  ): Promise<ReceiptRecord> {
    const { data, error } = await this.supabase
      .from('payment_receipts')
      .upsert(record, { onConflict: 'tx_hash' })
      .select('*')
      .single();
    if (error) {
      this.logger.error(`Supabase persist failed: ${error.message}`);
      throw error;
    }
    return data as ReceiptRecord;
  }

  /**
   * INV-19: private receipts are only visible to their owner. Public receipts
   * are readable via public link. Guessing IDs cannot enumerate private data.
   */
  private assertAuthorized(
    record: ReceiptRecord,
    requesterPublicKey?: string,
  ): void {
    if (record.is_public) {
      return;
    }
    if (!requesterPublicKey || requesterPublicKey !== record.public_key) {
      throw new ForbiddenException('Receipt is private');
    }
  }

  private toView(record: ReceiptRecord): ReceiptView {
    return {
      receiptId: record.receipt_id,
      txHash: record.tx_hash,
      publicKey: record.public_key,
      assetIssuer: record.asset_issuer,
      assetCode: record.asset_code,
      amount: record.amount,
      feeBreakdown: record.fee_breakdown,
      ledgerTimestamp: record.ledger_timestamp,
      status: record.status,
      createdAt: record.created_at,
    };
   * Fetches from the QuickEx indexer/database via the receipt metadata
   * repository. Falls back to defaults if the tx isn't yet indexed (e.g. new
   * submission).
   */
  private async fetchIndexerMetadata(
    txHash: string,
  ): Promise<IndexerMetadata> {
    return this.receiptMetadataRepository.getIndexerMetadata(txHash, this.network);
  }
}

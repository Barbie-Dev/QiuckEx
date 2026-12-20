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
  }
}

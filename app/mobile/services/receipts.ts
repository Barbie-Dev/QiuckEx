import { createQuickexClient } from '@quickex/api-client';
import type { paths } from '@quickex/api-client/schemas';
import { API_URL } from '../src/config/build';
import type { TransactionItem } from '../types/transaction';

const API_BASE_URL = API_URL;

type ReceiptResponse =
  paths['/v1/receipts/tx/{txHash}']['get']['responses']['200']['content']['application/json'];
export type NormalizedReceipt = ReceiptResponse['receipt'];
export type { ReceiptResponse };

function getClient() {
  return createQuickexClient({ baseUrl: API_BASE_URL.replace(/\/$/, '') });
}

function mapReceiptToTransactionItem(receipt: NormalizedReceipt): TransactionItem {
  const assetCode = receipt.asset.code || 'XLM';
  const assetIssuer = receipt.asset.issuer;
  const asset = assetIssuer ? `${assetCode}:${assetIssuer}` : assetCode;

  return {
    amount: receipt.amount,
    asset,
    memo: receipt.memo || undefined,
    timestamp: receipt.createdAt,
    txHash: receipt.txHash,
    pagingToken: receipt.receiptId,
    source: receipt.sender.address ?? '',
    destination: receipt.receiver?.address || '',
    status: receipt.status === 'success' ? 'Success' : receipt.status === 'pending' ? 'Pending' : 'Success',
  };
}

export async function fetchReceiptByTxHash(
  txHash: string,
  operationIndex = 0,
): Promise<TransactionItem> {
  const client = getClient();
  const { data, error, response } = await client.GET('/v1/receipts/tx/{txHash}', {
    params: { path: { txHash }, query: { operationIndex } },
  });

  if (!response.ok || error || !data) {
    if (response.status === 404) {
      throw new Error('Receipt not found. The transaction may not exist or has not been indexed yet.');
    }
    const message = (error as { message?: string } | undefined)?.message;
    throw new Error(message || `Server error (${response.status})`);
  }

  return mapReceiptToTransactionItem(data.receipt);
}

export async function fetchReceiptsByAddress(
  address: string,
  options: {
    type?: 'payment' | 'refund' | 'contract_action';
    status?: 'success' | 'pending' | 'failed';
    limit?: number;
    cursor?: string;
  } = {},
): Promise<{ receipts: TransactionItem[]; nextCursor: string | null; total: number }> {
  const { type, status, limit = 20, cursor } = options;
  const client = getClient();
  const { data, error, response } = await client.GET('/v1/receipts/address/{address}', {
    params: {
      path: { address },
      query: { type, status, limit, cursor },
    },
  });

  if (!response.ok || error || !data) {
    const message = (error as { message?: string } | undefined)?.message;
    throw new Error(message || `Server error (${response.status})`);
  }

  return {
    receipts: data.receipts.map(mapReceiptToTransactionItem),
    nextCursor: data.nextCursor,
    total: data.total,
  };
}

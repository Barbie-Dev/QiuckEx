import { getQuickexApiBase } from "@/lib/api";
import { createQuickexClient } from "@quickex/api-client";
import type { paths } from "@quickex/api-client/schemas";

export type NormalizedReceipt =
  paths["/v1/receipts/tx/{txHash}"]["get"]["responses"]["200"]["content"]["application/json"]["receipt"];
export type ReceiptListResponse =
  paths["/v1/receipts/address/{address}"]["get"]["responses"]["200"]["content"]["application/json"];

export async function fetchReceiptByTxHash(txHash: string, operationIndex = 0) {
  const client = createQuickexClient({ baseUrl: getQuickexApiBase() });
  return client.GET("/v1/receipts/tx/{txHash}", {
    params: { path: { txHash }, query: { operationIndex } },
  });
}

export async function fetchReceiptsByAddress(
  address: string,
  options: { type?: "payment" | "refund" | "contract_action"; status?: "success" | "pending" | "failed"; limit?: number; cursor?: string } = {},
) {
  const client = createQuickexClient({ baseUrl: getQuickexApiBase() });
  return client.GET("/v1/receipts/address/{address}", {
    params: { path: { address }, query: options },
  });
}

import { getQuickexApiBase } from "@/lib/api";
import { createQuickexClient } from "@quickex/api-client";
import type { paths } from "@quickex/api-client/schemas";

export type ContractRegistryResponse =
  paths["/contracts/registry"]["get"]["responses"]["200"]["content"]["application/json"];

export async function fetchContractRegistry(options?: { baseUrl?: string }) {
  const client = createQuickexClient({ baseUrl: options?.baseUrl ?? getQuickexApiBase() });
  return client.GET("/contracts/registry");
}

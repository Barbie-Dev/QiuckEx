import AsyncStorage from '@react-native-async-storage/async-storage';
import { createQuickexClient } from '@quickex/api-client';
import type { paths } from '@quickex/api-client/schemas';
import type { ContractEntry } from '../types/runtime-config';

const CACHE_KEY = '@contract_registry';
export const REGISTRY_CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours

type RegistryResponse =
  paths['/contracts/registry']['get']['responses']['200']['content']['application/json'];

export type ContractRegistryEntry = NonNullable<
  RegistryResponse['data'][string]
>;

export interface ContractRegistry {
  [key: string]: ContractRegistryEntry;
}

export interface ContractRegistrySyncResult {
  registry: ContractRegistry;
  fetchedAt: number;
  isStale: boolean;
  source: 'network' | 'cache';
}

interface ContractRegistryCache {
  timestamp: number;
  data: ContractRegistry;
  etag?: string;
}

let memoryRegistry: ContractRegistry | null = null;

function isContractRegistry(data: unknown): data is RegistryResponse {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as RegistryResponse).data === 'object' &&
    (data as RegistryResponse).data !== null
  );
}

async function getCachedRegistry(): Promise<ContractRegistryCache | null> {
  try {
    const cached = await AsyncStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    return JSON.parse(cached) as ContractRegistryCache;
  } catch {
    return null;
  }
}


function contractAddress(entry: ContractRegistryEntry): string {
  const address = entry.id ?? entry.contractId;
  if (!address) throw new Error('Registry entry has no contract address');
  return address;
}

export const ContractRegistryService = {
  async sync(backendUrl: string): Promise<ContractRegistrySyncResult> {
    const cachedEnvelope = await getCachedRegistry();
    const client = createQuickexClient({ baseUrl: backendUrl });

    try {
      const { data, error, response } = await client.GET('/contracts/registry', {
        params: { header: cachedEnvelope?.etag ? { 'If-None-Match': cachedEnvelope.etag } : undefined },
      });

      // 304 Not Modified — the cached registry is still authoritative.
      if (response.status === 304 && cachedEnvelope) {
        memoryRegistry = cachedEnvelope.data;
        return {
          registry: cachedEnvelope.data,
          fetchedAt: cachedEnvelope.timestamp,
          isStale: false,
          source: 'cache',
        };
      }

      if (response.status === 404) {
        throw new Error('Contract registry route not found on backend');
      }
      if (error || !isContractRegistry(data)) {
        throw new Error(`Failed to fetch registry (status ${response.status})`);
      }

      const registry = data.data as ContractRegistry;
      const etag = response.headers?.get?.('ETag') || data.etag;
      const timestamp = Date.now();
      memoryRegistry = registry;
      await AsyncStorage.setItem(CACHE_KEY, JSON.stringify({ timestamp, data: registry, etag }));
      return { registry, fetchedAt: timestamp, isStale: false, source: 'network' };
    } catch (error) {
      if (cachedEnvelope) {
        memoryRegistry = cachedEnvelope.data;
        return {
          registry: cachedEnvelope.data,
          fetchedAt: cachedEnvelope.timestamp,
          isStale: Date.now() - cachedEnvelope.timestamp > REGISTRY_CACHE_TTL_MS,
          source: 'cache',
        };
      }
      const reason = error instanceof Error ? error.message : 'unknown error';
      throw new Error(`Registry unavailable and no cache found: ${reason}`);
    }
  },

  async populateFromBootstrap(
    contracts: ContractEntry[],
    networkPassphrase?: string,
  ): Promise<ContractRegistry> {
    const registry: ContractRegistry = {};
    for (const c of contracts) {
      registry[c.contractId] = {
        id: c.address,
        contractId: c.address,
        wasmHash: '',
        version: c.version ? parseInt(c.version, 10) || 1 : 1,
        schemaVersion: c.version ?? '1.0.0',
        schemaCompatibility: { min: '1.0.0', max: '2.0.0' },
        networkPassphrase: networkPassphrase ?? '',
        updatedAt: c.deployedAt ?? new Date().toISOString(),
        metadata: { address: c.address, version: c.version },
      } as ContractRegistryEntry;
    }
    memoryRegistry = registry;
    await AsyncStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        timestamp: Date.now(),
        data: registry,
      }),
    );
    return registry;
  },

  async getContract(name: string): Promise<string> {
    if (memoryRegistry && memoryRegistry[name]) {
      return contractAddress(memoryRegistry[name]);
    }
    const cached = await AsyncStorage.getItem(CACHE_KEY);
    if (!cached) throw new Error('Registry missing');
    const registry = JSON.parse(cached).data as ContractRegistry;
    if (!registry[name]) throw new Error(`Contract ${name} missing from registry`);
    return contractAddress(registry[name]);
  },

  async getContractEntry(name: string): Promise<ContractRegistryEntry | null> {
    if (memoryRegistry && memoryRegistry[name]) {
      return memoryRegistry[name];
    }
    const cached = await AsyncStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    try {
      const registry = JSON.parse(cached).data as ContractRegistry;
      return registry[name] ?? null;
    } catch {
      return null;
    }
  },

  async getAllContracts(): Promise<ContractRegistry> {
    if (memoryRegistry) {
      return memoryRegistry;
    }
    const cached = await AsyncStorage.getItem(CACHE_KEY);
    if (!cached) return {};
    try {
      const registry = JSON.parse(cached).data as ContractRegistry;
      return registry ?? {};
    } catch {
      return {};
    }
  },

  clearMemoryCache(): void {
    memoryRegistry = null;
  },
};

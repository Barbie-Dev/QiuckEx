import AsyncStorage from '@react-native-async-storage/async-storage';
import React from 'react';
import { APP_ENVIRONMENT, STELLAR_NETWORK } from '../src/config/build';
import { ENVIRONMENTS, type EnvironmentId } from '../src/config/environment';
import { getOfflineQueue, clearOfflineQueue } from './offline-queue';

const NETWORK_SCOPED_PREFIXES = ['@contract_registry', '@qex_tx_cache_', '@qex_profile_cache_'];

/** Debug surfaces and the environment switcher are blocked in production+mainnet builds. */
export function isDebugSurfaceAllowed(
  env: string = APP_ENVIRONMENT,
  network: string = STELLAR_NETWORK,
  dev: boolean = typeof __DEV__ !== 'undefined' && __DEV__,
): boolean {
  if (dev) return true;
  return !(env === 'production' && network === 'mainnet');
}

/** Wrap a debug screen so it renders nothing in production+mainnet builds. */
export function guardDebugScreen<P extends object>(Screen: React.ComponentType<P>): React.ComponentType<P> {
  const Guarded = (props: P) => (isDebugSurfaceAllowed() ? React.createElement(Screen, props) : null);
  Guarded.displayName = `Guarded(${Screen.displayName ?? Screen.name ?? 'Screen'})`;
  return Guarded;
}

export function crossesNetwork(from: EnvironmentId, to: EnvironmentId): boolean {
  return ENVIRONMENTS[from]?.stellarNetwork !== ENVIRONMENTS[to]?.stellarNetwork;
}

export async function pendingQueueCount(): Promise<number> {
  try {
    return (await getOfflineQueue()).length;
  } catch {
    return 0;
  }
}

/**
 * Purge every network-scoped cache and the offline queue so payloads queued
 * on one network are never replayed against another.
 */
export async function resetNetworkScopedState(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const doomed = keys.filter(k => NETWORK_SCOPED_PREFIXES.some(p => k.startsWith(p)));
  if (doomed.length) await AsyncStorage.multiRemove(doomed);
  await clearOfflineQueue();
}

/** Label for the persistent top pill, or null on mainnet. */
export function networkPillLabel(id: EnvironmentId): string | null {
  const env = ENVIRONMENTS[id];
  if (!env || env.stellarNetwork === 'mainnet') return null;
  return id === 'staging' ? 'STAGING' : 'TESTNET';
}

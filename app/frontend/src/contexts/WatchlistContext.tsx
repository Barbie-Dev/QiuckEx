"use client";

import { createContext, useContext, useState, useEffect, useMemo, useSyncExternalStore, ReactNode } from 'react';
import {
  accountNamespace,
  accountScopedStorageKey,
  getAccountState,
  subscribeAccountEpoch,
} from '@/lib/accountEpoch';
import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { logError } from "@/lib/logger";

export type WatchlistItem = {
  id: string;
  username: string;
  addedAt: Date;
};

type WatchlistContextType = {
  watchlist: WatchlistItem[];
  addToWatchlist: (id: string, username: string) => void;
  removeFromWatchlist: (id: string) => void;
  isInWatchlist: (id: string) => boolean;
  toggleWatchlist: (id: string, username: string) => void;
};

const WatchlistContext = createContext<WatchlistContextType | undefined>(undefined);

const WATCHLIST_STORAGE_KEY = 'quickex-marketplace-watchlist';

/**
 * Watchlist items tagged with the account namespace they belong to. Items are
 * only exposed when the namespace matches the active account, so a switch never
 * shows the previous account's watchlist, even for one render.
 */
type WatchlistState = { namespace: string; items: WatchlistItem[] };

const subscribeAccount = subscribeAccountEpoch;
const getAccountSnapshot = () => getAccountState().epoch;

export function WatchlistProvider({ children }: { children: ReactNode }) {
  // Re-render whenever the active account changes.
  useSyncExternalStore(subscribeAccount, getAccountSnapshot, getAccountSnapshot);
  const namespace = accountNamespace(getAccountState().publicKey);
  const storageKey = accountScopedStorageKey(WATCHLIST_STORAGE_KEY, getAccountState().publicKey);

  // An empty namespace marks "not loaded yet": nothing is shown or saved until the load effect runs.
  const [state, setState] = useState<WatchlistState>({ namespace: '', items: [] });

  // Load the watchlist for the active account. Runs again on every switch.
  useEffect(() => {
    let items: WatchlistItem[] = [];
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) {
        const parsed: { id: string; username: string; addedAt: string }[] = JSON.parse(stored);
        // Convert date strings back to Date objects
        items = parsed.map((item) => ({
          ...item,
          addedAt: new Date(item.addedAt)
        }));
      }
    } catch (error) {
      logError('Failed to load watchlist from localStorage:', error);
    }
    setState({ namespace, items });
  }, [namespace, storageKey]);

  const watchlist = useMemo(
    () => (state.namespace === namespace ? state.items : []),
    [state, namespace],
  );

  // Save only items that belong to the namespace they were loaded for.
  useEffect(() => {
    if (state.namespace !== namespace) {
      return;
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(state.items));
    } catch (error) {
      logError('Failed to save watchlist to localStorage:', error);
    }
  }, [state, namespace, storageKey]);

  const addToWatchlist = (id: string, username: string) => {
    setState(prev => {
      const current = prev.namespace === namespace ? prev.items : [];
      // Don't add if already exists
      if (current.some(item => item.id === id)) return { namespace, items: current };

      return { namespace, items: [...current, {
        id,
        username,
        addedAt: new Date()
      }] };
    });
  };

  const removeFromWatchlist = (id: string) => {
    setState(prev => {
      const current = prev.namespace === namespace ? prev.items : [];
      return { namespace, items: current.filter(item => item.id !== id) };
    });
  };

  const isInWatchlist = (id: string) => {
    return watchlist.some(item => item.id === id);
  };

  const toggleWatchlist = (id: string, username: string) => {
    if (isInWatchlist(id)) {
      removeFromWatchlist(id);
    } else {
      addToWatchlist(id, username);
    }
  };

  return (
    <WatchlistContext.Provider value={{
      watchlist,
      addToWatchlist,
      removeFromWatchlist,
      isInWatchlist,
      toggleWatchlist
    }}>
      {children}
    </WatchlistContext.Provider>
  );
}

export function useWatchlist() {
  const context = useContext(WatchlistContext);
  if (context === undefined) {
    throw new Error('useWatchlist must be used within a WatchlistProvider');
  }
  return context;
}

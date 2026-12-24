"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { getQuickexApiBase } from "@/lib/api";

type BidUpdate = {
  listingId: string;
  username: string;
  newBid: number;
  bidderAddress: string;
  timestamp: Date;
};

/**
 * - idle:         no listings subscribed, no stream open
 * - connecting:   first connection attempt in progress
 * - live:         stream open and delivering events
 * - reconnecting: stream dropped; retrying with exponential backoff
 * - paused:       tab hidden; stream closed until the tab is visible again
 * - unavailable:  EventSource is not supported in this browser
 */
export type RealtimeConnectionState =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "paused"
  | "unavailable";

type RealtimeUpdatesHook = {
  isConnected: boolean;
  connectionState: RealtimeConnectionState;
  lastUpdate: Date | null;
  subscribeToListing: (listingId: string) => void;
  unsubscribeFromListing: (listingId: string) => void;
  onBidUpdate: (callback: (update: BidUpdate) => void) => () => void;
};

/** Server-sent events endpoint for marketplace bid updates. */
const STREAM_PATH =
  process.env.NEXT_PUBLIC_MARKETPLACE_STREAM_PATH?.trim() || "/marketplace/events";
const BACKOFF_INITIAL_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const BID_EVENT = "bid";

function parseBidUpdate(raw: string): BidUpdate | null {
  try {
    const data = JSON.parse(raw) as {
      listingId?: unknown;
      username?: unknown;
      newBid?: unknown;
      bidderAddress?: unknown;
      timestamp?: unknown;
    };
    if (typeof data.listingId !== "string" || typeof data.newBid !== "number") {
      return null;
class MockWebSocket {
  private listeners: ((update: BidUpdate) => void)[] = [];
  private subscribedListings: Set<string> = new Set();
  private intervalId: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private isConnected = false;
  private reconnectBackoffMs = 1000;
  private maxReconnectBackoffMs = 15000;
  private lastEventAt = 0;

  connect() {
    this.isConnected = true;
    this.reconnectBackoffMs = 1000;

    if (this.intervalId) {
      clearInterval(this.intervalId);
    }
    const timestamp = new Date(typeof data.timestamp === "string" ? data.timestamp : Date.now());
    if (Number.isNaN(timestamp.getTime())) return null;
    return {
      listingId: data.listingId,
      username: typeof data.username === "string" ? data.username : "",
      newBid: data.newBid,
      bidderAddress: typeof data.bidderAddress === "string" ? data.bidderAddress : "",
      timestamp,
    };
  } catch {
    return null;
  }
}

/**
 * Live bid updates over Server-Sent Events. Reconnects with exponential backoff,
 * closes the stream while the tab is hidden, and closes/reopens it when the
 * subscribed listings or the viewing account change.
 */
export function useRealtimeUpdates(accountKey?: string | null): RealtimeUpdatesHook {
  const [connectionState, setConnectionState] = useState<RealtimeConnectionState>("idle");
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null);
  const [subscriptions, setSubscriptions] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const listenersRef = useRef(new Set<(update: BidUpdate) => void>());
  disconnect() {
    this.isConnected = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.scheduleReconnect();
  }

  const subscriptionKey = subscriptions.join(",");

  // Pause the stream while the tab is hidden.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setPaused(document.visibilityState === "hidden");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);

  // A different account must not show the previous account's update times.
  useEffect(() => {
    setLastUpdate(null);
  }, [accountKey]);

  useEffect(() => {
    const listingIds = subscriptionKey ? subscriptionKey.split(",") : [];

    if (listingIds.length === 0) {
      setConnectionState("idle");
      return;
    }
    if (paused) {
      setConnectionState("paused");
      return;
    }
    if (typeof EventSource === "undefined") {
      setConnectionState("unavailable");
      return;
    }

    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = BACKOFF_INITIAL_MS;
    let everLive = false;
    let cancelled = false;

    const buildUrl = () => {
      const url = new URL(`${getQuickexApiBase()}${STREAM_PATH}`);
      url.searchParams.set("listingIds", listingIds.join(","));
      if (accountKey) url.searchParams.set("viewerPublicKey", accountKey);
      return url.toString();
    };

    const connect = () => {
      if (cancelled) return;
      setConnectionState(everLive ? "reconnecting" : "connecting");

      const current = new EventSource(buildUrl());
      source = current;

      current.onopen = () => {
        everLive = true;
        backoffMs = BACKOFF_INITIAL_MS;
        setConnectionState("live");
      };

      current.addEventListener(BID_EVENT, (event) => {
        const update = parseBidUpdate((event as MessageEvent<string>).data);
        if (!update) return;
        setLastUpdate((previous) =>
          !previous || update.timestamp.getTime() >= previous.getTime()
            ? update.timestamp
            : previous,
        );
        listenersRef.current.forEach((listener) => listener(update));
      });

      // EventSource would retry on its own; we close it and use our backoff instead.
      current.onerror = () => {
        current.close();
        if (source === current) source = null;
        if (cancelled) return;
        setConnectionState("reconnecting");
        retryTimer = setTimeout(connect, backoffMs);
        backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      source?.close();
      source = null;
    };
  }, [subscriptionKey, accountKey, paused]);

  const subscribeToListing = useCallback((listingId: string) => {
    setSubscriptions((current) =>
      current.includes(listingId) ? current : [...current, listingId].sort(),
    );
  }, []);

  const unsubscribeFromListing = useCallback((listingId: string) => {
    setSubscriptions((current) =>
      current.includes(listingId) ? current.filter((id) => id !== listingId) : current,
    );
  }, []);

  const onBidUpdate = useCallback((callback: (update: BidUpdate) => void) => {
    listenersRef.current.add(callback);
    return () => {
      listenersRef.current.delete(callback);
    };
  }, []);

  return {
    isConnected: connectionState === "live",
    connectionState,
    lastUpdate,
    subscribeToListing,
    unsubscribeFromListing,
    onBidUpdate,
  };
}

export type { BidUpdate };

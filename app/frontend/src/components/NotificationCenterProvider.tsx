"use client";

import {
  createContext,
  useCallback,
  useContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  fetchInAppNotificationPage,
  fetchUnreadCount,
  markAllInAppNotificationsAsRead,
  markInAppNotificationAsRead,
  NOTIFICATION_STORAGE_KEY,
  sortNotifications,
  type StoredNotification,
} from "@/lib/notifications";
import { resolveAuthenticatedPublicKey } from "@/lib/publicKey";
import {
  accountScopedStorageKey,
  beginAccountRequest,
  getAccountEpoch,
  subscribeAccountEpoch,
} from "@/lib/accountEpoch";
import {
  fetchNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/lib/notificationsApi";
import { logWarning, logError } from "@/lib/logger";

export type NotificationSyncStatus = "idle" | "loading" | "ready" | "degraded";

type NotificationCenterContextValue = {
  notifications: StoredNotification[];
  unreadCount: number;
  status: NotificationSyncStatus;
  /** True when the backend could not be reached; the banner should show a retry. */
  isDegraded: boolean;
  hasMore: boolean;
  isLoadingMore: boolean;
  /** Last failed action, cleared on the next successful one. */
  actionError: string | null;
  loadMore: () => Promise<void>;
  retry: () => void;
  markAsRead: (id: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  /** True while the initial backend fetch is in flight. */
  isLoading: boolean;
  /** True when the backend call failed and no live data is available. */
  degraded: boolean;
  markAsRead: (id: string) => void;
  markAllAsRead: () => void;
  /** Re-fetch the notification list from the backend. */
  refresh: () => void;
};

/**
 * Everything the center shows belongs to one wallet (`accountKey`). Updates
 * are applied only when the key still matches the active wallet, so a slow
 * response for a previous account cannot repopulate the list.
 */
type SyncState = {
  accountKey: string | null;
  notifications: StoredNotification[];
  unreadCount: number;
  page: number;
  hasMore: boolean;
  status: NotificationSyncStatus;
  isLoadingMore: boolean;
  actionError: string | null;
};

const NotificationCenterContext =
  createContext<NotificationCenterContextValue | null>(null);

const REFRESH_INTERVAL_MS = 30_000;
const ACCOUNT_CHECK_INTERVAL_MS = 2_000;

function emptyState(accountKey: string | null): SyncState {
  return {
    accountKey,
    notifications: [],
    unreadCount: 0,
    page: 0,
    hasMore: false,
    status: accountKey ? "loading" : "idle",
    isLoadingMore: false,
    actionError: null,
  };
}

function countUnread(notifications: StoredNotification[]): number {
  return notifications.filter((notification) => !notification.readAt).length;
/**
 * Notifications belong to the active account. The provider is remounted on every
 * account change (keyed by account epoch), so no notification from the previous
 * account can remain in state, and in-flight requests from it are discarded.
 */
 * Applies locally persisted read-state on top of live backend notifications.
 * The backend is the source of truth for the list itself; localStorage only
 * remembers read timestamps so optimistic updates survive a refresh.
 */
function applyStoredReadState(
  notifications: StoredNotification[],
  storedNotifications: StoredNotification[],
): StoredNotification[] {
  const storedById = new Map(
    storedNotifications.map((notification) => [notification.id, notification]),
  );

  return sortNotifications(
    notifications.map((notification) => {
      const storedNotification = storedById.get(notification.id);

      if (!storedNotification) {
        return notification;
      }

      return {
        ...notification,
        readAt: notification.readAt ?? storedNotification.readAt ?? null,
      };
    }),
  );
}

function readStoredNotifications(): StoredNotification[] {
  try {
    const storedValue = window.localStorage.getItem(NOTIFICATION_STORAGE_KEY);

    if (!storedValue) {
      return [];
    }

    const parsedValue = JSON.parse(storedValue) as StoredNotification[];
    return Array.isArray(parsedValue) ? parsedValue : [];
  } catch (error) {
    logError("Unable to restore notifications", error);
    return [];
  }
}

export function NotificationCenterProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [state, setState] = useState<SyncState>(() => emptyState(null));
  const stateRef = useRef(state);
  const activeKeyRef = useRef<string | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const pageAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  /** Fetches page 1 for the wallet and merges it into the current list. */
  const load = useCallback((key: string) => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;

    const run = async () => {
      try {
        const [page, unread] = await Promise.all([
          fetchInAppNotificationPage(key, { page: 1, signal: controller.signal }),
          fetchUnreadCount(key, controller.signal).catch(() => null),
        ]);
        if (controller.signal.aborted || activeKeyRef.current !== key) return;

        setState((current) => {
          const base = current.accountKey === key ? current : emptyState(key);
          const freshById = new Map(page.notifications.map((n) => [n.id, n]));
          const refreshed = base.notifications.map((n) => freshById.get(n.id) ?? n);
          const knownIds = new Set(base.notifications.map((n) => n.id));
          const added = page.notifications.filter((n) => !knownIds.has(n.id));
          const notifications = sortNotifications([...refreshed, ...added]);

          return {
            accountKey: key,
            notifications,
            unreadCount: unread ?? countUnread(notifications),
            // Pages beyond the first keep their pagination state across refreshes.
            page: base.page > 0 ? base.page : 1,
            hasMore: base.page > 0 ? base.hasMore : page.hasMore,
            status: "ready",
            isLoadingMore: base.isLoadingMore,
            actionError: base.actionError,
          };
        });
      } catch {
        if (controller.signal.aborted || activeKeyRef.current !== key) return;
        // Keep this wallet's last good data, but flag that it may be stale.
        setState((current) => ({
          ...(current.accountKey === key ? current : emptyState(key)),
          status: "degraded",
        }));
  const epoch = useSyncExternalStore(
    subscribeAccountEpoch,
    getAccountEpoch,
    getAccountEpoch,
  );
  return (
    <NotificationCenterProviderInner key={epoch}>
      {children}
    </NotificationCenterProviderInner>
  );
}

function NotificationCenterProviderInner({
  children,
}: {
  children: ReactNode;
}) {
  // Per-account cache key, so a cached list from one account is never restored for another.
  const storageKey = accountScopedStorageKey(NOTIFICATION_STORAGE_KEY);
  const [notifications, setNotifications] = useState<StoredNotification[]>(
    [],
  );
  const [notifications, setNotifications] = useState<StoredNotification[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [degraded, setDegraded] = useState(false);
  const [hasHydrated, setHasHydrated] = useState(false);
  const storedNotificationsRef = useRef<StoredNotification[]>([]);

  const loadNotifications = useCallback(async () => {
    setIsLoading(true);

    const request = beginAccountRequest();
    try {
      const result = await fetchInAppNotifications(publicKey);
      // Drop responses that arrive after the account changed.
      if (!request.isCurrent()) return;
      setNotifications(result.notifications);
      setUnreadCount(result.unreadCount);
    } finally {
      request.finish();
    }
  }, []);

  useEffect(() => {
    try {
      const storedValue = window.localStorage.getItem(storageKey);

      if (storedValue) {
        const parsedValue = JSON.parse(storedValue) as StoredNotification[];
        setNotifications(sortNotifications(parsedValue));
        setUnreadCount(
          parsedValue.filter((notification) => !notification.readAt).length,
        );
      }
    };

    void run();
  }, []);

  /**
   * Detects a wallet change (or sign-out). Drops the previous wallet's
   * notifications and aborts its in-flight requests before loading the new one.
   */
  const syncAccount = useCallback(() => {
    const key = resolveAuthenticatedPublicKey();
    if (key === activeKeyRef.current) return;

    listAbortRef.current?.abort();
    pageAbortRef.current?.abort();
    activeKeyRef.current = key;
    setState(emptyState(key));
    if (key) load(key);
  }, [load]);

  useEffect(() => {
    syncAccount();

    const accountTimer = window.setInterval(syncAccount, ACCOUNT_CHECK_INTERVAL_MS);
    const refreshTimer = window.setInterval(() => {
      const key = activeKeyRef.current;
      if (key) load(key);
    }, REFRESH_INTERVAL_MS);
    window.addEventListener("storage", syncAccount);
    window.addEventListener("focus", syncAccount);
    void refreshFromBackend().catch(() => {
      // The cached notifications are the offline fallback.
    });
  }, [refreshFromBackend, storageKey]);
    const { notifications: liveNotifications, degraded: isDegraded } =
      await fetchNotifications();

    setDegraded(isDegraded);
    setNotifications(
      applyStoredReadState(liveNotifications, storedNotificationsRef.current),
    );
    setIsLoading(false);
  }, []);

  useEffect(() => {
    storedNotificationsRef.current = readStoredNotifications();
    setHasHydrated(true);
    void loadNotifications();
  }, [loadNotifications]);

    return () => {
      window.clearInterval(accountTimer);
      window.clearInterval(refreshTimer);
      window.removeEventListener("storage", syncAccount);
      window.removeEventListener("focus", syncAccount);
      listAbortRef.current?.abort();
      pageAbortRef.current?.abort();
    };
  }, [syncAccount, load]);

  const retry = useCallback(() => {
    const key = activeKeyRef.current;
    if (key) {
      load(key);
    } else {
      syncAccount();
    }
  }, [load, syncAccount]);

  const loadMore = useCallback(async () => {
    const key = activeKeyRef.current;
    const snapshot = stateRef.current;
    if (!key || snapshot.accountKey !== key || !snapshot.hasMore || snapshot.isLoadingMore) {
      return;
    }

    const nextPage = snapshot.page + 1;
    pageAbortRef.current?.abort();
    const controller = new AbortController();
    pageAbortRef.current = controller;
    setState((current) =>
      current.accountKey === key ? { ...current, isLoadingMore: true } : current,
    );

    try {
      const result = await fetchInAppNotificationPage(key, {
        page: nextPage,
        signal: controller.signal,
      });
      if (controller.signal.aborted || activeKeyRef.current !== key) return;

      setState((current) => {
        if (current.accountKey !== key) return current;
        const knownIds = new Set(current.notifications.map((n) => n.id));
        const appended = result.notifications.filter((n) => !knownIds.has(n.id));
        return {
          ...current,
          notifications: sortNotifications([...current.notifications, ...appended]),
          page: nextPage,
          hasMore: result.hasMore,
          isLoadingMore: false,
          status: "ready",
        };
      });
    } catch {
      if (controller.signal.aborted || activeKeyRef.current !== key) return;
      setState((current) =>
        current.accountKey === key
          ? {
              ...current,
              isLoadingMore: false,
              actionError: "Could not load more notifications. Try again.",
            }
          : current,
      );
    }
  }, []);

  const markAsRead = useCallback(async (id: string) => {
    const key = activeKeyRef.current;
    const snapshot = stateRef.current;
    if (!key || snapshot.accountKey !== key) return;

    const target = snapshot.notifications.find((n) => n.id === id);
    if (!target || target.readAt) return;

    const readAt = new Date().toISOString();
    setState((current) =>
      current.accountKey === key
        ? {
            ...current,
            notifications: sortNotifications(
              current.notifications.map((n) => (n.id === id ? { ...n, readAt } : n)),
            ),
            unreadCount: Math.max(0, current.unreadCount - 1),
            actionError: null,
          }
        : current,
    );

    try {
      const response = await markInAppNotificationAsRead(key, id);
      if (activeKeyRef.current !== key) return;
      setState((current) =>
        current.accountKey === key ? { ...current, unreadCount: response.unreadCount } : current,
      );
    } catch {
      if (activeKeyRef.current !== key) return;
      // The server did not record the read: roll this notification back.
      setState((current) =>
        current.accountKey === key
          ? {
              ...current,
              notifications: sortNotifications(
                current.notifications.map((n) => (n.id === id ? { ...n, readAt: null } : n)),
              ),
              unreadCount: current.unreadCount + 1,
              actionError: "Could not mark that notification as read. The change was reverted.",
            }
          : current,
      );
    }
  }, []);

  const markAllAsRead = useCallback(async () => {
    const key = activeKeyRef.current;
    const snapshot = stateRef.current;
    if (!key || snapshot.accountKey !== key || snapshot.unreadCount === 0) return;

    const priorReadAt = new Map(snapshot.notifications.map((n) => [n.id, n.readAt]));
    const readAt = new Date().toISOString();
    setState((current) =>
      current.accountKey === key
        ? {
            ...current,
            notifications: sortNotifications(
              current.notifications.map((n) => (n.readAt ? n : { ...n, readAt })),
            ),
            unreadCount: 0,
            actionError: null,
          }
        : current,
    );

    try {
      const response = await markAllInAppNotificationsAsRead(key);
      if (activeKeyRef.current !== key) return;
      setState((current) =>
        current.accountKey === key ? { ...current, unreadCount: response.unreadCount } : current,
      );
    } catch {
      if (activeKeyRef.current !== key) return;
      setState((current) =>
        current.accountKey === key
          ? {
              ...current,
              notifications: sortNotifications(
                current.notifications.map((n) => ({
                  ...n,
                  readAt: priorReadAt.get(n.id) ?? null,
                })),
              ),
              unreadCount: snapshot.unreadCount,
              actionError: "Could not mark all notifications as read. The change was reverted.",
            }
          : current,
      );
    }
  }, []);

  // Never expose another wallet's list, even before the sync effect has run.
  const currentKey = resolveAuthenticatedPublicKey();
  const visible = state.accountKey === currentKey ? state : emptyState(currentKey);

  const value = useMemo<NotificationCenterContextValue>(
    () => ({
      notifications: visible.notifications,
      unreadCount: visible.unreadCount,
      status: visible.status,
      isDegraded: visible.status === "degraded",
      hasMore: visible.hasMore,
      isLoadingMore: visible.isLoadingMore,
      actionError: visible.actionError,
      loadMore,
      retry,
      markAsRead,
      markAllAsRead,
    }),
    [visible, loadMore, retry, markAsRead, markAllAsRead],
    window.localStorage.setItem(storageKey, JSON.stringify(notifications));
  }, [hasHydrated, notifications, storageKey]);

  const unreadCount = useMemo(
    () =>
      notifications.filter((notification) => notification.readAt === null)
        .length,
    [notifications],
  );

  const markAsRead = useCallback((id: string) => {
    setNotifications((currentNotifications) =>
      sortNotifications(
        currentNotifications.map((notification) =>
          notification.id === id && notification.readAt === null
            ? {
                ...notification,
                readAt: new Date().toISOString(),
              }
            : notification,
        ),
      ),
    );

    void markNotificationRead(id).catch((error) => {
      logWarning("Unable to sync notification read state with backend", error);
    });
  }, []);

  const markAllAsRead = useCallback(() => {
    setNotifications((currentNotifications) =>
      sortNotifications(
        currentNotifications.map((notification) =>
          notification.readAt === null
            ? {
                ...notification,
                readAt: new Date().toISOString(),
              }
            : notification,
        ),
      ),
    );

    void markAllNotificationsRead().catch((error) => {
      logWarning("Unable to sync notification read state with backend", error);
    });
  }, []);

  const refresh = useCallback(() => {
    void loadNotifications();
  }, [loadNotifications]);

  const value = useMemo<NotificationCenterContextValue>(
    () => ({
      notifications,
      unreadCount,
      isLoading,
      degraded,
      markAsRead,
      markAllAsRead,
      refresh,
    }),
    [
      notifications,
      unreadCount,
      isLoading,
      degraded,
      markAsRead,
      markAllAsRead,
      refresh,
    ],
  );

  return (
    <NotificationCenterContext.Provider value={value}>
      {children}
    </NotificationCenterContext.Provider>
  );
}

export function useNotificationCenter() {
  const context = useContext(NotificationCenterContext);

  if (!context) {
    throw new Error(
      "useNotificationCenter must be used inside NotificationCenterProvider.",
    );
  }

  return context;
}

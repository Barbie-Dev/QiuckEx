"use client";

import {
  createContext,
  useCallback,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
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

type NotificationCenterContextValue = {
  notifications: StoredNotification[];
  unreadCount: number;
  /** True while the initial backend fetch is in flight. */
  isLoading: boolean;
  /** True when the backend call failed and no live data is available. */
  degraded: boolean;
  markAsRead: (id: string) => void;
  markAllAsRead: () => void;
  /** Re-fetch the notification list from the backend. */
  refresh: () => void;
};

const NotificationCenterContext =
  createContext<NotificationCenterContextValue | null>(null);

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
    } catch (error) {
      console.error("Unable to restore notifications", error);
    } finally {
      setHasHydrated(true);
    }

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

  useEffect(() => {
    if (!hasHydrated) {
      return;
    }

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

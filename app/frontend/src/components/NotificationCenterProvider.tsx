"use client";

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  fetchInAppNotifications,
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

type NotificationCenterContextValue = {
  notifications: StoredNotification[];
  unreadCount: number;
  markAsRead: (id: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
};

const NotificationCenterContext =
  createContext<NotificationCenterContextValue | null>(null);

/**
 * Notifications belong to the active account. The provider is remounted on every
 * account change (keyed by account epoch), so no notification from the previous
 * account can remain in state, and in-flight requests from it are discarded.
 */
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
  const [hasHydrated, setHasHydrated] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  const refreshFromBackend = useCallback(async () => {
    const publicKey = resolveAuthenticatedPublicKey();
    if (!publicKey) return;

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

  useEffect(() => {
    const interval = window.setInterval(() => {
      void refreshFromBackend().catch(() => {});
    }, 30_000);

    return () => window.clearInterval(interval);
  }, [refreshFromBackend]);

  useEffect(() => {
    if (!hasHydrated) {
      return;
    }

    window.localStorage.setItem(storageKey, JSON.stringify(notifications));
  }, [hasHydrated, notifications, storageKey]);

  const value = useMemo<NotificationCenterContextValue>(
    () => ({
      notifications,
      unreadCount,
      markAsRead: async (id: string) => {
        setNotifications((currentNotifications) => {
          const nextNotifications = sortNotifications(
            currentNotifications.map((notification) =>
              notification.id === id && notification.readAt === null
                ? { ...notification, readAt: new Date().toISOString() }
                : notification,
            ),
          );
          setUnreadCount(
            nextNotifications.filter((notification) => !notification.readAt)
              .length,
          );
          return nextNotifications;
        });

        const publicKey = resolveAuthenticatedPublicKey();
        if (publicKey) {
          try {
            const response = await markInAppNotificationAsRead(publicKey, id);
            setUnreadCount(response.unreadCount);
          } catch {
            // Keep the optimistic local state when offline.
          }
        }
      },
      markAllAsRead: async () => {
        setNotifications((currentNotifications) => {
          const nextNotifications = sortNotifications(
            currentNotifications.map((notification) =>
              notification.readAt === null
                ? { ...notification, readAt: new Date().toISOString() }
                : notification,
            ),
          );
          setUnreadCount(0);
          return nextNotifications;
        });

        const publicKey = resolveAuthenticatedPublicKey();
        if (publicKey) {
          try {
            const response = await markAllInAppNotificationsAsRead(publicKey);
            setUnreadCount(response.unreadCount);
          } catch {
            // Keep the optimistic local state when offline.
          }
        }
      },
    }),
    [notifications, unreadCount],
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

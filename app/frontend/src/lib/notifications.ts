import { getQuickexApiBase } from "@/lib/api";

export type NotificationCategory = "payments" | "escrows" | "system";
export type NotificationReadState = "all" | "unread" | "read";

export type StoredNotification = {
  id: string;
  category: NotificationCategory;
  title: string;
  description: string;
  href: string;
  actionLabel: string;
  createdAt: string;
  readAt: string | null;
};

export const NOTIFICATION_PAGE_SIZE = 20;

type InAppNotificationRow = {
  id: string;
  eventType?: string;
  title: string;
  body: string;
  createdAt: string;
  read?: boolean;
  readAt?: string | null;
  metadata?: Record<string, unknown> | null;
};

type InAppNotificationListResponse = {
  data?: InAppNotificationRow[];
  pagination?: {
    page?: number;
    limit?: number;
    total?: number;
    has_more?: boolean;
  };
};

export type NotificationReadResponse = {
  unreadCount: number;
};

/** Raised for non-2xx notification responses; `status` lets callers tell 401 from 503. */
export class NotificationApiError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Notification request failed: ${status}`);
    this.name = "NotificationApiError";
    this.status = status;
  }
}

function getNotificationCategory(eventType = ""): NotificationCategory {
  const normalizedEventType = eventType.toLowerCase();

  if (normalizedEventType.includes("escrow")) {
    return "escrows";
  }

  if (
    normalizedEventType.includes("payment") ||
    normalizedEventType.includes("recurring")
  ) {
    return "payments";
  }

  return "system";
}

function mapNotification(row: InAppNotificationRow): StoredNotification {
  const metadataHref = row.metadata?.href;

  return {
    id: row.id,
    category: getNotificationCategory(row.eventType),
    title: row.title,
    description: row.body,
    href: typeof metadataHref === "string" ? metadataHref : "/notifications",
    actionLabel: "Open notification",
    createdAt: row.createdAt,
    readAt: row.readAt ?? (row.read ? row.createdAt : null),
  };
}

/**
 * Wallet-scoped request. The backend identifies the wallet from the bearer
 * public key (the same convention as /session/bootstrap).
 */
async function notificationRequest<T>(
  publicKey: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${getQuickexApiBase()}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${publicKey}`,
      ...init.headers,
    },
  });

  if (!response.ok) {
    throw new NotificationApiError(response.status);
  }

  return response.json() as Promise<T>;
}

export type NotificationPage = {
  notifications: StoredNotification[];
  page: number;
  hasMore: boolean;
};

/**
 * One page of the wallet's in-app notifications, newest first. The backend
 * paginates by page number, so "load more" requests the next page.
 */
export async function fetchInAppNotificationPage(
  publicKey: string,
  options: { page?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<NotificationPage> {
  const { page = 1, limit = NOTIFICATION_PAGE_SIZE, signal } = options;
  // The list endpoint reads the wallet from `publicKey` when no authenticated user is attached.
  const params = new URLSearchParams({
    publicKey,
    page: String(page),
    limit: String(limit),
  });
  const response = await notificationRequest<InAppNotificationListResponse>(
    publicKey,
    `/notifications/in-app?${params.toString()}`,
    { method: "GET", signal },
  );

  return {
    notifications: sortNotifications((response.data ?? []).map(mapNotification)),
    page: response.pagination?.page ?? page,
    hasMore: Boolean(response.pagination?.has_more),
  };
}

/** Authoritative unread count for the wallet, from the session bootstrap. */
export async function fetchUnreadCount(
  publicKey: string,
  signal?: AbortSignal,
): Promise<number> {
  const response = await notificationRequest<{ unreadCount?: number }>(
    publicKey,
    "/session/bootstrap",
    { method: "GET", signal },
  );
  return typeof response.unreadCount === "number" ? response.unreadCount : 0;
}

export function markInAppNotificationAsRead(
  publicKey: string,
  id: string,
): Promise<NotificationReadResponse> {
  return notificationRequest<NotificationReadResponse>(
    publicKey,
    `/notifications/in-app/${encodeURIComponent(id)}/read`,
    { method: "POST" },
  );
}

export function markAllInAppNotificationsAsRead(
  publicKey: string,
): Promise<NotificationReadResponse> {
  return notificationRequest<NotificationReadResponse>(
    publicKey,
    "/notifications/in-app/read-all",
    { method: "POST" },
  );
}

export const CATEGORY_LABELS: Record<NotificationCategory, string> = {
  payments: "Payments",
  escrows: "Escrows",
  system: "System",
};

export const CATEGORY_STYLES: Record<NotificationCategory, string> = {
  payments: "border-success-soft bg-success-soft text-success",
  escrows: "border-brand-soft bg-brand-soft text-brand",
  system: "border-warning-soft bg-warning-soft text-warning",
};

export function sortNotifications(
  notifications: StoredNotification[],
): StoredNotification[] {
  return [...notifications].sort((left, right) => {
    if (left.readAt && !right.readAt) {
      return 1;
    }

    if (!left.readAt && right.readAt) {
      return -1;
    }

    return Date.parse(right.createdAt) - Date.parse(left.createdAt);
  });
}

export function filterNotifications(
  notifications: StoredNotification[],
  category: NotificationCategory | "all",
  readState: NotificationReadState,
): StoredNotification[] {
  return notifications.filter((notification) => {
    const matchesCategory =
      category === "all" || notification.category === category;

    const matchesReadState =
      readState === "all" ||
      (readState === "unread" && !notification.readAt) ||
      (readState === "read" && Boolean(notification.readAt));

    return matchesCategory && matchesReadState;
  });
}

export function formatRelativeTime(isoTimestamp: string): string {
  const differenceMs = Date.parse(isoTimestamp) - Date.now();
  const differenceMinutes = Math.round(differenceMs / 60000);
  const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

  if (Math.abs(differenceMinutes) < 60) {
    return formatter.format(differenceMinutes, "minute");
  }

  const differenceHours = Math.round(differenceMinutes / 60);
  if (Math.abs(differenceHours) < 24) {
    return formatter.format(differenceHours, "hour");
  }

  const differenceDays = Math.round(differenceHours / 24);
  return formatter.format(differenceDays, "day");
}

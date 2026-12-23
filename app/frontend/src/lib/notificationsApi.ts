import { getQuickexApiBase } from "@/lib/api";
import { resolvePublicKey } from "@/lib/publicKey";
import { createQuickexClient } from "@quickex/api-client";
import type { components } from "@quickex/api-client/schemas";
import type { NotificationCategory, StoredNotification } from "@/lib/notifications";
import { logWarning } from "@/lib/logger";

type InAppNotificationDto = components["schemas"]["InAppNotification"];

export interface FetchNotificationsResult {
  notifications: StoredNotification[];
  /** True when the backend could not be reached and no live data is available. */
  degraded: boolean;
}

const CATEGORY_BY_EVENT_PREFIX: Array<{
  match: (eventType: string) => boolean;
  category: NotificationCategory;
}> = [
  {
    match: (eventType) => eventType.startsWith("payment"),
    category: "payments",
  },
  {
    match: (eventType) => eventType.startsWith("escrow"),
    category: "escrows",
  },
];

export function categoryForEventType(eventType: string): NotificationCategory {
  const normalized = eventType.toLowerCase();
  const match = CATEGORY_BY_EVENT_PREFIX.find((entry) => entry.match(normalized));
  return match?.category ?? "system";
}

function readMetadataString(
  metadata: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function mapInAppNotification(
  notification: InAppNotificationDto,
): StoredNotification {
  const href =
    readMetadataString(notification.metadata as Record<string, unknown> | null | undefined, "href") ??
    readMetadataString(notification.metadata as Record<string, unknown> | null | undefined, "url") ??
    "/notifications";
  const actionLabel =
    readMetadataString(notification.metadata as Record<string, unknown> | null | undefined, "actionLabel") ??
    "Open notification";

  return {
    id: notification.id,
    category: categoryForEventType(notification.eventType),
    title: notification.title,
    description: notification.body,
    href,
    actionLabel,
    createdAt: notification.createdAt,
    readAt: notification.read ? notification.createdAt : null,
  };
}

function unwrapList(
  payload:
    | InAppNotificationDto[]
    | { data?: InAppNotificationDto[] | null }
    | undefined,
): InAppNotificationDto[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.data)) return payload.data;
  return [];
}

export async function fetchNotifications(
  options: { page?: number; limit?: number } = {},
): Promise<FetchNotificationsResult> {
  const { page = 1, limit = 50 } = options;
  const publicKey = resolvePublicKey();
  const client = createQuickexClient({ baseUrl: getQuickexApiBase() });

  try {
    const { data, error, response } = await client.GET("/notifications/in-app", {
      params: { query: { publicKey, page, limit } },
    });
    if (error || !response.ok) {
      throw new Error((error as { message?: string } | undefined)?.message || `Server error (${response.status})`);
    }
    return {
      notifications: unwrapList(data as InAppNotificationDto[] | { data?: InAppNotificationDto[] | null }).map(mapInAppNotification),
      degraded: false,
    };
  } catch (error) {
    logWarning(
      "Notification center: backend unavailable, showing degraded state:",
      error,
    );
    return { notifications: [], degraded: true };
  }
}

export async function markNotificationRead(id: string): Promise<void> {
  const client = createQuickexClient({ baseUrl: getQuickexApiBase() });
  const { error, response } = await client.POST("/notifications/in-app/{id}/read", {
    params: { path: { id } },
  });
  if (error || !response.ok) {
    throw new Error((error as { message?: string } | undefined)?.message || `Server error (${response.status})`);
  }
}

export async function markAllNotificationsRead(): Promise<void> {
  const client = createQuickexClient({ baseUrl: getQuickexApiBase() });
  const params = { publicKey: resolvePublicKey() };
  const { error, response } = await client.POST("/notifications/in-app/read-all", {
    params: { query: params },
  });
  if (error || !response.ok) {
    throw new Error((error as { message?: string } | undefined)?.message || `Server error (${response.status})`);
  }
}

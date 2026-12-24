import { createQuickexClient } from "@quickex/api-client";
import type { components, paths } from "@quickex/api-client/schemas";
import { API_URL } from "../src/config/build";

/**
 * Low-level client for backend in-app notification read-state APIs.
 * Uses the shared typed OpenAPI client generated from docs/openapi.json.
 */
const API_BASE_URL = API_URL;

type InAppListResponse =
  paths["/notifications/in-app"]["get"]["responses"]["200"]["content"]["application/json"];
export type InAppNotificationDto = components["schemas"]["InAppNotification"];

export interface FetchInAppOptions {
  page?: number;
  limit?: number;
}

function getClient() {
  return createQuickexClient({ baseUrl: API_BASE_URL.replace(/\/$/, "") });
}

function unwrapList(payload: InAppListResponse | undefined): InAppNotificationDto[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload as InAppNotificationDto[];
  if (Array.isArray((payload as { data?: unknown[] }).data)) {
    return ((payload as { data: InAppNotificationDto[] }).data) ?? [];
  }
  const envelope = payload as Record<string, unknown>;
  const pagination = envelope.pagination as
    | Record<string, unknown>
    | undefined;
  if (
    !Array.isArray(envelope.data) ||
    !envelope.data.every(isNotification) ||
    envelope.data.length > expectedLimit ||
    !pagination ||
    pagination.page !== expectedPage ||
    pagination.limit !== expectedLimit ||
    !Number.isInteger(pagination.total) ||
    (pagination.total as number) < envelope.data.length ||
    typeof pagination.has_more !== "boolean" ||
    pagination.has_more !==
      expectedPage * expectedLimit < (pagination.total as number)
  ) {
    throw malformedResponse();
  }
  return payload as InAppNotificationListResponse;
}

function malformedResponse(): InAppNotificationApiError {
  return new InAppNotificationApiError(
    "NOTIFICATION_RESPONSE_MALFORMED",
    "The notification service returned an invalid response.",
  );
}

export async function fetchInAppNotifications(
  publicKey: string,
  options: FetchInAppOptions = {},
): Promise<InAppNotificationListResponse> {
  const { page = 1, limit = 50 } = options;
  const client = getClient();
  const { data, error, response } = await client.GET("/notifications/in-app", {
    params: { query: { publicKey, page, limit } },
  });

  if (error || !response.ok) {
    throw new Error(
      (error as { message?: string } | undefined)?.message ||
        `Server error (${response.status})`,
    );
  }
  return unwrapList(data);
}

export async function markInAppNotificationRead(id: string): Promise<void> {
  const client = getClient();
  const { error, response } = await client.POST("/notifications/in-app/{id}/read", {
    params: { path: { id } },
  });
  if (error || !response.ok) {
    throw new Error(
      (error as { message?: string } | undefined)?.message ||
        `Server error (${response.status})`,
    );
  }
}

export async function markAllInAppNotificationsRead(publicKey: string): Promise<void> {
  const client = getClient();
  const { error, response } = await client.POST("/notifications/in-app/read-all", {
    params: { query: { publicKey } },
  });
  if (error || !response.ok) {
    throw new Error(
      (error as { message?: string } | undefined)?.message ||
        `Server error (${response.status})`,
    );
  }
}

export function countUnreadInAppNotifications(
  notifications: { read: boolean }[],
): number {
  return notifications.filter((notification) => !notification.read).length;
}

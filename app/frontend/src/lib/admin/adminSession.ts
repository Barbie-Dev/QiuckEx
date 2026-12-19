/**
 * Session-scoped admin credential handling.
 *
 * The admin API key lives only in `sessionStorage` for the current browser tab.
 * It is never written to `localStorage`, cookies, URLs, or logs. Every path that
 * ends an admin session (sign-out, idle timeout, 401/403) goes through
 * `announceAdminAuthFailed`, which clears the key before notifying the gate.
 */

export const ADMIN_API_KEY_STORAGE = "quickex.adminApiKey";

/** Window event dispatched whenever the current admin session must end. */
export const ADMIN_AUTH_FAILED_EVENT = "quickex:admin-auth-failed";

/** Sign the admin out after this long without pointer, key or scroll activity. */
export const ADMIN_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

export interface AdminAuthFailedDetail {
  reason: string;
}

export function readAdminKey(): string | null {
  if (typeof window === "undefined") return null;
  return window.sessionStorage.getItem(ADMIN_API_KEY_STORAGE);
}

export function writeAdminKey(key: string): void {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(ADMIN_API_KEY_STORAGE, key);
}

export function clearAdminKey(): void {
  if (typeof window === "undefined") return;
  window.sessionStorage.removeItem(ADMIN_API_KEY_STORAGE);
}

/** True for responses that must end the admin session (fail closed). */
export function isAdminRejection(status: number): boolean {
  return status === 401 || status === 403;
}

/**
 * Ends the admin session: clears the stored key, then tells the admin gate to
 * hide every admin control and show the re-authentication prompt.
 */
export function announceAdminAuthFailed(reason: string): void {
  clearAdminKey();
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AdminAuthFailedDetail>(ADMIN_AUTH_FAILED_EVENT, {
      detail: { reason },
    }),
  );
}

"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { getQuickexApiBase } from "@/lib/api";
import {
  ADMIN_AUTH_FAILED_EVENT,
  ADMIN_IDLE_TIMEOUT_MS,
  announceAdminAuthFailed,
  clearAdminKey,
  isAdminRejection,
  readAdminKey,
  writeAdminKey,
  type AdminAuthFailedDetail,
} from "@/lib/admin/adminSession";
import { AdminKeyPrompt } from "./AdminKeyPrompt";

/**
 * Admin-scoped endpoint used to verify a key. It requires the `admin` scope, so
 * a 401 means the key is missing or invalid and a 403 means it lacks the scope.
 */
const ADMIN_PROBE_PATH = "/admin/notification-templates";

type GateState =
  | { phase: "checking" }
  | { phase: "verifying" }
  | { phase: "prompt"; message: string | null }
  | { phase: "unavailable"; message: string }
  | { phase: "authorized" };

interface AdminAuthGateProps {
  children: ReactNode;
}

/**
 * Fail-closed admin gate. Admin children are rendered only after the stored key
 * has been verified against the backend. Any 401/403, sign-out, or idle timeout
 * removes them and shows the key prompt again.
 */
export function AdminAuthGate({ children }: AdminAuthGateProps) {
  const apiBase = useMemo(() => getQuickexApiBase(), []);
  const [state, setState] = useState<GateState>({ phase: "checking" });
  // Incremented to ignore responses from superseded verification attempts.
  const attemptRef = useRef(0);

  const verify = useCallback(
    async (key: string) => {
      const attempt = ++attemptRef.current;
      setState({ phase: "verifying" });

      try {
        const response = await fetch(`${apiBase}${ADMIN_PROBE_PATH}`, {
          cache: "no-store",
          headers: { Accept: "application/json", "X-API-Key": key },
        });
        if (attempt !== attemptRef.current) return;

        if (response.ok) {
          setState({ phase: "authorized" });
          return;
        }
        if (isAdminRejection(response.status)) {
          clearAdminKey();
          setState({
            phase: "prompt",
            message:
              response.status === 401
                ? "That admin API key was rejected. Enter a valid key to continue."
                : "That admin API key does not have admin access. Enter a different key.",
          });
          return;
        }
        setState({
          phase: "unavailable",
          message: `Admin access could not be verified (HTTP ${response.status}).`,
        });
      } catch {
        if (attempt !== attemptRef.current) return;
        setState({
          phase: "unavailable",
          message: "Admin access could not be verified because the API is unreachable.",
        });
      }
    },
    [apiBase],
  );

  // Initial check: verify a stored key, otherwise ask for one.
  useEffect(() => {
    const key = readAdminKey();
    if (key) {
      void verify(key);
    } else {
      setState({ phase: "prompt", message: null });
    }
  }, [verify]);

  // Any admin component can end the session by calling announceAdminAuthFailed.
  useEffect(() => {
    const onAuthFailed = (event: Event) => {
      attemptRef.current++;
      const detail = (event as CustomEvent<AdminAuthFailedDetail>).detail;
      setState({
        phase: "prompt",
        message: detail?.reason ?? "Your admin session ended. Enter your key to continue.",
      });
    };
    window.addEventListener(ADMIN_AUTH_FAILED_EVENT, onAuthFailed);
    return () => window.removeEventListener(ADMIN_AUTH_FAILED_EVENT, onAuthFailed);
  }, []);

  const authorized = state.phase === "authorized";

  // Idle timeout: end the session after a period with no user activity.
  useEffect(() => {
    if (!authorized) return;

    const activityEvents = ["pointerdown", "keydown", "scroll"] as const;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expire = () =>
      announceAdminAuthFailed(
        "Signed out of the admin console after 15 minutes of inactivity. Enter your key to continue.",
      );
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(expire, ADMIN_IDLE_TIMEOUT_MS);
    };

    activityEvents.forEach((name) => window.addEventListener(name, arm, { passive: true }));
    arm();

    return () => {
      if (timer !== undefined) clearTimeout(timer);
      activityEvents.forEach((name) => window.removeEventListener(name, arm));
    };
  }, [authorized]);

  const submitKey = useCallback(
    (key: string) => {
      writeAdminKey(key);
      void verify(key);
    },
    [verify],
  );

  const retry = useCallback(() => {
    const key = readAdminKey();
    if (key) {
      void verify(key);
    } else {
      setState({ phase: "prompt", message: null });
    }
  }, [verify]);

  if (state.phase === "authorized") {
    return (
      <div className="min-h-screen bg-background flex flex-col">
        <header className="bg-card border-b border-border px-6 py-4 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-bold text-foreground">Admin Console</h1>
          <div className="flex items-center gap-3">
            <div className="text-sm bg-brand-soft text-brand px-3 py-1 rounded-full font-medium">
              Admin Active
            </div>
            <button
              type="button"
              onClick={() => announceAdminAuthFailed("Signed out of the admin console.")}
              className="text-sm px-3 py-1 rounded-md border border-border text-foreground hover:bg-surface transition"
            >
              Sign out
            </button>
          </div>
        </header>
        <main className="flex-1 p-6">{children}</main>
      </div>
    );
  }

  if (state.phase === "prompt") {
    return (
      <div className="min-h-screen bg-background">
        <AdminKeyPrompt onKeySubmit={submitKey} errorMessage={state.message} />
      </div>
    );
  }

  // checking, verifying, or unavailable: admin content stays hidden.
  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-6">
      <div role="status" aria-live="polite" className="text-center space-y-4">
        {state.phase === "unavailable" ? (
          <>
            <p className="text-sm text-warning">{state.message}</p>
            <button
              type="button"
              onClick={retry}
              className="px-4 py-2 rounded-md bg-brand text-white text-sm font-medium hover:bg-brand/90 transition"
            >
              Try again
            </button>
          </>
        ) : (
          <p className="text-sm text-subtle">Verifying admin access...</p>
        )}
      </div>
    </div>
  );
}

export default AdminAuthGate;

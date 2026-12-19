"use client";

import { useCallback, useState } from "react";
import {
  announceAdminAuthFailed,
  clearAdminKey,
  isAdminRejection,
  readAdminKey,
  writeAdminKey,
} from "@/lib/admin/adminSession";

export function useAdminAuth() {
  // Read synchronously so the first request from an admin component already
  // carries the key; children only mount after the admin gate has verified it.
  const [apiKey, setApiKey] = useState<string | null>(() => readAdminKey());
  const [isPrompting, setIsPrompting] = useState(false);

  const saveApiKey = useCallback((key: string) => {
    writeAdminKey(key);
    setApiKey(key);
    setIsPrompting(false);
  }, []);

  const clearApiKey = useCallback(() => {
    clearAdminKey();
    setApiKey(null);
  }, []);

  const getHeaders = useCallback((): HeadersInit => {
    const headers: HeadersInit = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers["X-API-Key"] = apiKey;
    }
    return headers;
  }, [apiKey]);

  /**
   * Call on every admin response. For 401/403 it clears the in-memory and stored
   * credential and hides admin controls via the admin gate. Returns true when the
   * caller must stop handling the response.
   */
  const handleAdminResponse = useCallback((response: Response): boolean => {
    if (!isAdminRejection(response.status)) return false;
    setApiKey(null);
    announceAdminAuthFailed(
      response.status === 401
        ? "Your admin API key was rejected or has expired. Enter a valid key to continue."
        : "This admin API key does not have permission for this action. Sign in with a different key.",
    );
    return true;
  }, []);

  return {
    apiKey,
    setIsPrompting,
    isPrompting,
    saveApiKey,
    clearApiKey,
    getHeaders,
    handleAdminResponse,
  };
}

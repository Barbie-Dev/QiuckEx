"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { DeploymentDiagnosticsPanel } from "@/components/DeploymentDiagnosticsPanel";
import { getDeploymentInfo, isDiagnosticsPanelVisible } from "@/lib/deployment-info";

/** Keyboard shortcut: Alt+Shift+D (Option+Shift+D on macOS). */
export function isDiagnosticsShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "altKey" | "shiftKey" | "ctrlKey" | "metaKey">,
): boolean {
  if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) {
    return false;
  }
  const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
  return event.code === "KeyD" || key === "d";
}

/**
 * Footer toggle and keyboard shortcut for the read-only deployment
 * diagnostics panel. Hidden entirely on mainnet production deployments.
 */
export function FooterDiagnostics() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const panelVisible = isDiagnosticsPanelVisible(getDeploymentInfo());

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!panelVisible) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !isDiagnosticsShortcut(event)) return;
      event.preventDefault();
      setOpen((current) => !current);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [panelVisible]);

  useEffect(() => {
    if (!open) return;

    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  if (!panelVisible) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        title="Alt+Shift+D"
        aria-haspopup="dialog"
        aria-expanded={open}
        className="underline decoration-border underline-offset-4 hover:decoration-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        Deployment diagnostics
      </button>

      {open && (
        <div
          className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-black/60 p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Deployment diagnostics"
            className="relative my-10 w-full max-w-2xl"
          >
            <button
              ref={closeRef}
              type="button"
              onClick={close}
              aria-label="Close deployment diagnostics"
              className="absolute right-4 top-4 z-10 inline-flex items-center justify-center rounded-xl border border-border-strong bg-surface p-2 text-foreground hover:bg-surface-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
            <DeploymentDiagnosticsPanel />
          </div>
        </div>
      )}
    </>
  );
}

import { ReplaySubject, Observable } from "rxjs";

/** Default time allowed for in-flight work to drain after SIGTERM. */
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 15_000;

let draining = false;
// Replays to late subscribers so streams opened after SIGTERM still end.
const drainSignal = new ReplaySubject<void>(1);

/** True once SIGTERM has been received and the process is draining. */
export function isDraining(): boolean {
  return draining;
}

/** Marks the process as draining. Idempotent. */
export function beginDrain(): void {
  if (draining) return;
  draining = true;
  drainSignal.next(undefined);
}

/** Emits once when draining begins; use with takeUntil to end long-lived streams. */
export function drainSignal$(): Observable<void> {
  return drainSignal.asObservable();
}

/**
 * Reads SHUTDOWN_DRAIN_TIMEOUT_MS. Invalid or non-positive values fall back to
 * the default so a typo cannot disable the drain deadline.
 */
export function getShutdownDrainTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SHUTDOWN_DRAIN_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
}

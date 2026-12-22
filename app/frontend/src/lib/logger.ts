/**
 * The only sanctioned console sink in `src`. The `no-console` ESLint rule is
 * enforced everywhere else, so diagnostics go through these helpers. Keep
 * arguments free of tokens, keys and memos; use errorReporter for anything that
 * should be reported to monitoring.
 */

/* eslint-disable no-console */
export function logWarning(...args: unknown[]): void {
  console.warn(...args);
}

export function logError(...args: unknown[]): void {
  console.error(...args);
}
/* eslint-enable no-console */

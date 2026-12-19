/**
 * Pure scoring helpers for scam-alert evaluation (issue #747). No framework imports.
 */
import {
  NON_OVERRIDABLE_ALERT_TYPES,
  SEVERITY_CONFIDENCE,
  ScamAlertType,
} from "./constants/scam-rules.constants";
import type { ScamAlert } from "./types/scam-alert.types";
import type { ScamAlertOverride } from "./overrides/scam-alert-override.repository";

/** True when an active override covers an alert of this type. */
export function overrideCovers(override: ScamAlertOverride, type: ScamAlertType): boolean {
  if (NON_OVERRIDABLE_ALERT_TYPES.includes(type)) return false;
  return override.ruleIds === null || override.ruleIds.includes(type);
}

/**
 * Removes alerts covered by the active overrides. Overrides are applied in the
 * order given (callers sort by id), so the result is deterministic. Only the
 * matched alerts are removed; the rules themselves stay active for everyone else.
 */
export function applyAllowlistOverrides(
  alerts: ScamAlert[],
  overrides: ScamAlertOverride[],
): { alerts: ScamAlert[]; overrideId: string | null } {
  let remaining = alerts;
  let overrideId: string | null = null;

  for (const override of overrides) {
    const covered = remaining.some((alert) => overrideCovers(override, alert.type));
    if (!covered) continue;
    remaining = remaining.filter((alert) => !overrideCovers(override, alert.type));
    overrideId = overrideId ?? override.id;
  }

  return { alerts: remaining, overrideId };
}

/** Distinct rule ids that produced the alerts, in first-seen order (rule order is fixed). */
export function uniqueRuleIds(alerts: ScamAlert[]): ScamAlertType[] {
  return [...new Set(alerts.map((alert) => alert.type))];
}

/** Highest per-severity confidence among the alerts; 0 when there are none. */
export function calculateConfidence(alerts: ScamAlert[]): number {
  if (alerts.length === 0) return 0;
  return Math.max(...alerts.map((alert) => SEVERITY_CONFIDENCE[alert.severity]));
}

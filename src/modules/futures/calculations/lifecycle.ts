import type { ValidationCheck, ValidationState } from "./strategyValidation.js";

/**
 * Strategy lifecycle for one strategy version + profile + side - the single answer to "may this make a setup READY?"
 *
 *   RESEARCH           not enabled for production (enabledStrategies) - analysed, never recommended
 *   BACKTESTING        historical evidence still incomplete (too few trades, a historical check unmet, or no strict
 *                      validation of THIS version yet)
 *   HISTORICAL_PASSED  every historical + out-of-sample check passed; forward paper trading may start
 *   PAPER_TESTING      historical passed and forward paper trades are accumulating
 *   VALIDATED          historical and forward evidence both pass - waiting for an administrator's approval
 *   ACTIVE             VALIDATED and approved (or approval not required) - the only state that can be READY
 *   SUSPENDED          an administrator or the degradation monitor suspended this version - needs fresh approval
 *   FAILED             historical or forward evidence failed - never recommended, never paper traded
 *
 * Paper trading is separate from recommendation: HISTORICAL_PASSED / PAPER_TESTING / VALIDATED setups are tracked as
 * forward paper trades (track RESEARCH) without ever being shown as READY. That is what breaks the old circular rule
 * (READY needed paper trades, paper trades needed READY).
 */
export type StrategyLifecycle = "RESEARCH" | "BACKTESTING" | "HISTORICAL_PASSED" | "PAPER_TESTING" | "VALIDATED" | "ACTIVE" | "SUSPENDED" | "FAILED";

export const LIFECYCLE_STATES: StrategyLifecycle[] = ["RESEARCH", "BACKTESTING", "HISTORICAL_PASSED", "PAPER_TESTING", "VALIDATED", "ACTIVE", "SUSPENDED", "FAILED"];

/** Promotion states an administrator may record (FuturesStrategyPromotion.toState). */
export type PromotionState = "ACTIVE" | "SUSPENDED";

export interface LifecycleInput {
  /** In radar.enabledStrategies. */
  enabled: boolean;
  /** The strategy version the live catalogue runs now. */
  strategyVersion: number;
  /** Latest strict validation (validationStateOf) of a full-universe replay - null when none exists yet. */
  validation: { strategyVersion: number; evidenceStatus: ValidationState | string; checks: ValidationCheck[] } | null;
  /** Evaluated forward trades (paper + published) of this strategy version + profile + side. */
  forwardTrades: number;
  requireApproval: boolean;
  /** Latest administrator / monitor decision, newest first is the caller's job - null when none. */
  promotion: { toState: string; strategyVersion: number; actor?: string; createdAt?: string } | null;
}

export interface LifecycleDecision {
  state: StrategyLifecycle;
  /** May issue forward paper trades (never READY on its own). */
  paperEligible: boolean;
  /** May make a live setup READY. */
  recommendable: boolean;
  reason: string;
}

/**
 * The check list from a stored FuturesStrategyValidation.checks value: `{ rules, decision: { checks } }` as the replay
 * writes it, or a bare array. Anything else is no checks (never "passed").
 */
export function checksFromJson(value: unknown): ValidationCheck[] {
  if (Array.isArray(value)) return value as ValidationCheck[];
  const nested = (value as { decision?: { checks?: unknown } } | null)?.decision?.checks;
  return Array.isArray(nested) ? (nested as ValidationCheck[]) : [];
}

/** Every mandatory check other than forward paper trading passed - the strategy has earned a forward test. */
export function historicalPassed(checks: ValidationCheck[]): boolean {
  if (!Array.isArray(checks)) return false;
  const historical = checks.filter((c) => c.mandatory && c.key !== "paper");
  return historical.length > 0 && historical.every((c) => c.passed === true);
}

const decide = (state: StrategyLifecycle, reason: string): LifecycleDecision => ({
  state,
  paperEligible: state === "HISTORICAL_PASSED" || state === "PAPER_TESTING" || state === "VALIDATED",
  recommendable: state === "ACTIVE",
  reason,
});

export function lifecycleOf(input: LifecycleInput): LifecycleDecision {
  const v = input.validation;
  // Evidence of an older version says nothing about this one (spec: a material change needs fresh validation).
  const current = v && v.strategyVersion === input.strategyVersion ? v : null;
  const promotion = input.promotion && input.promotion.strategyVersion === input.strategyVersion ? input.promotion : null;

  if (promotion?.toState === "SUSPENDED") return decide("SUSPENDED", `Suspended by ${promotion.actor === "system" ? "the degradation monitor" : "an administrator"} - needs fresh validation and approval`);
  if (current && (current.evidenceStatus === "FAILED" || current.evidenceStatus === "UNDER_REVIEW")) {
    return decide("FAILED", current.evidenceStatus === "UNDER_REVIEW" ? "Forward paper trading failed its checks" : "Historical evidence failed (loses money after costs)");
  }
  if (current?.evidenceStatus === "DEGRADED") return decide("SUSPENDED", "Recent forward results degraded - suspended until re-validated and re-approved");
  if (!input.enabled) return decide("RESEARCH", "Research only - not enabled for production");
  if (!current) return decide("BACKTESTING", v ? `Validated as v${v.strategyVersion}; v${input.strategyVersion} needs its own validation` : "No strict validation of this strategy yet");
  if (current.evidenceStatus === "VALIDATED") {
    if (!input.requireApproval) return decide("ACTIVE", "Historical and forward evidence passed");
    if (promotion?.toState === "ACTIVE") return decide("ACTIVE", "Validated and approved by an administrator");
    return decide("VALIDATED", "Historical and forward evidence passed - awaiting administrator approval");
  }
  if (historicalPassed(current.checks)) {
    return input.forwardTrades > 0
      ? decide("PAPER_TESTING", `Historical checks passed - forward paper trading (${input.forwardTrades} evaluated so far)`)
      : decide("HISTORICAL_PASSED", "Historical checks passed - forward paper trading starts with the next qualifying setup");
  }
  const unmet = (Array.isArray(current.checks) ? current.checks : []).filter((c) => c.mandatory && c.key !== "paper" && c.passed !== true).map((c) => c.label);
  return decide("BACKTESTING", unmet.length ? `Historical evidence incomplete: ${unmet.slice(0, 3).join(", ")}` : "Historical evidence incomplete");
}

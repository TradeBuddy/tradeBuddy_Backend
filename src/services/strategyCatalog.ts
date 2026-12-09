import type { RiskLevel } from "@prisma/client";
import type { StrategyType } from "../models/strategy.model.js";

/**
 * One place that knows what each strategy *is* - previously its label and
 * risk tier were copied into strategy.service, radar.service and
 * scoring.service separately.
 */
export interface StrategyProfile {
  label: string;
  /** Personalization tier (user riskLevel / maxRisk matching). */
  riskTier: RiskLevel;
  /** Net short volatility (short vega): wants premium rich vs realized movement. */
  shortVolatility: boolean;
  /** Theoretically unlimited loss on at least one side (a short call not covered by a long call). */
  unlimitedRisk: boolean;
  /**
   * How the maximum loss is bounded (V2.3 OPT-02 classification): DEFINED - small and known at entry; LARGE_DEFINED -
   * finite but only bounded by the underlying reaching zero (net short puts, e.g. a 1:2 put ratio spread loses most at
   * S = 0); UNLIMITED - grows without limit as the underlying rises. Gates use `poorlyBounded` so LARGE_DEFINED keeps
   * the same restrictions as UNLIMITED; only the label changes.
   */
  maxLossClass: "DEFINED" | "LARGE_DEFINED" | "UNLIMITED";
  /** Needs a second (later) expiry's chain. */
  needsBackMonth: boolean;
  /** Built on shares the user already holds (covered call, protective put, collar). */
  requiresHolding: boolean;
  /** Only offered when the risk engine has confirmed margin/exposure for this user (Part 31). */
  requiresRiskApproval: boolean;
}

const profile = (label: string, riskTier: RiskLevel, flags: Partial<Omit<StrategyProfile, "label" | "riskTier">> = {}): StrategyProfile => ({
  label,
  riskTier,
  shortVolatility: false,
  unlimitedRisk: false,
  needsBackMonth: false,
  requiresHolding: false,
  requiresRiskApproval: false,
  ...flags,
  maxLossClass: flags.maxLossClass ?? (flags.unlimitedRisk ? "UNLIMITED" : "DEFINED"),
});

/** Unlimited or only bounded by the underlying going to zero - never auto-recommended, needs risk approval and an unlimited-risk permission. */
export function poorlyBounded(p: Pick<StrategyProfile, "maxLossClass">): boolean {
  return p.maxLossClass !== "DEFINED";
}

/** Plain words for the loss bound, for reasons and labels. */
export function maxLossLabel(p: Pick<StrategyProfile, "maxLossClass">): string {
  return p.maxLossClass === "UNLIMITED" ? "unlimited risk" : p.maxLossClass === "LARGE_DEFINED" ? "a large loss if the underlying collapses" : "defined risk";
}

export const STRATEGY_CATALOG: Record<StrategyType, StrategyProfile> = {
  LONG_CALL: profile("Long Call", "AGGRESSIVE"),
  LONG_PUT: profile("Long Put", "AGGRESSIVE"),
  BULL_CALL_SPREAD: profile("Bull Call Spread", "MODERATE"),
  BEAR_PUT_SPREAD: profile("Bear Put Spread", "MODERATE"),
  BULL_PUT_SPREAD: profile("Bull Put Spread", "MODERATE", { shortVolatility: true }),
  BEAR_CALL_SPREAD: profile("Bear Call Spread", "MODERATE", { shortVolatility: true }),
  LONG_STRADDLE: profile("Long Straddle", "AGGRESSIVE"),
  LONG_STRANGLE: profile("Long Strangle", "AGGRESSIVE"),
  SHORT_STRADDLE: profile("Short Straddle", "AGGRESSIVE", { shortVolatility: true, unlimitedRisk: true, requiresRiskApproval: true }),
  SHORT_STRANGLE: profile("Short Strangle", "AGGRESSIVE", { shortVolatility: true, unlimitedRisk: true, requiresRiskApproval: true }),
  IRON_CONDOR: profile("Iron Condor", "CONSERVATIVE", { shortVolatility: true }),
  IRON_BUTTERFLY: profile("Iron Butterfly", "MODERATE", { shortVolatility: true }),
  BUTTERFLY: profile("Call Butterfly", "CONSERVATIVE", { shortVolatility: true }),
  PUT_BUTTERFLY: profile("Put Butterfly", "CONSERVATIVE", { shortVolatility: true }),
  CALENDAR_SPREAD: profile("Calendar Spread", "MODERATE", { needsBackMonth: true }),
  DIAGONAL_SPREAD: profile("Diagonal Spread", "MODERATE", { needsBackMonth: true }),
  CALL_RATIO_SPREAD: profile("Call Ratio Spread (1:2)", "AGGRESSIVE", { shortVolatility: true, unlimitedRisk: true, requiresRiskApproval: true }),
  // 1 long put + 2 short lower puts: the extra short put loses most at S = 0 - finite (2 x lower strike - higher strike +/- premium
  // per unit), not unlimited. V2.3 corrects the label; the restrictions stay those of an unlimited-risk structure.
  PUT_RATIO_SPREAD: profile("Put Ratio Spread (1:2)", "AGGRESSIVE", { shortVolatility: true, maxLossClass: "LARGE_DEFINED", requiresRiskApproval: true }),
  CALL_BACKSPREAD: profile("Call Backspread (1:2)", "AGGRESSIVE"),
  PUT_BACKSPREAD: profile("Put Backspread (1:2)", "AGGRESSIVE"),
  COVERED_CALL: profile("Covered Call", "CONSERVATIVE", { shortVolatility: true, requiresHolding: true }),
  PROTECTIVE_PUT: profile("Protective Put", "CONSERVATIVE", { requiresHolding: true }),
  COLLAR: profile("Collar", "CONSERVATIVE", { requiresHolding: true }),
};

export const STRATEGY_LABELS: Record<StrategyType, string> = Object.fromEntries(
  Object.entries(STRATEGY_CATALOG).map(([strategy, value]) => [strategy, value.label])
) as Record<StrategyType, string>;

export function isShortVolatility(strategy: StrategyType): boolean {
  return STRATEGY_CATALOG[strategy].shortVolatility;
}

/** Directional lean of a strategy's P&L - used to reconcile it with the prediction. */
export function strategyBias(strategy: StrategyType): "UP" | "DOWN" | "NEUTRAL" | "VOLATILITY" | "HEDGE" {
  switch (strategy) {
    case "LONG_CALL":
    case "BULL_CALL_SPREAD":
    case "BULL_PUT_SPREAD":
    case "CALL_BACKSPREAD":
    case "CALL_RATIO_SPREAD":
      return "UP";
    case "LONG_PUT":
    case "BEAR_PUT_SPREAD":
    case "BEAR_CALL_SPREAD":
    case "PUT_BACKSPREAD":
    case "PUT_RATIO_SPREAD":
      return "DOWN";
    // Overlays on shares already held - they manage an existing position's
    // risk rather than express a fresh directional view.
    case "COVERED_CALL":
    case "PROTECTIVE_PUT":
    case "COLLAR":
      return "HEDGE";
    case "LONG_STRADDLE":
    case "LONG_STRANGLE":
      return "VOLATILITY";
    default:
      return "NEUTRAL";
  }
}

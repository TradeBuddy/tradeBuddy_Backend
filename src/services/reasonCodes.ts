/**
 * Standardized reason codes (rulebook §§33, 66). Every rejected strategy and
 * every NO-TRADE answer carries one, so behaviour can be counted, debugged
 * and explained consistently - the free-text reason stays for the user.
 */
export const REASON_CODES = [
  "DATA_STALE",
  "DATA_CONFLICT",
  "MISSING_DATA",
  "MARKET_UNSTABLE",
  "FAILED_BREAKOUT",
  "GAP_UNRESOLVED",
  "NO_DIRECTIONAL_EDGE",
  "NO_RANGE_EDGE",
  "RANGE_UNSTABLE",
  "SHORT_STRIKES_INSIDE_RANGE",
  "SUPPORT_TOO_CLOSE",
  "RESISTANCE_TOO_CLOSE",
  "TARGET_BLOCKED",
  "TARGET_TOO_FAR",
  "IV_TOO_HIGH",
  "IV_TOO_LOW",
  "EXPECTED_MOVE_MISMATCH",
  "PREMIUM_TOO_EXPENSIVE",
  "PREMIUM_TOO_LOW",
  "EXPECTED_EDGE_BELOW_COSTS",
  "NO_VOL_EXPANSION_EVIDENCE",
  "PROFIT_ZONE_TOO_NARROW",
  "EVENT_RISK",
  "LIQUIDITY_FAILURE",
  "SPREAD_TOO_WIDE",
  "INSUFFICIENT_DEPTH",
  "MAX_LOSS_TOO_HIGH",
  "RISK_REWARD_TOO_LOW",
  "BREAKEVEN_TOO_FAR",
  "THETA_TOO_HIGH",
  "GAMMA_RISK_TOO_HIGH",
  "PORTFOLIO_RISK",
  "RISK_BUDGET_EXCEEDED",
  "INSUFFICIENT_HISTORY",
  "HISTORICAL_EDGE_NEGATIVE",
  "MODEL_UNCERTAINTY",
  "EXPIRY_RISK",
  "ENTRY_MOVED",
  "OPPORTUNITY_EXPIRED",
  "CONTRACT_UNAVAILABLE",
  "STRATEGY_DISABLED",
  "USER_PREFERENCE",
  "SESSION_CLOSED",
  "NO_STRATEGY_PASSES",
  "RESTRICTED_STRATEGY",
  "LOW_CONFIDENCE",
  "INSUFFICIENT_CAPITAL",
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];

/**
 * Final decision states (§65). Opportunities use NO_TRADE..QUALIFIED;
 * the radar lifecycle and tracked trades use the rest.
 */
export type RecommendationState =
  | "NO_TRADE"
  | "WATCH"
  | "WAIT_CONFIRMATION"
  | "QUALIFIED"
  | "ACTIVE"
  | "STRENGTHENING"
  | "WEAKENING"
  | "INVALIDATED"
  | "EXIT"
  | "EXPIRED"
  | "RECALCULATE";

/** Qualitative confidence (§57) - model agreement, never presented as a probability. */
export type ConfidenceLevel = "HIGH" | "MEDIUM" | "LOW";

export const levelFrom = (value: number | null | undefined, high: number, medium: number): ConfidenceLevel =>
  value === null || value === undefined ? "LOW" : value >= high ? "HIGH" : value >= medium ? "MEDIUM" : "LOW";

/** Maps the radar lifecycle onto the rulebook's states. */
export function lifecycleToState(status: string): RecommendationState {
  switch (status) {
    case "READY":
      return "QUALIFIED";
    case "WATCH":
    case "EMERGING":
      return "WATCH";
    case "WEAKENING":
    case "DECAYING":
      return "WEAKENING";
    case "PAUSED":
      return "RECALCULATE";
    case "INVALIDATED":
      return "INVALIDATED";
    case "EXPIRED":
    case "STALE":
      return "EXPIRED";
    default:
      return "WATCH";
  }
}

type Category =
  | "CONFIG" | "PREFERENCE" | "SAFE_MODE" | "RISK" | "EVENT" | "DIRECTION_CONFLICT" | "LIQUIDITY" | "CONTRACT_UNAVAILABLE"
  | "EXPECTED_MOVE" | "COSTS" | "DATA" | "MARKET_STRUCTURE" | "VOLATILITY" | "EXPIRY" | "HISTORY";

/** The display category a code belongs to. */
export function categoryForCode(code: ReasonCode): Category {
  switch (code) {
    case "EVENT_RISK":
      return "EVENT";
    case "LIQUIDITY_FAILURE":
    case "SPREAD_TOO_WIDE":
    case "INSUFFICIENT_DEPTH":
      return "LIQUIDITY";
    case "MAX_LOSS_TOO_HIGH":
    case "PORTFOLIO_RISK":
    case "RISK_BUDGET_EXCEEDED":
    case "RISK_REWARD_TOO_LOW":
    case "RESTRICTED_STRATEGY":
    case "INSUFFICIENT_CAPITAL":
      return "RISK";
    case "NO_DIRECTIONAL_EDGE":
      return "DIRECTION_CONFLICT";
    case "BREAKEVEN_TOO_FAR":
    case "EXPECTED_MOVE_MISMATCH":
    case "TARGET_TOO_FAR":
    case "PROFIT_ZONE_TOO_NARROW":
      return "EXPECTED_MOVE";
    case "PREMIUM_TOO_LOW":
    case "EXPECTED_EDGE_BELOW_COSTS":
      return "COSTS";
    case "CONTRACT_UNAVAILABLE":
      return "CONTRACT_UNAVAILABLE";
    case "STRATEGY_DISABLED":
      return "CONFIG";
    case "USER_PREFERENCE":
      return "PREFERENCE";
    case "MODEL_UNCERTAINTY":
      return "SAFE_MODE";
    case "LOW_CONFIDENCE":
      return "DIRECTION_CONFLICT";
    case "IV_TOO_HIGH":
    case "IV_TOO_LOW":
    case "THETA_TOO_HIGH":
    case "PREMIUM_TOO_EXPENSIVE":
    case "NO_VOL_EXPANSION_EVIDENCE":
      return "VOLATILITY";
    case "EXPIRY_RISK":
    case "GAMMA_RISK_TOO_HIGH":
      return "EXPIRY";
    case "HISTORICAL_EDGE_NEGATIVE":
    case "INSUFFICIENT_HISTORY":
      return "HISTORY";
    case "DATA_STALE":
    case "DATA_CONFLICT":
    case "MISSING_DATA":
      return "DATA";
    default:
      return "MARKET_STRUCTURE";
  }
}

/**
 * The other strike / expiry choices a rejected strategy also tried, by reason - appended to the reported rejection
 * (the candidate that got furthest). Without it "Short put 23000 is not safely below support 22443.5" read as if the
 * below-support strikes were never tried, when they had failed earlier (e.g. too little premium left after costs).
 * Empty when nothing else was tried. Pure.
 */
export function otherRejectionsNote(counts: ReadonlyMap<ReasonCode, number>, reported: ReasonCode | undefined): string {
  const others = [...counts]
    .map(([code, n]): [ReasonCode, number] => [code, code === reported ? n - 1 : n])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const total = others.reduce((sum, [, n]) => sum + n, 0);
  if (total === 0) return "";
  const parts = others.slice(0, 3).map(([code, n]) => `${n} ${code.toLowerCase().replace(/_/g, " ")}`);
  return ` (also tried ${total} other strike/expiry choice${total === 1 ? "" : "s"}: ${parts.join(", ")}${others.length > 3 ? ", ..." : ""})`;
}

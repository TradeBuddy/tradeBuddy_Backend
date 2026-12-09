import type { StrategyType } from "../models/strategy.model.js";
import { STRATEGY_CATALOG, poorlyBounded } from "./strategyCatalog.js";
import type { ReasonCode, RecommendationState } from "./reasonCodes.js";

/**
 * Radar output contract (Radar spec §§5, 9, 16, 21, 22): the user-facing
 * status vocabulary, restricted strategies, position sizing, entry trigger
 * and forbidden-language guard. Pure functions - strategy.service and the
 * explanation layer call into these.
 */

export type RadarStatus = "READY" | "WAIT_FOR_TRIGGER" | "WATCHLIST" | "NO_TRADE" | "DATA_INVALID" | "RESTRICTED_STRATEGY";

/**
 * §5 - never auto-recommended: naked short straddle/strangle and ratio
 * spreads (a theoretically unlimited or poorly bounded loss side). Each maps
 * to the defined-risk structure that expresses the same view.
 */
const DEFINED_RISK_ALTERNATIVE: Partial<Record<StrategyType, StrategyType>> = {
  SHORT_STRADDLE: "IRON_BUTTERFLY",
  SHORT_STRANGLE: "IRON_CONDOR",
  CALL_RATIO_SPREAD: "BULL_CALL_SPREAD",
  PUT_RATIO_SPREAD: "BEAR_PUT_SPREAD",
};

/** Why `strategy` may not be auto-recommended, or null when it may. Overlays on held shares are bounded by the holding. */
export function restrictionFor(strategy: StrategyType): { reason: string; alternative: StrategyType | null } | null {
  const profile = STRATEGY_CATALOG[strategy];
  if (!poorlyBounded(profile) || profile.requiresHolding) return null;
  const alternative = DEFINED_RISK_ALTERNATIVE[strategy] ?? null;
  const instead = alternative ? ` - use the defined-risk ${STRATEGY_CATALOG[alternative].label} instead` : "";
  const kind = profile.maxLossClass === "LARGE_DEFINED" ? "Large-loss structure (loss bounded only by the underlying reaching zero)" : "Unlimited-loss structure";
  return { reason: `${kind}, never auto-recommended${instead}`, alternative };
}

const DATA_CODES: ReadonlySet<ReasonCode> = new Set(["DATA_STALE", "DATA_CONFLICT", "MISSING_DATA"]);

/** §21 status for one opportunity. */
export function opportunityRadarStatus(state: RecommendationState | undefined): RadarStatus {
  switch (state) {
    case "QUALIFIED":
      return "READY";
    case "WAIT_CONFIRMATION":
      return "WAIT_FOR_TRIGGER";
    case "NO_TRADE":
      return "NO_TRADE";
    default:
      return "WATCHLIST";
  }
}

/**
 * §21 status for a whole evaluation. With a qualifying setup, it's that
 * setup's status. Without one: bad data is DATA_INVALID (never a "no
 * edge" verdict on data we can't trust); a view only a restricted
 * structure could express is RESTRICTED_STRATEGY; otherwise NO_TRADE.
 */
export function radarStatusFor(input: { topState: RecommendationState | undefined; finalState: RecommendationState; codes: ReasonCode[]; rejectedCodes: ReasonCode[] }): RadarStatus {
  if (input.topState) return opportunityRadarStatus(input.topState);
  if (input.codes.some((code) => DATA_CODES.has(code))) return "DATA_INVALID";
  if (input.finalState === "WAIT_CONFIRMATION") return "WAIT_FOR_TRIGGER";
  if (input.finalState === "RECALCULATE") return "WATCHLIST";
  if (input.rejectedCodes.length > 0 && input.rejectedCodes.includes("RESTRICTED_STRATEGY") && input.rejectedCodes.every((code) => code === "RESTRICTED_STRATEGY" || code === "USER_PREFERENCE" || code === "STRATEGY_DISABLED")) {
    return "RESTRICTED_STRATEGY";
  }
  return "NO_TRADE";
}

export interface PositionSizingDto {
  /** Worst-case loss of one lot after costs (₹). Null = not bounded - never sized. */
  riskPerLot: number | null;
  /** Loss allowed on this trade (₹): the risk-level limit, reduced to capital x max-risk % when capital is known. */
  riskBudget: number;
  /** floor(riskBudget / riskPerLot), further capped by capital. 0 = don't trade. */
  maxLots: number;
  /** Capital blocked per lot: margin for credit/short structures, net debit otherwise (₹). */
  capitalPerLot: number | null;
  capitalRequiredAtMaxLots: number | null;
  /** Which constraint set maxLots. */
  limitedBy: "RISK" | "CAPITAL" | "UNSIZEABLE";
  /** Always states the basis, so a lot count is never shown without its risk. */
  basis: string;
}

const usable = (value: number | null | undefined): value is number => value !== null && value !== undefined && Number.isFinite(value) && value > 0;

/**
 * §9 - lots from risk, never a fixed count: risk budget / risk per lot,
 * where the budget is the risk-level limit or, when the user gave their
 * capital, capital x max-risk-% if smaller; then capped so margin/debit
 * never exceeds that capital. Portfolio, sector and daily budgets are
 * enforced separately (portfolioRisk / riskBudget).
 */
/**
 * V2.2 s13 capital-based options risk by risk profile (% of account capital). Initial research settings, not
 * guaranteed-safe limits. Per-trade and daily are enforced as an extra cap (never a loosening): the effective per-trade
 * percent is min(the user's own maxRiskPerTradePercent, the profile's), and the result still stays inside the fixed
 * risk-level rupee limit. Weekly is reported only - the options book has no realised weekly-loss tracker yet.
 */
export const OPTIONS_CAPITAL_RISK_PROFILES = {
  CONSERVATIVE: { perTradePct: 0.25, dailyPct: 0.5, weeklyPct: 1.5 },
  MODERATE: { perTradePct: 0.5, dailyPct: 1.0, weeklyPct: 2.5 },
  AGGRESSIVE: { perTradePct: 0.75, dailyPct: 1.5, weeklyPct: 3.0 },
} as const;

/** The profile row for a risk level (unknown/missing -> MODERATE, as perTradeLossLimit does). */
export function capitalRiskProfile(riskLevel: string | null | undefined) {
  return riskLevel === "CONSERVATIVE" || riskLevel === "AGGRESSIVE" ? OPTIONS_CAPITAL_RISK_PROFILES[riskLevel] : OPTIONS_CAPITAL_RISK_PROFILES.MODERATE;
}

/** Rupee limits for a capital and risk level; null when capital is unknown (the fixed rupee limits then apply alone). */
export function capitalRiskLimits(riskLevel: string | null | undefined, accountCapital: number | null | undefined): { perTrade: number; daily: number; weekly: number } | null {
  if (!usable(accountCapital)) return null;
  const p = capitalRiskProfile(riskLevel);
  return { perTrade: (accountCapital * p.perTradePct) / 100, daily: (accountCapital * p.dailyPct) / 100, weekly: (accountCapital * p.weeklyPct) / 100 };
}

export function positionSizingFor(input: {
  riskPerLot: number | null | undefined;
  capitalPerLot: number | null | undefined;
  riskBudget: number;
  accountCapital?: number | null;
  maxRiskPerTradePercent?: number | null;
  /** V2.2 s13: caps the per-trade percent at the profile's (stricter only). Omitted = no profile cap (legacy callers). */
  riskLevel?: string | null;
}): PositionSizingDto {
  const riskPerLot = usable(input.riskPerLot) ? input.riskPerLot : null;
  const capitalPerLot = input.capitalPerLot !== null && input.capitalPerLot !== undefined && Number.isFinite(input.capitalPerLot) ? Math.max(0, input.capitalPerLot) : null;
  const capital = usable(input.accountCapital) ? input.accountCapital : null;
  const userPct = usable(input.maxRiskPerTradePercent) ? input.maxRiskPerTradePercent : 1;
  const pct = input.riskLevel !== undefined ? Math.min(userPct, capitalRiskProfile(input.riskLevel).perTradePct) : userPct;
  const levelBudget = usable(input.riskBudget) ? input.riskBudget : 0;
  const riskBudget = capital !== null ? Math.min(levelBudget, (capital * pct) / 100) : levelBudget;

  const lotsByRisk = riskPerLot ? Math.floor(riskBudget / riskPerLot) : 0;
  const lotsByCapital = capital !== null && capitalPerLot ? Math.floor(capital / capitalPerLot) : Infinity;
  const maxLots = Math.max(0, Math.min(lotsByRisk, lotsByCapital));
  const limitedBy = !riskPerLot ? "UNSIZEABLE" : lotsByCapital < lotsByRisk ? "CAPITAL" : "RISK";

  const budgetText = capital !== null ? `₹${Math.round(riskBudget)} per-trade risk (${pct}% of ₹${Math.round(capital)} capital, within your risk-level limit)` : `a ₹${Math.round(riskBudget)} per-trade risk limit`;
  return {
    riskPerLot,
    riskBudget: Math.round(riskBudget),
    maxLots,
    capitalPerLot,
    capitalRequiredAtMaxLots: capitalPerLot !== null ? Math.round(capitalPerLot * maxLots) : null,
    limitedBy,
    basis: !riskPerLot
      ? "Loss is not bounded or unknown - no position size can be established."
      : maxLots === 0 && capital !== null
        ? limitedBy === "CAPITAL"
          ? `INSUFFICIENT CAPITAL: margin required for one lot exceeds ₹${Math.round(capital)} available capital. The stop is not tightened to fit the account.`
          : `INSUFFICIENT CAPITAL: one lot risks ₹${Math.round(riskPerLot)}, more than ${budgetText}. The stop is not tightened to fit the account.`
        : `Max loss ₹${Math.round(riskPerLot)} per lot against ${budgetText}${limitedBy === "CAPITAL" ? "; capped by the capital available for margin" : ""}. Portfolio, sector and daily budgets are checked separately.`,
  };
}

export type SetupRole = "PRIMARY_SETUP" | "ALTERNATIVE_SETUP";

const ACTIONABILITY: Record<string, number> = { QUALIFIED: 0, WAIT_CONFIRMATION: 1, WATCH: 2 };

/**
 * §15 - one PRIMARY_SETUP per underlying, the rest ALTERNATIVE_SETUP. The
 * list is already ranked by expected edge per unit of risk after costs
 * (opportunityRanking.ts); the primary is the most actionable setup, ties
 * going to that ranking - objective, never a hard-coded preference.
 */
export function assignSetupRoles<T extends { recommendationState?: RecommendationState; setupRole?: SetupRole }>(ranked: T[]): T[] {
  let primary: T | null = null;
  for (const opp of ranked) {
    const rank = (item: T) => ACTIONABILITY[item.recommendationState ?? ""] ?? 3;
    if (!primary || rank(opp) < rank(primary)) primary = opp;
  }
  for (const opp of ranked) opp.setupRole = opp === primary ? "PRIMARY_SETUP" : "ALTERNATIVE_SETUP";
  return ranked;
}

/** §16 - what must happen before entering. Never "enter now" unless every condition is met. */
export function entryTriggerFor(input: { state: RecommendationState; heldBack: string[]; score: number; readyCutoff: number; validUntil: string }): string {
  if (input.state === "QUALIFIED") {
    return `Conditions met - enter only at or better than the quoted executable leg prices, before ${istClock(input.validUntil)} IST; re-check if prices have moved.`;
  }
  if (input.heldBack.length > 0) return `WAIT - do not enter until: ${input.heldBack.join("; ")}.`;
  return `WAIT - setup score ${Math.round(input.score)} is below the READY bar (${input.readyCutoff}); enter only if it qualifies on a later scan.`;
}

/** §22 - phrases that promise an outcome. `negatable` claims are fine when directly negated ("profit is not guaranteed"). */
const FORBIDDEN_CLAIMS: Array<{ pattern: RegExp; negatable: boolean }> = [
  { pattern: /\bguarantee(d|s)?\b/i, negatable: true },
  { pattern: /\brisk[- ]?free\b/i, negatable: true },
  { pattern: /\bsafe (profit|bet|trade|returns?|money)\b/i, negatable: true },
  { pattern: /\bsure[- ]?shot\b/i, negatable: true },
  { pattern: /\b100\s*%\s*(accura|win|success|profit|sure|certain|safe)/i, negatable: true },
  { pattern: /\b(assured|certain|definite|confirmed) (profits?|returns?|gains?|wins?|income)\b/i, negatable: true },
  { pattern: /\b(zero|no)[- ]risk\b(?!-)/i, negatable: false },
  { pattern: /\b(will not|won't|cannot|can't|can not|never|can never|will never|won't ever) (ever )?lose\b/i, negatable: false },
  { pattern: /\bcan(not|'t| not) go wrong\b/i, negatable: false },
];

/**
 * A negation that directly governs the claim ("not guaranteed", "no
 * guarantee", "is not a guaranteed", "nothing is guaranteed") - only
 * filler words may sit between, and no punctuation, so "no doubt,
 * guaranteed profit" is still a claim.
 */
const NEGATION_BEFORE = /\b(no|not|never|nothing|isn't|aren't|without)\s+((a|an|any|is|are|be|been|being|ever)\s+){0,2}$/i;

function makesForbiddenClaim(rawSentence: string): boolean {
  // LLMs emit typographic apostrophes/hyphens - normalize before matching.
  const sentence = rawSentence.replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u2010-\u2014]/g, "-");
  return FORBIDDEN_CLAIMS.some(({ pattern, negatable }) => {
    const match = pattern.exec(sentence);
    if (!match) return false;
    return !(negatable && NEGATION_BEFORE.test(sentence.slice(0, match.index)));
  });
}

const DISCLAIMER = "Options trading carries risk; no outcome is guaranteed and the maximum loss shown can occur.";

/**
 * Removes any sentence that promises an outcome (the LLM is told not to,
 * but its output is not trusted) and appends the standard risk line when
 * anything was removed.
 */
export function enforceSafeLanguage(text: string): string {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((sentence) => !makesForbiddenClaim(sentence));
  if (kept.length === sentences.length) return text;
  return [...kept, DISCLAIMER].join(" ").trim();
}

/**
 * Overall §21 status once the cash-equity check (§4) has run on a NO_TRADE
 * answer. Only an actionable cash LONG can lift it. A restricted cash SHORT
 * never turns it into RESTRICTED_STRATEGY: the defined-risk structures
 * expressing the same view were evaluated and failed on their own merits
 * (IV, levels, margin), so the honest answer stays NO_TRADE.
 */
export function overallStatusWithEquity(optionStatus: RadarStatus | undefined, equity: { strategy: string; status: RadarStatus } | null | undefined): RadarStatus | undefined {
  if (optionStatus !== "NO_TRADE" || !equity || equity.strategy !== "CASH_EQUITY_LONG") return optionStatus;
  return equity.status === "READY" || equity.status === "WAIT_FOR_TRIGGER" || equity.status === "WATCHLIST" ? equity.status : optionStatus;
}

/** "13:19" in IST, for times shown inside sentences (never a raw ISO timestamp). */
function istClock(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const ist = new Date(ms + 5.5 * 3_600_000);
  return `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
}

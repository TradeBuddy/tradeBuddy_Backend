import { env } from "../config/env.js";
import { istDateKey } from "../utils/marketHours.js";
import { strategyBias } from "./strategyCatalog.js";
import type { StrategyType } from "../models/strategy.model.js";

/** Index underlyings move together (correlation ~0.8-0.95): one correlated group for budgeting (V2.3 VAL-05). */
export const CORRELATED_INDEX_GROUP = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX", "NIFTYNXT50"]);
export const correlatedGroupOf = (symbol: string) => (CORRELATED_INDEX_GROUP.has(symbol.toUpperCase()) ? "INDEX" : symbol.toUpperCase());

/** Directional lean of a strategy for concentration budgeting; null = not directional. */
export function directionOf(strategy: string): "UP" | "DOWN" | null {
  try {
    const bias = strategyBias(strategy as StrategyType);
    return bias === "UP" || bias === "DOWN" ? bias : null;
  } catch {
    return null;
  }
}

/**
 * Risk budgets (rulebook §53) across the trades a user is actually in:
 * daily, per strategy, per expiry and per underlying - summed maximum loss.
 * A trade that would breach any of them is refused (NO NEW TRADE).
 */
export interface BudgetTrade {
  underlyingSymbol: string;
  strategy: string;
  expiry: string;
  maxLoss: number | null;
  openedAt: Date;
}

/** `limits.dailyMaxLoss` (V2.2 s13 capital-based daily limit) can only tighten the fixed daily limit, never loosen it. */
export function evaluateRiskBudget(open: BudgetTrade[], candidate: Omit<BudgetTrade, "openedAt">, now = new Date(), limits: { dailyMaxLoss?: number | null } = {}): string[] {
  const r = env.risk;
  // V2.3 VAL-05: an unknown / unlimited max loss used to count as Rs 0 against every budget. It now consumes a full
  // per-underlying budget (rollback: RISK_UNKNOWN_LOSS_AS_LIMIT=false).
  const loss = (trade: Pick<BudgetTrade, "maxLoss">) => trade.maxLoss ?? (r.unknownLossAsLimit ? r.maxUnderlyingLoss : 0);
  const add = loss(candidate);
  const sum = (filter: (trade: BudgetTrade) => boolean) => open.filter(filter).reduce((total, trade) => total + loss(trade), 0) + add;
  const today = istDateKey(now);
  const reasons: string[] = [];
  const check = (label: string, total: number, limit: number) => {
    if (total > limit) reasons.push(`${label} max loss would be ₹${Math.round(total)} (limit ₹${limit})`);
  };
  const daily = limits.dailyMaxLoss != null && Number.isFinite(limits.dailyMaxLoss) && limits.dailyMaxLoss >= 0 ? Math.min(r.dailyMaxLoss, Math.round(limits.dailyMaxLoss)) : r.dailyMaxLoss;
  check("Today's", sum((trade) => istDateKey(trade.openedAt) === today), daily);
  check(`${candidate.strategy} exposure`, sum((trade) => trade.strategy === candidate.strategy), r.maxStrategyLoss);
  check(`Expiry ${candidate.expiry.slice(0, 10)} exposure`, sum((trade) => trade.expiry.slice(0, 10) === candidate.expiry.slice(0, 10)), r.maxExpiryLoss);
  check(`${candidate.underlyingSymbol} exposure`, sum((trade) => trade.underlyingSymbol === candidate.underlyingSymbol), r.maxUnderlyingLoss);
  // V2.3 VAL-05: correlated positions (e.g. NIFTY + SENSEX) and same-direction positions share one budget each, so
  // they cannot each consume a full per-underlying budget independently.
  const group = correlatedGroupOf(candidate.underlyingSymbol);
  if (group !== candidate.underlyingSymbol.toUpperCase()) check(`Correlated ${group} group`, sum((trade) => correlatedGroupOf(trade.underlyingSymbol) === group), r.maxCorrelatedGroupLoss);
  const direction = directionOf(candidate.strategy);
  if (direction) check(`Directional ${direction === "UP" ? "bullish" : "bearish"}`, sum((trade) => directionOf(trade.strategy) === direction), r.maxDirectionalLoss);
  check("Whole-portfolio", sum(() => true), r.maxPortfolioLoss);
  return reasons;
}

import { env } from "../config/env.js";
import { istDateKey } from "../utils/marketHours.js";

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

export function evaluateRiskBudget(open: BudgetTrade[], candidate: Omit<BudgetTrade, "openedAt">, now = new Date()): string[] {
  const loss = (trade: Pick<BudgetTrade, "maxLoss">) => trade.maxLoss ?? 0;
  const add = loss(candidate);
  const sum = (filter: (trade: BudgetTrade) => boolean) => open.filter(filter).reduce((total, trade) => total + loss(trade), 0) + add;
  const today = istDateKey(now);
  const reasons: string[] = [];
  const r = env.risk;
  const check = (label: string, total: number, limit: number) => {
    if (total > limit) reasons.push(`${label} max loss would be ₹${Math.round(total)} (limit ₹${limit})`);
  };
  check("Today's", sum((trade) => istDateKey(trade.openedAt) === today), r.dailyMaxLoss);
  check(`${candidate.strategy} exposure`, sum((trade) => trade.strategy === candidate.strategy), r.maxStrategyLoss);
  check(`Expiry ${candidate.expiry.slice(0, 10)} exposure`, sum((trade) => trade.expiry.slice(0, 10) === candidate.expiry.slice(0, 10)), r.maxExpiryLoss);
  check(`${candidate.underlyingSymbol} exposure`, sum((trade) => trade.underlyingSymbol === candidate.underlyingSymbol), r.maxUnderlyingLoss);
  check("Whole-portfolio", sum(() => true), r.maxPortfolioLoss);
  return reasons;
}

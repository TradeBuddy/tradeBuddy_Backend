import { istDateKey } from "../../../utils/marketHours.js";
import { isNum, safeDiv } from "../calculations/core.js";
import { getMarketData } from "./futuresMarketData.service.js";
import { tradingDaysToExpiry } from "./futuresRadar.service.js";
import type { FuturesQuoteDto } from "../types/marketData.types.js";

/**
 * Rollover intelligence (spec §32-§33), behind FUTURES_ROLLOVER_ENABLED. Read-only analysis of the live
 * current/next contracts: rollover %, OI migration during the day, calendar spread and its annualised carry, trading
 * days to expiry and the expiry-stage policy. Nothing is rolled automatically.
 */

export type ExpiryStage = "NORMAL" | "MONITOR_ROLLOVER" | "COMPARE_CONTRACTS" | "RESTRICT_OVERNIGHT" | "EXPIRY_DAY" | "EXPIRED";

/** Spec §32 policy by trading days to expiry. */
export function expiryStage(tradingDays: number, expired = false): { stage: ExpiryStage; policy: string } {
  if (expired) return { stage: "EXPIRED", policy: "Expired - orders rejected" };
  if (tradingDays === 0) return { stage: "EXPIRY_DAY", policy: "Expiry day - no new entries; close or roll open positions" };
  if (tradingDays <= 2) return { stage: "RESTRICT_OVERNIGHT", policy: "1-2 trading days left - no new overnight positions" };
  if (tradingDays <= 5) return { stage: "COMPARE_CONTRACTS", policy: "3-5 trading days left - compare near and next month before entering" };
  if (tradingDays <= 10) return { stage: "MONITOR_ROLLOVER", policy: "6-10 trading days left - monitor rollover" };
  return { stage: "NORMAL", policy: "Normal evaluation" };
}

export interface RolloverRow {
  underlying: string;
  segment: "INDEX" | "STOCK";
  /** Index futures are cash settled; NSE stock futures are physically settled (delivery obligation at expiry). */
  settlement: "CASH" | "PHYSICAL";
  current: { tradingSymbol: string; expiry: string; ltp: number; oi: number | null } | null;
  next: { tradingSymbol: string; expiry: string; ltp: number; oi: number | null } | null;
  tradingDaysToExpiry: number | null;
  stage: ExpiryStage | null;
  policy: string | null;
  rolloverPct: number | null;
  /** Change in rollover % since the first observation today (percentage points) - OI migration. */
  rolloverChangeToday: number | null;
  calendarSpread: number | null;
  calendarSpreadPct: number | null;
  /** Calendar spread % annualised over the days between the two expiries - the cost of carrying a roll. */
  annualisedCarryPct: number | null;
  reminder: string | null;
}

const firstToday = new Map<string, { day: string; pct: number }>();

export function resetRolloverState(): void {
  firstToday.clear();
}

const brief = (q: FuturesQuoteDto | undefined) => (q ? { tradingSymbol: q.tradingSymbol, expiry: q.expiry, ltp: q.ltp, oi: q.oi } : null);

export async function getRollover(now = Date.now()): Promise<{ generatedAt: string; rows: RolloverRow[] }> {
  const data = await getMarketData({ contractMonths: ["CURRENT", "NEXT"] }, now);
  const today = istDateKey(new Date(now));
  const rows = data.underlyings.map((u): RolloverRow => {
    const current = u.contracts.find((c) => c.contractMonth === "CURRENT");
    const next = u.contracts.find((c) => c.contractMonth === "NEXT");
    const days = current ? tradingDaysToExpiry(current.expiry, now) : null;
    const stage = days === null ? null : expiryStage(days);
    let change: number | null = null;
    if (isNum(u.rolloverPct)) {
      const first = firstToday.get(u.underlying);
      if (!first || first.day !== today) firstToday.set(u.underlying, { day: today, pct: u.rolloverPct });
      else change = u.rolloverPct - first.pct;
    }
    const spreadPct = current ? safeDiv(u.calendarSpread, current.ltp) : null;
    const daysBetween = current && next ? (Date.parse(next.expiry) - Date.parse(current.expiry)) / 86_400_000 : null;
    const carry = spreadPct !== null && daysBetween ? (spreadPct * 100 * 365) / daysBetween : null;
    const reminder = stage && stage.stage !== "NORMAL" ? `${u.underlying} ${current?.expiry}: ${stage.policy}${u.segment === "STOCK" && days !== null && days <= 5 ? ". Stock futures are physically settled - hold to expiry means delivery." : ""}` : null;
    return {
      underlying: u.underlying,
      segment: u.segment,
      settlement: u.segment === "INDEX" ? "CASH" : "PHYSICAL",
      current: brief(current),
      next: brief(next),
      tradingDaysToExpiry: days,
      stage: stage?.stage ?? null,
      policy: stage?.policy ?? null,
      rolloverPct: u.rolloverPct,
      rolloverChangeToday: change,
      calendarSpread: u.calendarSpread,
      calendarSpreadPct: spreadPct === null ? null : spreadPct * 100,
      annualisedCarryPct: carry,
      reminder,
    };
  });
  return { generatedAt: new Date(now).toISOString(), rows };
}

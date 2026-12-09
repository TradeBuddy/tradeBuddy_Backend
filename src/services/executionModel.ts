import { chargeRuleOn } from "./chargeSchedule.js";

/**
 * Execution assumptions for research and live price estimates (Rulebook V2 sections 4 and 17; added 2026-12-09). Pure.
 *
 * Historical vendor data (TrueData) has no bid/ask, so a backtest must not pretend to know the spread: it is run under
 * named slippage scenarios, which are RESEARCH ASSUMPTIONS, not observed spreads. Live estimates use the real book:
 * BUY entry at the ask, SELL entry at the bid, a long exits at the bid and a short exits at the ask.
 */

export const SLIPPAGE_SCENARIOS = Object.freeze({ IDEAL: 0, LOW: 0.0025, MODERATE: 0.005, HIGH: 0.01, STRESS: 0.02 });
export type SlippageScenario = keyof typeof SLIPPAGE_SCENARIOS;

/** Historical fill from a reference price (e.g. the NEXT bar's open after the signal) under a slippage scenario. */
export function scenarioFill(reference: number, action: "BUY" | "SELL", scenario: SlippageScenario): number {
  const s = SLIPPAGE_SCENARIOS[scenario];
  return action === "BUY" ? reference * (1 + s) : reference * (1 - s);
}

/** Live executable price from the book; null when the side needed is missing (never falls back to LTP). */
export function executablePrice(book: { bid: number | null; ask: number | null }, action: "OPEN_LONG" | "OPEN_SHORT" | "CLOSE_LONG" | "CLOSE_SHORT"): number | null {
  const px = action === "OPEN_LONG" || action === "CLOSE_SHORT" ? book.ask : book.bid;
  return px != null && px > 0 ? px : null;
}

/**
 * One historical bar touched both the stop and the target and the order inside the bar is unknown: assume the STOP
 * filled first (conservative). Gap through a level fills at the bar open, not at the level. Pure.
 */
export function resolveBar(input: { side: "LONG" | "SHORT"; open: number; high: number; low: number; stop: number; target: number | null }): { exit: "STOP" | "TARGET" | null; price: number | null; ambiguous: boolean } {
  const { side, open, high, low, stop, target } = input;
  const stopHit = side === "LONG" ? low <= stop : high >= stop;
  const targetHit = target !== null && (side === "LONG" ? high >= target : low <= target);
  const stopPrice = side === "LONG" ? Math.min(open, stop) : Math.max(open, stop);
  if (stopHit) return { exit: "STOP", price: stopPrice, ambiguous: targetHit };
  if (targetHit) return { exit: "TARGET", price: side === "LONG" ? Math.max(open, target!) : Math.min(open, target!), ambiguous: false };
  return { exit: null, price: null, ambiguous: false };
}

/**
 * Securities Transaction Tax on the SELL side of NSE/BSE derivatives, by trade date, from the dated schedule
 * (chargeSchedule.ts): options on premium 0.05% -> 0.0625% (1 Apr 2023) -> 0.1% (1 Oct 2024) -> 0.15% (1 Apr 2026);
 * futures 0.01% -> 0.0125% -> 0.02% -> 0.05% on the same dates. V2.3 DATA-04: the 1 Apr 2026 revision was missing
 * before 2026-12-09, so dated backtests after that day understated STT.
 */
export function sttSellPercent(kind: "OPTION" | "FUTURE", tradeDate: string): number {
  const hit = chargeRuleOn("STT_SELL", kind, "NSE", tradeDate);
  if (hit.value === null) throw new Error(`No STT rule for ${kind} on ${tradeDate}`);
  return hit.value;
}

/**
 * Date- and exchange-aware transaction charge lookup for backtesting across historical schedules.
 * `exchange` differentiates NSE vs BSE fee schedules (configured BSE override when provided; falls back to documented baseline).
 */
export function derivativeChargeRates(input: {
  kind: "OPTION" | "FUTURE";
  tradeDate: string;
  exchange?: string | null;
  base: { brokeragePerOrder: number; exchangeTxnPercent: number; sebiFeePercent: number; stampDutyBuyPercent: number; gstPercent: number };
  bseExchangeTxnPercent?: number;
}) {
  const isBse = Boolean(input.exchange && input.exchange.toUpperCase().startsWith("BSE"));
  const exchangeTxnPercent = isBse && typeof input.bseExchangeTxnPercent === "number" ? input.bseExchangeTxnPercent : input.base.exchangeTxnPercent;
  return {
    ...input.base,
    sttSellPercent: sttSellPercent(input.kind, input.tradeDate),
    exchangeTxnPercent,
    exchangeFeeScheduleVerified: !isBse || typeof input.bseExchangeTxnPercent === "number",
  };
}

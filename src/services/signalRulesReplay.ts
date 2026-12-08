import { AUTO_SIGNAL_EVIDENCE } from "./autoSignals.service.js";
import { signalRuleBlock, type HiddenReason, type SignalQualityConfig } from "./signalQuality.js";

/**
 * Old rules vs new rules over past "What to buy now" signals (E3). Pure: the script (scripts/replaySignalRules.ts)
 * loads the candidates. Every candidate is a signal the OLD rules showed, with its outcome already known; the NEW
 * rules decide again using only what was known when the signal was shown (its side, reward : risk, the day's
 * scheduled events, its bid / ask) - no look-ahead. The thresholds are the configured ones; nothing is fitted here.
 */

export interface ReplayCandidate {
  id: string;
  symbol: string;
  experiment: "MIDDAY_MOMENTUM" | "GAP_FADE" | "INDICATOR";
  optionType: "CE" | "PE";
  date: string;
  /** IST minutes of the day the signal was shown / entered. */
  minutes: number;
  /** IST minutes until which it could still be bought (it is "on screen" until then, for the one-signal rule). */
  buyUntil: number;
  /** Net rupees for 1 lot after charges (the known outcome). */
  net: number;
  rewardRisk: number | null;
  bid: number | null;
  ask: number | null;
  /** An India HIGH-impact event inside that day's session (scheduled in advance - not look-ahead). */
  eventDay: { name: string; at: string } | null;
  /** The prediction engine's direction at the signal, when recorded; undefined = not recorded (A3 can't be replayed). */
  prediction?: string | null;
  period: string;
  /** IST minutes the trade closed (for the no-duplicate-bet rule: a trade is open until then). Known at any later time. */
  exitMinutes?: number;
  /** Prices and units for the cost model (optional). */
  entryPremium?: number;
  exitPremium?: number;
  qty?: number;
}

export type StrategyName = "Gap Fade call" | "Gap Fade put" | "Momentum call STRONG" | "Momentum call not STRONG" | "Momentum put" | "Indicator call" | "Indicator put";
/** The signal type of a candidate (momentum calls split by the STRONG verdict, reward : risk >= 2). Pure. */
export function strategyOf(c: Pick<ReplayCandidate, "experiment" | "optionType" | "rewardRisk">): StrategyName {
  if (c.experiment === "GAP_FADE") return c.optionType === "CE" ? "Gap Fade call" : "Gap Fade put";
  if (c.experiment === "INDICATOR") return c.optionType === "CE" ? "Indicator call" : "Indicator put";
  if (c.optionType === "PE") return "Momentum put";
  return verdictOf(c) === "STRONG" ? "Momentum call STRONG" : "Momentum call not STRONG";
}

/** The verdict the Radar would have shown (autoSignals.todayView). Pure. */
export function verdictOf(c: Pick<ReplayCandidate, "experiment" | "optionType" | "rewardRisk">): "STRONG" | "OK" | "WEAK" {
  if (c.experiment === "MIDDAY_MOMENTUM" && c.rewardRisk !== null) {
    if (c.rewardRisk >= 2) return "STRONG";
    if (c.optionType === "CE" && c.rewardRisk < 1.2) return "WEAK";
    return "OK";
  }
  if (c.experiment === "GAP_FADE") return c.optionType === "CE" ? "STRONG" : "OK";
  return "OK";
}

const TIER = { STRONG: 2, OK: 1, WEAK: 0 } as const;
/** The live ranking (autoSignals.rankSignals): verdict, then reward : risk, then the record. Pure. */
export function rankScore(c: Pick<ReplayCandidate, "experiment" | "optionType" | "rewardRisk">): number {
  const ev = AUTO_SIGNAL_EVIDENCE[c.experiment][c.optionType];
  return TIER[verdictOf(c)] * 1e7 + (c.rewardRisk ?? 0) * 1e4 + (ev.confidence === "HIGH" ? 5e3 : 0) + ev.avgNetPerTrade;
}

export interface ReplayDecision { kept: ReplayCandidate[]; hidden: Array<{ c: ReplayCandidate; code: HiddenReason }>; notReplayed: string[] }

/**
 * The NEW rules over the candidates, in time order. A1-A4 and B1 per signal (A3 only where the prediction at the time
 * was recorded); then A5: a signal is not shown while an already-shown one is still buyable and ranks at least as
 * high, and of signals shown in the same minute only the best stays. Pure.
 */
export function applyNewRules(candidates: ReplayCandidate[], cfg: SignalQualityConfig): ReplayDecision {
  const hidden: ReplayDecision["hidden"] = [];
  const notReplayed: string[] = [];
  const a3Known = candidates.some((c) => c.prediction !== undefined); // A3 runs only on signals whose reading was recorded
  if (cfg.indicatorRequiresPrediction && !a3Known) notReplayed.push("A3 (indicator needs the prediction engine to agree) - the prediction at signal time is not in this data");
  if (cfg.spreadGate && !candidates.some((c) => c.bid !== null && c.ask !== null)) notReplayed.push("B1 (spread gate) - no bid / ask at signal time in this data");
  const passed: ReplayCandidate[] = [];
  for (const c of candidates) {
    const ruleCfg = { ...cfg, indicatorRequiresPrediction: cfg.indicatorRequiresPrediction && c.prediction !== undefined };
    const block = signalRuleBlock({ symbol: c.symbol, experiment: c.experiment, optionType: c.optionType, verdict: verdictOf(c), rewardRisk: c.rewardRisk, bid: c.bid, ask: c.ask },
      { prediction: c.prediction ? { direction: c.prediction } : null, eventToday: c.eventDay }, ruleCfg);
    if (block) hidden.push({ c, code: block.code });
    else passed.push(c);
  }
  const kept: ReplayCandidate[] = [];
  const byTime = [...passed].sort((a, b) => a.date.localeCompare(b.date) || a.minutes - b.minutes || rankScore(b) - rankScore(a));
  for (const c of byTime) {
    const sameDay = kept.filter((k) => k.date === c.date && k.minutes <= c.minutes);
    if (cfg.oneSignalOnly && sameDay.some((k) => k.buyUntil > c.minutes && rankScore(k) >= rankScore(c))) { hidden.push({ c, code: "NOT_BEST_NOW" }); continue; }
    // No duplicate index bet: a same-direction signal on another index is still shown or still open.
    if (cfg.noDuplicateIndexBet && sameDay.some((k) => k.symbol !== c.symbol && k.optionType === c.optionType && Math.max(k.buyUntil, k.exitMinutes ?? k.buyUntil) > c.minutes)) {
      hidden.push({ c, code: "DUPLICATE_INDEX_BET" });
      continue;
    }
    kept.push(c);
  }
  return { kept, hidden, notReplayed };
}

export interface ReplayStats {
  trades: number; winPct: number | null; profitFactor: number | null; net: number; maxDrawdown: number;
  avgWin: number | null; avgLoss: number | null; worstLosingStreak: number;
  /** Fewer than 30 trades: low confidence. */
  lowConfidence: boolean;
}

/** Trades, win %, profit factor, net and the largest fall from a running high of cumulative net (time order). Pure. */
export function replayStats(trades: ReplayCandidate[]): ReplayStats {
  const sorted = [...trades].sort((a, b) => a.date.localeCompare(b.date) || a.minutes - b.minutes);
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.net; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  const wins = sorted.filter((t) => t.net > 0), losses = sorted.filter((t) => t.net < 0);
  const gl = -losses.reduce((s, t) => s + t.net, 0);
  let streak = 0, worst = 0;
  for (const t of sorted) { streak = t.net < 0 ? streak + 1 : 0; worst = Math.max(worst, streak); }
  const gw = wins.reduce((s, t) => s + t.net, 0);
  return {
    trades: sorted.length, winPct: sorted.length ? Math.round((1000 * wins.length) / sorted.length) / 10 : null,
    profitFactor: gl > 0 ? Math.round((gw / gl) * 100) / 100 : null, net: Math.round(cum), maxDrawdown: Math.round(dd),
    avgWin: wins.length ? Math.round(gw / wins.length) : null, avgLoss: losses.length ? -Math.round(gl / losses.length) : null,
    worstLosingStreak: worst, lowConfidence: sorted.length < 30,
  };
}

export interface ChargeRates { brokeragePerOrder: number; sttSellPercent: number; exchangeTxnPercent: number; sebiFeePercent: number; stampDutyBuyPercent: number; gstPercent: number }

/** Round-trip charges for a bought option at these prices (brokerage x 2, STT on the sell, exchange, SEBI, stamp, GST). Pure. */
export function optionRoundTripCharges(entry: number, exit: number, qty: number, r: ChargeRates): number {
  const buy = entry * qty, sell = exit * qty, brokerage = 2 * r.brokeragePerOrder;
  const exchange = ((buy + sell) * r.exchangeTxnPercent) / 100, sebi = ((buy + sell) * r.sebiFeePercent) / 100;
  return brokerage + exchange + sebi + (sell * r.sttSellPercent) / 100 + (buy * r.stampDutyBuyPercent) / 100 + ((brokerage + exchange + sebi) * r.gstPercent) / 100;
}

export interface CostInput { entry: number; exit: number; qty: number; entryBid?: number | null; entryAsk?: number | null; exitBid?: number | null; exitAsk?: number | null }
export interface CostResult { grossAtMid: number; slippage: number; charges: number; net: number }

/**
 * Net for 1 lot with realistic costs: buy at the mid + half the spread (or + `fallbackSlipPercent` of the premium when
 * no bid / ask), sell at the mid - half the spread (or - the same %), then full charges on the slipped prices. Pure.
 */
export function costedNet(t: CostInput, rates: ChargeRates, fallbackSlipPercent = 1): CostResult {
  const half = (bid?: number | null, ask?: number | null) => (bid != null && ask != null && ask >= bid && bid > 0 ? (ask - bid) / 2 : null);
  const inSlip = half(t.entryBid, t.entryAsk) ?? (t.entry * fallbackSlipPercent) / 100;
  const outSlip = half(t.exitBid, t.exitAsk) ?? (t.exit * fallbackSlipPercent) / 100;
  const buy = t.entry + inSlip, sell = Math.max(0, t.exit - outSlip);
  const charges = optionRoundTripCharges(buy, sell, t.qty, rates);
  return { grossAtMid: (t.exit - t.entry) * t.qty, slippage: (inSlip + Math.min(outSlip, t.exit)) * t.qty, charges, net: (sell - buy) * t.qty - charges };
}

export interface ExitRule { targetPercent: number | null; stopPercent: number | null; exitAtMinutes: number }
/** One bar of the option's price after entry: IST minutes at the bar's end and the option's high / low / close in it. */
export interface OptionBar { endMinutes: number; high: number; low: number; close: number }

/**
 * Exit of a bought option under a fixed rule: stop at entry x (1 - stop%), target at entry x (1 + target%), otherwise the
 * close of the bar ending at the time exit. When one bar touches both, the stop is assumed first (the cautious
 * reading). Bars must start after the entry. Pure.
 */
export function simulateExit(entry: number, bars: OptionBar[], rule: ExitRule): { exit: number; reason: "TARGET" | "STOP" | "TIME"; atMinutes: number } {
  const target = rule.targetPercent !== null ? entry * (1 + rule.targetPercent / 100) : Infinity;
  const stop = rule.stopPercent !== null ? entry * (1 - rule.stopPercent / 100) : -Infinity;
  let last = { exit: entry, reason: "TIME" as const, atMinutes: 0 };
  for (const b of bars) {
    if (b.endMinutes > rule.exitAtMinutes) break;
    if (b.low <= stop) return { exit: stop, reason: "STOP", atMinutes: b.endMinutes };
    if (b.high >= target) return { exit: target, reason: "TARGET", atMinutes: b.endMinutes };
    last = { exit: b.close, reason: "TIME", atMinutes: b.endMinutes };
  }
  return last;
}

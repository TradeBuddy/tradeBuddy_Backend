import { env } from "../config/env.js";
import { validationGateMode } from "./validationGate.js";

/**
 * Signal-quality rules (7 Dec 2026): show users only the signals our own research supports, and say plainly what a
 * trade costs. Nothing here promises profit - the aim is fewer weak or misleading signals and honest wording.
 *
 * Every rule reads its switch and thresholds from `env.signalQuality` (SQ_* variables) and is a pure function of its
 * inputs, so the rules are unit-tested at their boundaries and the replay (scripts/replaySignalRules.ts) applies the
 * very same code to past signals.
 *
 * Evidence caveat: the options research behind A1-A4 used MODEL option prices (Black-Scholes at India VIX); the
 * Radar's own signal log uses REAL quotes. Results from the two are reported separately, never mixed.
 */

export type SignalQualityConfig = typeof env.signalQuality;
export const signalQualityConfig = (): SignalQualityConfig => env.signalQuality;

/** Why a signal was not shown (logged with the signal - E2). */
export type HiddenReason =
  | "WORLD_NEWS" // new market-wide shock (worldNews.service)
  | "MOMENTUM_OFF" // A0
  | "GAP_FADE_PUT" // A1
  | "MOMENTUM_CALL_NOT_STRONG" // A2
  | "INDICATOR_PREDICTION_DISAGREES" // A3
  | "GAP_FADE_EVENT_DAY" // A4
  | "NOT_BEST_NOW" // A5
  | "DUPLICATE_INDEX_BET" // A5 narrow alternative
  | "WIDE_SPREAD"; // B1

export interface RuleBlock { code: HiddenReason; detail: string }

/** The fields of a live option signal the rules read. */
export interface RuleSignal {
  symbol: string;
  experiment: "MIDDAY_MOMENTUM" | "GAP_FADE" | "INDICATOR";
  optionType: "CE" | "PE";
  verdict: "STRONG" | "OK" | "WEAK" | null;
  rewardRisk: number | null;
  bid: number | null;
  ask: number | null;
}

export interface RuleContext {
  /** The prediction engine's latest reading for the index, null when none within the configured age. */
  prediction: { direction: string } | null;
  /** An India HIGH-impact event in today's session. */
  eventToday: { name: string; at: string } | null;
  /** Set while a world-news shock holds new entries: the text to show. */
  worldNews?: string | null;
}

/** (ask - bid) / ask in %, or null without a two-sided quote. Pure. */
export function spreadPercent(bid: number | null, ask: number | null): number | null {
  return bid !== null && ask !== null && ask > 0 && bid >= 0 && ask >= bid ? ((ask - bid) / ask) * 100 : null;
}

/**
 * Rules A0-A4 and B1 for one live BUY signal, in that order: the first that applies hides it. Null = may be shown.
 * Unknown inputs never hide a signal on their own, except A3, whose rule is "only when the engine agrees": no fresh
 * reading = no agreement. Pure.
 */
export function signalRuleBlock(s: RuleSignal, ctx: RuleContext, cfg: SignalQualityConfig = signalQualityConfig()): RuleBlock | null {
  const call = s.optionType === "CE";
  if (ctx.worldNews) return { code: "WORLD_NEWS", detail: ctx.worldNews };
  if (!cfg.momentumSignals && s.experiment === "MIDDAY_MOMENTUM") {
    return { code: "MOMENTUM_OFF", detail: "Midday momentum is switched off: its live paper trades lost money after charges" };
  }
  if (cfg.gapFadeCallsOnly && s.experiment === "GAP_FADE" && !call) {
    return { code: "GAP_FADE_PUT", detail: "Gap-fade puts are not shown: they won 29% of the time in testing and the average trade's range includes a loss" };
  }
  if (cfg.momentumCallsStrongOnly && s.experiment === "MIDDAY_MOMENTUM" && call && !(s.rewardRisk !== null && s.rewardRisk >= cfg.momentumCallMinRewardRisk)) {
    return { code: "MOMENTUM_CALL_NOT_STRONG", detail: `Momentum calls are shown only when today's reward : risk is ${cfg.momentumCallMinRewardRisk}x or better (now ${s.rewardRisk === null ? "unknown" : `${s.rewardRisk}x`})` };
  }
  if (cfg.indicatorRequiresPrediction && s.experiment === "INDICATOR") {
    const want = call ? "UP" : "DOWN";
    if (ctx.prediction?.direction !== want) {
      return { code: "INDICATOR_PREDICTION_DISAGREES", detail: `The prediction engine ${ctx.prediction ? `says ${ctx.prediction.direction}` : "has no fresh reading"} - an indicator ${call ? "call" : "put"} needs ${want}` };
    }
  }
  if (cfg.gapFadeBlockOnEventDays && s.experiment === "GAP_FADE" && ctx.eventToday) {
    return { code: "GAP_FADE_EVENT_DAY", detail: `Off today: big India news (${ctx.eventToday.name} at ${ctx.eventToday.at})` };
  }
  if (cfg.spreadGate) {
    const spread = spreadPercent(s.bid, s.ask);
    if (spread !== null && spread > cfg.spreadMaxPercent) {
      return { code: "WIDE_SPREAD", detail: `The option's bid-ask spread is ${spread.toFixed(1)}% (limit ${cfg.spreadMaxPercent}%) - the fill would cost too much` };
    }
  }
  return null;
}

/**
 * A5: only the best live signal is shown. `ranked` is best first (rankSignals: verdict, reward : risk, evidence);
 * every other BUY is hidden as NOT_BEST_NOW - which also means two opposite signals are never shown together. Pure.
 */
export function bestNowOnly<T extends { action: string }>(ranked: T[], cfg: SignalQualityConfig = signalQualityConfig()): { shown: T[]; hidden: T[] } {
  if (!cfg.oneSignalOnly) return { shown: ranked, hidden: [] };
  const isBuy = (s: T) => s.action === "BUY_CALL" || s.action === "BUY_PUT";
  const best = ranked.find(isBuy);
  return { shown: ranked.filter((s) => !isBuy(s) || s === best), hidden: ranked.filter((s) => isBuy(s) && s !== best) };
}

/**
 * No duplicate index bet (narrow alternative to A5): of BUY signals in the same direction (calls = up, puts = down) on
 * different indices, only the best-ranked is shown, and none while a same-direction signal on another index is still
 * open in the log. Signals on the same index and opposite directions are left alone. `ranked` is best-first. Pure.
 */
export function noDuplicateIndexBet<T extends { action: string; symbol: string }>(ranked: T[], openToday: Array<{ symbol: string; optionType: string }>,
  cfg: SignalQualityConfig = signalQualityConfig()): { shown: T[]; hidden: T[] } {
  if (!cfg.noDuplicateIndexBet) return { shown: ranked, hidden: [] };
  const side = (action: string) => (action === "BUY_CALL" ? "CE" : action === "BUY_PUT" ? "PE" : null);
  const taken = openToday.map((o) => ({ symbol: o.symbol, optionType: o.optionType }));
  const shown: T[] = [], hidden: T[] = [];
  for (const s of ranked) {
    const optionType = side(s.action);
    if (!optionType) { shown.push(s); continue; }
    if (taken.some((t) => t.optionType === optionType && t.symbol !== s.symbol)) { hidden.push(s); continue; }
    taken.push({ symbol: s.symbol, optionType });
    shown.push(s);
  }
  return { shown, hidden };
}

/** The most to pay for a signal shown at `signalPrice` (B2). Pure. */
export function maxBuyPrice(signalPrice: number, cfg: SignalQualityConfig = signalQualityConfig()): number {
  return Math.round(signalPrice * (1 + cfg.maxChasePercent / 100) * 100) / 100;
}

export type EntryState = "SETUP_QUALIFIED" | "PRICE_MOVED" | "STALE";

/**
 * B2 + B3: whether a qualified signal can still be taken. PRICE_MOVED when the live ask is above the signal price +
 * the chase allowance; STALE when the price behind it is older than READY_MAX_AGE_SEC (or its time is unknown).
 * PRICE_MOVED wins (it is the stronger reason not to buy). Pure.
 */
export function entryState(input: { signalPrice: number; liveAsk: number | null; quoteAt: string | number | null; now: number }, cfg: SignalQualityConfig = signalQualityConfig()): { state: EntryState; detail: string | null } {
  if (cfg.chaseGate && input.liveAsk !== null && input.liveAsk > maxBuyPrice(input.signalPrice, cfg)) {
    return { state: "PRICE_MOVED", detail: `PRICE MOVED - setup no longer valid: the ask is ${input.liveAsk.toFixed(2)}, above the most to pay ${maxBuyPrice(input.signalPrice, cfg).toFixed(2)}` };
  }
  if (cfg.freshnessGate) {
    const at = input.quoteAt === null ? null : typeof input.quoteAt === "number" ? input.quoteAt : Date.parse(input.quoteAt);
    const age = at === null || !Number.isFinite(at) ? null : (input.now - at) / 1000;
    if (age === null || age > cfg.readyMaxAgeSec) {
      return { state: "STALE", detail: `STALE - the price is ${age === null ? "of unknown age" : `${Math.round(age)}s old`} (limit ${cfg.readyMaxAgeSec}s); wait for a fresh quote` };
    }
  }
  return { state: "SETUP_QUALIFIED", detail: null };
}

/** B4: the share of the expected move after which a Radar setup is DECAYING. Pure. */
export function decayThreshold(cfg: SignalQualityConfig = signalQualityConfig()): number {
  return cfg.earlyDecay ? cfg.decayThreshold : 0.7;
}

/** D2: "about 5 in 10 trades win; winners are larger than losers" from a win % and profit factor. Pure. */
export function recordInWords(winPct: number, profitFactor: number): string {
  const w = winPct / 100;
  const inTen = Math.round(w * 10);
  // Average win / average loss = PF x (losers / winners).
  const payoff = w > 0 && w < 1 ? (profitFactor * (1 - w)) / w : null;
  const size = payoff === null ? "" : payoff > 1.1 ? "; winners are larger than losers" : payoff < 0.9 ? "; losers are larger than winners" : "; winners and losers are about the same size";
  return `about ${inTen} in 10 trades win${size}`;
}

/** D2: the numbers a user needs before buying one lot. */
export interface SignalTicket {
  /** Price to pay: the ask + slippage. */
  entry: number;
  bid: number | null;
  /** Option price at which 1 lot breaks even after the round-trip charges. */
  breakEven: number;
  /** Rupees lost on 1 lot at the stop, after spread and charges (null when the stop is time-based only). */
  maxLossRupees: number | null;
  /** Option price target (+50% for momentum and indicator), null when the plan has none (gap fade). */
  target: number | null;
  record: string;
  /** Which prices the record is from. */
  recordBasis: string;
}

/** Pure. `charges` = round-trip charges for 1 lot at entry -> break-even. */
export function signalTicket(input: { entry: number; bid: number | null; lotSize: number; charges: number; lossAtStop: number | null; target: number | null; evidence: { winPct: number; profitFactor: number; basis: string } | null }): SignalTicket {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    entry: r2(input.entry), bid: input.bid, breakEven: r2(input.entry + (input.lotSize > 0 ? input.charges / input.lotSize : 0)),
    maxLossRupees: input.lossAtStop, target: input.target,
    record: input.evidence ? recordInWords(input.evidence.winPct, input.evidence.profitFactor) : "no tested record",
    recordBasis: input.evidence?.basis ?? "",
  };
}

/** D1: what the card's action says (never "Buy"). Pure. */
export function actionLabel(action: string): string {
  if (action === "BUY_CALL") return "Setup qualified - call";
  if (action === "BUY_PUT") return "Setup qualified - put";
  if (action === "BLOCKED") return "Blocked";
  return "Wait";
}

/**
 * D3: right after buying, a position is marked at the bid, so it shows a loss equal to the spread paid. While the
 * loss is no bigger than that entry spread, red / exit alerts are held back and a note explains the dip. A loss
 * beyond the spread alerts as before. Pure.
 */
export function spreadGrace(input: { pnl: number | null; entrySpreadCost: number | null }, cfg: SignalQualityConfig = signalQualityConfig()): { active: boolean; note: string | null } {
  if (!cfg.spreadGraceAlerts || input.pnl === null || input.entrySpreadCost === null || input.entrySpreadCost <= 0 || input.pnl >= 0) return { active: false, note: null };
  if (-input.pnl <= input.entrySpreadCost) {
    return { active: true, note: `The small loss right after buying (about Rs ${Math.round(-input.pnl)}) is the bid-ask spread you paid (Rs ${Math.round(input.entrySpreadCost)} at entry), not a move against you.` };
  }
  return { active: false, note: null };
}

/** Rupees of spread paid at entry: sum over legs of |ask - bid| x units (a bought leg pays the ask, is marked at the bid). Pure. */
export function entrySpreadCost(legs: Array<{ bid?: number | null; ask?: number | null }>, units: number): number | null {
  let total = 0;
  for (const leg of legs) {
    if (leg.bid == null || leg.ask == null || leg.ask < leg.bid) return null;
    total += (leg.ask - leg.bid) * units;
  }
  return Math.round(total * 100) / 100;
}

/**
 * E1: a locked trade's P&L measured from the signal price and from the lock price, so the cost of the delay / chase
 * (signal -> lock) is separated from the market move after the lock. Per unit prices; `units` = lots x lot size. Pure.
 */
export function executionSplit(input: { signalPrice: number | null; lockPrice: number; lockBid: number | null; exitPrice: number | null; units: number }): {
  pnlFromSignal: number | null; pnlFromLock: number | null; delayCost: number | null; spreadAtLock: number | null;
} {
  const r = (x: number) => Math.round(x * 100) / 100;
  const { signalPrice, lockPrice, lockBid, exitPrice, units } = input;
  return {
    pnlFromSignal: signalPrice !== null && exitPrice !== null ? r((exitPrice - signalPrice) * units) : null,
    pnlFromLock: exitPrice !== null ? r((exitPrice - lockPrice) * units) : null,
    delayCost: signalPrice !== null ? r((lockPrice - signalPrice) * units) : null,
    spreadAtLock: lockBid !== null ? r((lockPrice - lockBid) * units) : null,
  };
}

/** C1: a Radar strategy with more than one option leg is research / advanced only - never a buy action. Pure. */
export function isResearchOnlyStrategy(legs: Array<{ optionType?: string }> | undefined, cfg: SignalQualityConfig = signalQualityConfig()): boolean {
  if (validationGateMode() === "TODAY") return false; // today's live result decides (todayGate.ts)
  return cfg.multiLegResearchOnly && (legs ?? []).filter((leg) => leg.optionType !== "EQ").length > 1;
}

/** B5: a Radar setup may be READY only with a proven EDGE verdict for its strategy (null proven set = verdicts unknown -> not proven). Pure. */
export function edgeGateBlocks(strategy: string, proven: Set<string> | null, cfg: SignalQualityConfig = signalQualityConfig()): boolean {
  if (validationGateMode() === "TODAY") return false; // past verdicts don't hold a setup in this mode
  return cfg.radarRequiresEdge && !(proven?.has(strategy) ?? false);
}

export type FuturesGateCode = "FUTURES_RECOMMENDATIONS_OFF" | "FUTURES_SELL_OFF" | "INSUFFICIENT_CAPITAL";

/**
 * C2-C4 for one Futures setup and one user: why it may not be shown as something to act on. The minimum capital is
 * the capital at which one lot's loss at the stop fits the risk per trade (riskPerLot / risk %). Pure.
 */
export function futuresBuyGate(input: { side: "BUY" | "SELL" | "NEUTRAL" | string; riskPerLot: number | null; riskPct: number; capital: number | null }, cfg: SignalQualityConfig = signalQualityConfig()): {
  allowed: boolean; reasons: Array<{ code: FuturesGateCode; message: string }>; minimumCapital: number | null;
} {
  const reasons: Array<{ code: FuturesGateCode; message: string }> = [];
  const minimumCapital = input.riskPerLot && input.riskPct > 0 ? Math.ceil(input.riskPerLot / (input.riskPct / 100)) : null;
  const past = validationGateMode() !== "TODAY"; // C2 / C3 rest on past tests; the capital rule (C4) always applies
  if (past && cfg.futuresHideRecommendations) reasons.push({ code: "FUTURES_RECOMMENDATIONS_OFF", message: "No futures strategy has passed validation - shown for research only, not as a trade" });
  if (past && cfg.futuresHideSell && input.side === "SELL") reasons.push({ code: "FUTURES_SELL_OFF", message: "Futures SELL setups lost money in every test - research only" });
  if (cfg.futuresCapitalGate && minimumCapital !== null && (input.capital === null || input.capital < minimumCapital)) {
    reasons.push({ code: "INSUFFICIENT_CAPITAL", message: `One lot needs about Rs ${minimumCapital.toLocaleString("en-IN")} of capital at your ${input.riskPct}% risk per trade${input.capital ? ` (you have Rs ${Math.round(input.capital).toLocaleString("en-IN")})` : " - set your capital in Preferences"}` });
  }
  return { allowed: reasons.length === 0, reasons, minimumCapital };
}

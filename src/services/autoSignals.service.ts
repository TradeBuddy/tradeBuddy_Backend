import { prisma } from "../config/database.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { getCurrentTick } from "./market.service.js";
import { keyForUnderlyingSymbol } from "./instrumentRegistry.js";
import { getLatestPrediction } from "./predictionCache.js";
import * as optionChainService from "./optionChain.service.js";
import { buildLeg, findAtmIndex } from "./strategyLegs.js";
import { isIndianMarketOpen, istDateKey } from "../utils/marketHours.js";
import { blackScholes } from "../utils/blackScholes.js";
import { modelPricingInputs } from "./pricingInputs.js";
import { sttSellPercent } from "./executionModel.js";
import {
  GAP_FADE_EXIT_AT, INDICATOR_BOOK_GAIN, INDICATOR_ONE_LOSING_TRY, INDICATOR_STOP_LOSS, MOMENTUM_BOOK_GAIN, MOMENTUM_CHECKPOINTS, MOMENTUM_GUARDS, MOMENTUM_KEEP_ARM, MOMENTUM_KEEP,
  MOMENTUM_ENTRY_DELAY, MOMENTUM_ENTRY_WINDOW, MOMENTUM_MIN_MOVE, MOMENTUM_PREDICTION_MAX_AGE_MS, gapFadeSignal, indicatorGuardBlock, indicatorSuggestion, intradayIndicatorRead, istMinutes,
  middayMomentumSignal, momentumCheckpoint, momentumGuardBlock, todaysFiveMinuteCloses,
} from "./autoPilot.service.js";
import { activeWorldShock, shockText } from "./worldNews.service.js";
import { actionLabel, bestNowOnly, entryState, noDuplicateIndexBet, signalQualityConfig, signalRuleBlock, signalTicket, spreadPercent, type EntryState, type HiddenReason, type SignalTicket } from "./signalQuality.js";

/**
 * Options Radar "What to buy now": the three tested intraday option signals (midday momentum with its prediction
 * guard, gap fade, indicator mode with its one-losing-call rule) computed from live data for users who buy on their
 * own broker platform - read-only, nothing is placed, no user or auto-pilot state is used. Each live signal is an
 * order ticket: the exact contract (next expiry, ATM), the price to pay and the most to pay, 1 lot, stop-loss and
 * target as option prices, the trailing rule, the exit time, and today's verdict. The one-losing-call rule reads the
 * Radar's own signal log (radarSignals.service). Shown only for the indices the signals were tested on.
 */

export type AutoSignalAction = "BUY_CALL" | "BUY_PUT" | "WAIT" | "BLOCKED";
export type Experiment = "MIDDAY_MOMENTUM" | "GAP_FADE" | "INDICATOR";
export interface AutoSignalContract {
  label: string;
  strike: number;
  optionType: "CE" | "PE";
  expiry: string;
  /** Price to pay: the ask (+ slippage) as the Auto-pilot would. */
  premium: number;
  bid: number | null;
  ask: number | null;
  lotSize: number;
  costPerLot: number;
  /** Option price to book at, or null when the signal exits on the index / time instead. */
  targetPremium: number | null;
  /** Option price stop, or null when the stop is on the index (indexStop). */
  stopPremium: number | null;
  quoteAt: string | null;
  instrumentKey: string;
  /** Broker-style name, e.g. "NIFTY 08 DEC 25850 PE". */
  tradingName: string;
  /** Do not pay more than this (premium + MAX_CHASE): above it the reward : risk is worse than shown. */
  maxBuyPrice: number;
  /** Momentum's gain lock: once the option reaches this, exit when less than 70% of its best profit is left. Null for other signals. */
  trailFrom: number | null;
  /** Today is this index's own expiry day: the card warns not to buy today's expiring contract instead. */
  todayIsExpiry: boolean;
  /** Implied volatility of the contract (decimal), used to price the stop. */
  iv: number | null;
  delta: number | null;
  /** (ask - bid) / ask in %, null without a two-sided quote. */
  spreadPct?: number | null;
}
/**
 * Today's view of a live signal, from the live premium: what 1 lot makes if the target is hit and loses if the stop is
 * hit (after spread and charges), and a verdict. Momentum verdicts use today's reward : risk (profit at +50% vs loss at
 * the index stop, priced at the live IV) with cut-offs that held in BOTH halves of the 1-year replay (exploratory,
 * research/options/CHANGELOG): >= 2x made +Rs 617 a trade (both sides); calls under 1.2x lost in both halves.
 */
export interface AutoSignalToday {
  verdict: "STRONG" | "OK" | "WEAK";
  headline: string;
  /** Net Rs for 1 lot if the option target is hit; null when the signal has no option target (gap fade). */
  profitAtTarget: number | null;
  /** Net Rs lost for 1 lot if the stop is hit (positive number). */
  lossAtStop: number | null;
  /** Profit at target / loss at stop, before charges (as in the research); null without a target. */
  rewardRisk: number | null;
  /** The option price at the stop - for a stop-loss order (index stops are converted at the live IV). */
  stopOptionPrice: number | null;
}
export interface AutoSignalEvidence {
  confidence: "HIGH" | "MEDIUM";
  trades: number;
  winPct: number;
  profitFactor: number;
  avgNetPerTrade: number;
  basis: string;
}
export interface AutoSignal {
  symbol: string;
  experiment: Experiment;
  label: string;
  action: AutoSignalAction;
  reason: string;
  spot: number | null;
  atmStrike: number | null;
  indexStop: number | null;
  plan: string;
  window: string;
  contract?: AutoSignalContract | null;
  evidence?: AutoSignalEvidence;
  today?: AutoSignalToday;
  /** For plain-language "why" in any language: the index move from open / gap (%), or the indicator score. */
  movePercent?: number;
  score?: number;
  /** Last time (IST HH:MM) this signal may be bought; null = while it is shown. */
  validUntil?: string | null;
  /** 1 = the best live signal to buy now. Only on BUY_CALL / BUY_PUT. */
  rank?: number;
  /** D1: what the card says - "Setup qualified - call / put", never "Buy". */
  actionLabel?: string;
  /** B2 / B3: SETUP_QUALIFIED, PRICE_MOVED (ask above the most to pay) or STALE (price too old). Only on BUY_CALL / BUY_PUT. */
  state?: EntryState;
  stateDetail?: string | null;
  /** Whether it can be locked now (SETUP_QUALIFIED only). */
  lockable?: boolean;
  /** D2: entry, bid, break-even, max loss, target and the record in words. */
  ticket?: SignalTicket;
  /** Set when a signal-quality rule turned this BUY into a WAIT (the code it is logged with). */
  hiddenReason?: HiddenReason;
}

/** A BUY signal a signal-quality rule kept off the screen, with the reason - recorded and followed for comparison (E2). */
export type HiddenSignal = AutoSignal & { hiddenReason: HiddenReason; hiddenDetail: string };

/**
 * How each signal has done, per side, 1 lot after all charges and spread (research/options, 2 Dec 2026; model option
 * prices - real historical option prices are not stored). HIGH = profitable over the year with the 95% day-block range
 * of the average trade above zero; MEDIUM = profitable but that range includes zero, or a short sample.
 */
export const AUTO_SIGNAL_EVIDENCE: Record<Experiment, Record<"CE" | "PE", AutoSignalEvidence>> = {
  MIDDAY_MOMENTUM: {
    CE: { confidence: "MEDIUM", trades: 238, winPct: 48, profitFactor: 1.34, avgNetPerTrade: 235, basis: "1 year, NIFTY + SENSEX, model prices; range of the average trade includes 0" },
    PE: { confidence: "HIGH", trades: 320, winPct: 54, profitFactor: 1.72, avgNetPerTrade: 391, basis: "1 year, NIFTY + SENSEX, model prices; range of the average trade above 0" },
  },
  GAP_FADE: {
    CE: { confidence: "HIGH", trades: 64, winPct: 45, profitFactor: 2.53, avgNetPerTrade: 1944, basis: "1 year, NIFTY + SENSEX, model prices; range of the average trade above 0" },
    PE: { confidence: "MEDIUM", trades: 72, winPct: 29, profitFactor: 1.42, avgNetPerTrade: 552, basis: "1 year, NIFTY + SENSEX, model prices; few wins, range includes 0" },
  },
  INDICATOR: {
    CE: { confidence: "MEDIUM", trades: 88, winPct: 49, profitFactor: 1.63, avgNetPerTrade: 596, basis: "5-minute signal, 30 Sep - 2 Dec 2026 only, with the one-losing-call rule; model prices" },
    PE: { confidence: "MEDIUM", trades: 89, winPct: 49, profitFactor: 1.59, avgNetPerTrade: 414, basis: "5-minute signal, 30 Sep - 2 Dec 2026 only; model prices" },
  },
};

const STEP: Record<string, number> = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25, SENSEX: 100, BANKEX: 100 };
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const atm = (symbol: string, spot: number | null) => (spot ? Math.round(spot / (STEP[symbol] ?? 50)) * (STEP[symbol] ?? 50) : null);
const r2 = (x: number) => Math.round(x * 100) / 100;
const isBuy = (s: AutoSignal) => s.action === "BUY_CALL" || s.action === "BUY_PUT";

export const MOMENTUM_PLAN = `Buy the ATM option, 1 lot. Book at +${MOMENTUM_BOOK_GAIN * 100}% on the option; once it is up ${MOMENTUM_KEEP_ARM * 100}%, sell when less than ${MOMENTUM_KEEP * 100}% of its best profit is left; stop if the index gives back half the day's move (index stop shown); out by 15:15.`;
export const GAP_FADE_PLAN = "Buy the ATM option against the gap, 1 lot. Stop if the index goes past the opening high / low (index stop shown); out by 15:15.";
export const INDICATOR_PLAN = `Buy the ATM option, 1 lot. Book at +${INDICATOR_BOOK_GAIN * 100}%, stop at -${INDICATOR_STOP_LOSS * 100}% on the option, out by 15:15.`;

/** Target / stop as option prices for a signal's exit rules. Pure. */
export function premiumLevels(experiment: Experiment, premium: number): { targetPremium: number | null; stopPremium: number | null } {
  if (experiment === "MIDDAY_MOMENTUM") return { targetPremium: r2(premium * (1 + MOMENTUM_BOOK_GAIN)), stopPremium: null };
  if (experiment === "INDICATOR") return { targetPremium: r2(premium * (1 + INDICATOR_BOOK_GAIN)), stopPremium: r2(premium * (1 - INDICATOR_STOP_LOSS)) };
  return { targetPremium: null, stopPremium: null };
}

const SLIP = 0.003;
/** Pay at most this share above the price shown (SQ_MAX_CHASE_PERCENT, default 3%): past that the reward : risk shown no longer holds. */
export const MAX_CHASE = signalQualityConfig().maxChasePercent / 100;
/**
 * The Radar's midday-trend checks: the Auto-pilot's 11:30-14:00 plus 10:00, added by the pre-registered test of
 * 2 Dec 2026 (research/options/momentum-hours-preregistration-2026-12-02.json): 10:00 made money in both halves of the
 * year for calls (+Rs 394 / +Rs 873 a trade) and puts (+Rs 184 / +Rs 446); 10:30, 11:00 and 14:30 did not pass.
 */
/**
 * Quarter-hour checks added by research/options/momentum-quarter-hours-preregistration-2026-12-03.json, each for the
 * side that passed (both halves positive, >= 10 trades each, holdout average >= half the current checks'): puts at
 * 11:15 / 11:45 / 12:15 / 12:45 (+473/+677, +576/+389, +776/+290, +665/+180 a trade), calls at 13:15 / 13:45
 * (+153/+982, +83/+362). 6 of 18 tests passed - some may be chance; the Radar's live record judges them.
 */
export const RADAR_MOMENTUM_SIDE_ONLY: Readonly<Record<number, "CE" | "PE">> = Object.freeze({
  [11 * 60 + 15]: "PE", [11 * 60 + 45]: "PE", [12 * 60 + 15]: "PE", [12 * 60 + 45]: "PE", [13 * 60 + 15]: "CE", [13 * 60 + 45]: "CE",
});
export const RADAR_MOMENTUM_CHECKPOINTS: readonly number[] = [10 * 60, ...(MOMENTUM_CHECKPOINTS ?? [11 * 60 + 30, 12 * 60, 12 * 60 + 30, 13 * 60, 13 * 60 + 30, 14 * 60]), ...Object.keys(RADAR_MOMENTUM_SIDE_ONLY).map(Number)].sort((a, b) => a - b);
/** Index prices older than this during market hours count as not updating: no new signals then (SQ_MAX_TICK_AGE_SEC, default 2 min). */
export const STALE_AFTER_MS = signalQualityConfig().maxTickAgeSec * 1000;
/**
 * Money guidance for 1 lot (research/options CHANGELOG, 2 Dec 2026; 1-year replay, model prices, trend + opening-gap
 * signals): the worst fall from a high was Rs 27,201 (NIFTY) / Rs 24,816 (SENSEX), the longest losing run 8 / 12
 * trades, the worst single loss Rs 5,250, an average lot cost Rs 6,000-7,500. Keep at least the worst fall plus a lot.
 */
export const MONEY_GUIDE = Object.freeze({ minCapital: 40_000, worstFall: 27_201, longestLosingRun: 12, worstSingleLoss: 5_250, winShare: "about half" });
/** The signals were tested on NIFTY and SENSEX only - nothing else is shown. */
export const SHOWCASE_SYMBOLS: readonly string[] = ["NIFTY", "SENSEX"];

/** Losing signals of one kind today, from the Radar's own signal log (for the one-losing-call rule). */
async function losingSignalsToday(experiment: Experiment, symbol: string, optionType: "CE" | "PE", now: number): Promise<number> {
  return prisma.optionsRadarSignal.count({ where: { tradeDate: istDateKey(new Date(now)), symbol, experiment, optionType, status: "CLOSED", netPnl: { lt: 0 }, hidden: false } });
}
/** Round-trip charges for 1 lot of a bought option (brokerage Rs 20 x 2, STT on the sell, exchange, SEBI, stamp, GST) - as in the research. Pure. */
export function roundTripCharges(entryPremium: number, exitPremium: number, qty: number, tradeDate: string = istDateKey(new Date())): number {
  const buy = entryPremium * qty, sell = exitPremium * qty, brokerage = 40, exchange = (buy + sell) * 0.00035, sebi = (buy + sell) * 0.000001;
  // STT on the sell from the dated schedule (0.1% to 31 Mar 2026, 0.15% from 1 Apr 2026) - was a fixed 0.1% (V2.3 DATA-04).
  return brokerage + exchange + sebi + sell * (sttSellPercent("OPTION", tradeDate) / 100) + buy * 0.00003 + 0.18 * (brokerage + exchange + sebi);
}

/** Option price if the index moves to `level` now (Black-Scholes at the contract's IV; delta fallback). Pure. */
function priceAtIndex(c: Pick<AutoSignalContract, "optionType" | "strike" | "premium" | "iv" | "delta" | "expiry"> & { label?: string }, spot: number, level: number, now: number): number {
  const years = Math.max((Date.parse(`${c.expiry}T10:00:00Z`) - now) / (365 * 86_400_000), 1 / (365 * 24 * 4)); // expiry 15:30 IST
  if (c.iv && c.iv > 0) {
    const pi = modelPricingInputs(c.label ? c.label.split(" ")[0] : null, now, years); // label = "NIFTY 24000 CE · ..."
    const at = blackScholes({ optionType: c.optionType, spot: level, strike: c.strike, timeYears: years, iv: c.iv, rate: pi.rate, dividendYield: pi.dividendYield })?.price;
    const here = blackScholes({ optionType: c.optionType, spot, strike: c.strike, timeYears: years, iv: c.iv, rate: pi.rate, dividendYield: pi.dividendYield })?.price;
    if (at !== undefined && here !== undefined && here > 0) return Math.max(0, c.premium * (at / here));
  }
  return Math.max(0, c.premium - Math.abs(c.delta ?? 0.5) * Math.abs(spot - level));
}

const inr = (v: number) => `Rs ${Math.round(Math.abs(v)).toLocaleString("en-IN")}`;
/** Today's profit / loss for 1 lot and the verdict. Pure (given now). */
export function todayView(s: Pick<AutoSignal, "experiment" | "spot" | "indexStop">, c: AutoSignalContract, now: number): AutoSignalToday {
  const qty = c.lotSize, p0 = c.premium;
  const atTarget = c.targetPremium !== null ? c.targetPremium : null;
  const atStop = c.stopPremium !== null ? c.stopPremium : s.indexStop !== null && s.spot ? priceAtIndex(c, s.spot, s.indexStop, now) : null;
  const profitAtTarget = atTarget === null ? null : Math.round((atTarget * (1 - SLIP) - p0) * qty - roundTripCharges(p0, atTarget, qty));
  const lossAtStop = atStop === null ? null : Math.round((p0 - atStop * (1 - SLIP)) * qty + roundTripCharges(p0, atStop, qty));
  const rewardRisk = atTarget !== null && atStop !== null && p0 - atStop > 0 ? Math.round(((atTarget - p0) / (p0 - atStop)) * 100) / 100 : null;
  const money = `${profitAtTarget !== null ? `make about ${inr(profitAtTarget)} if it reaches the target` : "no fixed target (held to 15:15 unless stopped)"}${lossAtStop !== null ? `, lose about ${inr(lossAtStop)} if the stop is hit` : ""}`;
  const base = { profitAtTarget, lossAtStop, rewardRisk, stopOptionPrice: atStop === null ? null : r2(atStop) };
  if (s.experiment === "MIDDAY_MOMENTUM" && rewardRisk !== null) {
    if (rewardRisk >= 2) return { ...base, verdict: "STRONG", headline: `Good today: 1 lot can ${money} (${rewardRisk}x). Momentum setups this favourable made about +Rs 617 a trade, in both halves of the year.` };
    if (c.optionType === "CE" && rewardRisk < 1.2) return { ...base, verdict: "WEAK", headline: `Weak today: 1 lot can ${money} - the loss is about as big as the profit (${rewardRisk}x). Call setups like this lost money in both halves of the year - skip it.` };
    return { ...base, verdict: "OK", headline: `Fair today: 1 lot can ${money} (${rewardRisk}x). Setups like this made a smaller profit on average.` };
  }
  if (s.experiment === "GAP_FADE") return { ...base, verdict: c.optionType === "CE" ? "STRONG" : "OK", headline: `${c.optionType === "CE" ? "Good today" : "Fair today"}: 1 lot can ${money}. ${c.optionType === "CE" ? "Gap-fade calls have the strongest record (PF 2.53)." : "Gap-fade puts win less often (29%) - small size."}` };
  return { ...base, verdict: "OK", headline: `Fair today: 1 lot can ${money}${rewardRisk !== null ? ` (${rewardRisk}x)` : ""}.` };
}

const VERDICT_TIER = { STRONG: 2, OK: 1, WEAK: 0 } as const;
/** Live signals best first: today's verdict (STRONG, OK, WEAK), then reward : risk, then the record. Pure. */
export function rankSignals(signals: AutoSignal[]): AutoSignal[] {
  const score = (s: AutoSignal) => (s.today ? VERDICT_TIER[s.today.verdict] : 1) * 1e7 + (s.today?.rewardRisk ?? 0) * 1e4 + (s.evidence ? (s.evidence.confidence === "HIGH" ? 5e3 : 0) + s.evidence.avgNetPerTrade : 0);
  const live = signals.filter(isBuy).sort((a, b) => score(b) - score(a)).map((s, i) => ({ ...s, rank: i + 1 }));
  return [...live, ...signals.filter((s) => !isBuy(s))];
}

/** The contract the Auto-pilot would buy now: next expiry after today, ATM strike, executable ask. Null when no fresh quote. */
export async function contractFor(symbol: string, experiment: Experiment, optionType: "CE" | "PE", spot: number | null, now: number): Promise<AutoSignalContract | null> {
  if (!spot) return null;
  try {
    const today = istDateKey(new Date(now));
    const expiries = await optionChainService.getExpiries(symbol);
    const expiry = expiries.find((candidate) => candidate.slice(0, 10) > today);
    const todayIsExpiry = expiries.some((candidate) => candidate.slice(0, 10) === today);
    if (!expiry) return null;
    const chain = await optionChainService.getOptionChain({ underlyingSymbol: symbol, expiry });
    const leg = buildLeg(chain.rows[findAtmIndex(chain.rows, spot)], optionType, "BUY", expiry, undefined, now);
    if (!leg) return null;
    const premium = r2(leg.entryPrice ?? leg.ask ?? leg.ltp);
    // Data-quality guard (kept from 3 Dec, B6): no card for an ultra-cheap quote - its real fill would differ a lot from
    // the price shown. A wide spread is the spread gate's job (B1, signalQuality - the signal is hidden and logged);
    // with that gate off the old fixed 4% limit applies here.
    const cfg = signalQualityConfig();
    if (premium < cfg.minPremium) return null;
    const spreadPct = spreadPercent(leg.bid ?? null, leg.ask ?? null);
    if (!cfg.spreadGate && spreadPct !== null && spreadPct > 4) return null;
    const day = expiry.slice(0, 10);
    const ddMon = new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" }).toUpperCase();
    return {
      instrumentKey: leg.instrumentKey, tradingName: `${symbol} ${ddMon} ${leg.strike} ${optionType}`, maxBuyPrice: r2(premium * (1 + MAX_CHASE)),
      trailFrom: experiment === "MIDDAY_MOMENTUM" ? r2(premium * (1 + MOMENTUM_KEEP_ARM)) : null, todayIsExpiry,
      label: `${symbol} ${leg.strike} ${optionType} · ${new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "UTC" })} expiry`,
      strike: leg.strike, optionType, expiry: day, premium, bid: leg.bid, ask: leg.ask, lotSize: leg.lotSize, costPerLot: Math.round(premium * leg.lotSize),
      ...premiumLevels(experiment, premium), quoteAt: leg.quoteTimestamp ?? null, iv: leg.iv ?? null, delta: leg.delta ?? null,
      spreadPct: spreadPct === null ? null : Math.round(spreadPct * 100) / 100,
    };
  } catch (err) {
    logger.warn({ err, symbol }, "Auto-trade signals: contract quote unavailable");
    return null;
  }
}

export interface DataStatus { ok: boolean; staleSymbols: string[]; message: string | null }
/** A HIGH-impact Indian event during today's session (e.g. an RBI rate decision). */
export interface EventToday { name: string; at: string }

/**
 * Big Indian news days (research/options/event-days-preregistration-2026-12-02.json; 6 in-session HIGH events in the
 * test year): the trend signal lost in both halves on those days (5 trades -Rs 1,039; 6 trades -Rs 3,513) -> it is
 * off on such days. The indicator (-Rs 1,389 / -Rs 8,877 on 6 / 4 trades) and opening-gap (3 trades) did not meet the
 * 5-trade minimum -> a warning only.
 */
export async function indianEventToday(now: number): Promise<EventToday | null> {
  const day = istDateKey(new Date(now));
  const from = new Date(Date.parse(`${day}T09:15:00+05:30`)), to = new Date(Date.parse(`${day}T15:30:00+05:30`));
  try {
    const rows = await prisma.marketEvent.findMany({ where: { riskLevel: "HIGH", startDate: { gte: from, lte: to }, name: { startsWith: "India" } }, orderBy: { startDate: "asc" }, take: 1 });
    return rows[0] ? { name: rows[0].name.replace(/^India:\s*/, ""), at: hhmm(istMinutes(rows[0].startDate.getTime())) } : null;
  } catch {
    return null;
  }
}

export async function autoSignalsNow(now = Date.now(), losses: (experiment: Experiment, symbol: string, optionType: "CE" | "PE") => Promise<number> = (e, sym, o) => losingSignalsToday(e, sym, o, now)): Promise<{ asOf: string; minutesIst: string; signals: AutoSignal[]; hidden: HiddenSignal[]; dataStatus: DataStatus; eventToday: EventToday | null }> {
  const marketOpen = isIndianMarketOpen(new Date(now));
  const eventToday = await indianEventToday(now);
  const staleSymbols: string[] = [];
  const minutes = istMinutes(now);
  const symbols = [...new Set([...env.autoPilot.momentumSymbols, ...env.autoPilot.gapFadeSymbols, ...env.autoPilot.indicatorSymbols])].filter((sym) => SHOWCASE_SYMBOLS.includes(sym));
  const signals: AutoSignal[] = [];
  const cp = momentumCheckpoint(minutes, RADAR_MOMENTUM_CHECKPOINTS);
  const nextCp = RADAR_MOMENTUM_CHECKPOINTS.map((c) => c + MOMENTUM_ENTRY_DELAY).find((c) => c > minutes);
  for (const symbol of symbols) {
    const key = keyForUnderlyingSymbol(symbol);
    const tick = key ? getCurrentTick(key) : undefined;
    const spot = tick?.ltp ?? null;
    const age = tick?.capturedAt instanceof Date ? now - tick.capturedAt.getTime() : Number.POSITIVE_INFINITY;
    if (marketOpen && age > STALE_AFTER_MS) {
      // Never signal on old prices: every check for this index waits until prices update again.
      staleSymbols.push(symbol);
      const reason = `${symbol} prices are not updating - no signal until they are`;
      if (env.autoPilot.momentumSymbols.includes(symbol)) signals.push({ symbol, experiment: "MIDDAY_MOMENTUM", label: "Midday momentum", action: "WAIT", reason, spot, atmStrike: null, indexStop: null, plan: MOMENTUM_PLAN, window: "" });
      if (env.autoPilot.gapFadeSymbols.includes(symbol)) signals.push({ symbol, experiment: "GAP_FADE", label: "Gap fade", action: "WAIT", reason, spot, atmStrike: null, indexStop: null, plan: GAP_FADE_PLAN, window: "" });
      if (env.autoPilot.indicatorSymbols.includes(symbol)) signals.push({ symbol, experiment: "INDICATOR", label: "Indicator mode", action: "WAIT", reason, spot, atmStrike: null, indexStop: null, plan: INDICATOR_PLAN, window: "" });
      continue;
    }
    if (env.autoPilot.momentumSymbols.includes(symbol)) {
      const base = { symbol, experiment: "MIDDAY_MOMENTUM" as const, label: "Midday momentum", spot, plan: MOMENTUM_PLAN, window: "checks at 10:00 and every half hour 11:30-14:00 (buy 5-20 min after each)" };
      const move = spot && tick?.dayOpen ? spot / tick.dayOpen - 1 : null;
      if (minutes >= GAP_FADE_EXIT_AT) signals.push({ ...base, action: "WAIT", reason: "After 15:15 - no new entries today", atmStrike: null, indexStop: null });
      else if (eventToday) signals.push({ ...base, action: "WAIT", reason: `Off today: big India news (${eventToday.name} at ${eventToday.at}) - this signal lost money on such days in testing`, atmStrike: null, indexStop: null });
      else if (cp === null) signals.push({ ...base, action: "WAIT", reason: `Next check ${nextCp !== undefined ? hhmm(nextCp) : "tomorrow 10:05"}; index now ${move === null ? "-" : `${(move * 100).toFixed(2)}%`} from its open (needs ${MOMENTUM_MIN_MOVE * 100}%+ and still moving)`, atmStrike: null, indexStop: null });
      else {
        const closes = await todaysFiveMinuteCloses(symbol, now);
        const sig = middayMomentumSignal({ dayOpen: tick?.dayOpen, price: spot, closes, minutes, checkpoints: RADAR_MOMENTUM_CHECKPOINTS });
        const sideOnly = RADAR_MOMENTUM_SIDE_ONLY[cp];
        if (sig && sideOnly && sig.optionType !== sideOnly) signals.push({ ...base, action: "WAIT", reason: `Check ${hhmm(cp)} is tested for ${sideOnly === "CE" ? "calls" : "puts"} only - a ${sig.optionType === "CE" ? "call" : "put"} here is not shown`, atmStrike: null, indexStop: null });
        else if (!sig) signals.push({ ...base, action: "WAIT", reason: `Checkpoint ${hhmm(cp)}: no momentum entry - index ${move === null ? "-" : `${(move * 100).toFixed(2)}%`} from its open, needs ${MOMENTUM_MIN_MOVE * 100}%+, still moving that way and on that side of today's average`, atmStrike: null, indexStop: null });
        else {
          const guard = momentumGuardBlock({ optionType: sig.optionType, moveFromOpen: sig.gapPercent / 100, prediction: getLatestPrediction(symbol, MOMENTUM_PREDICTION_MAX_AGE_MS, now),
            lossesTodaySameDirection: MOMENTUM_GUARDS.oneLosingTryPerDirection ? await losses("MIDDAY_MOMENTUM", symbol, sig.optionType) : 0 }, MOMENTUM_GUARDS);
          signals.push(guard
            ? { ...base, action: "BLOCKED", reason: `Momentum ${sig.optionType === "CE" ? "up" : "down"} (${sig.gapPercent > 0 ? "+" : ""}${sig.gapPercent}% from open) but blocked: ${guard}`, atmStrike: atm(symbol, spot), indexStop: sig.stop }
            : { ...base, action: sig.optionType === "CE" ? "BUY_CALL" : "BUY_PUT", reason: `${symbol} ${sig.gapPercent > 0 ? "+" : ""}${sig.gapPercent}% from its open, still moving that way, prediction engine agrees`, atmStrike: atm(symbol, spot), indexStop: sig.stop,
              validUntil: hhmm(cp + MOMENTUM_ENTRY_DELAY + MOMENTUM_ENTRY_WINDOW), movePercent: sig.gapPercent,
              contract: await contractFor(symbol, "MIDDAY_MOMENTUM", sig.optionType, spot, now), evidence: AUTO_SIGNAL_EVIDENCE.MIDDAY_MOMENTUM[sig.optionType] });
        }
      }
    }
    if (env.autoPilot.gapFadeSymbols.includes(symbol)) {
      const base = { symbol, experiment: "GAP_FADE" as const, label: "Gap fade", spot, plan: GAP_FADE_PLAN, window: "09:30-09:45 only" };
      const sig = gapFadeSignal({ prevClose: tick?.prevClose, dayOpen: tick?.dayOpen, dayHigh: tick?.dayHigh, dayLow: tick?.dayLow, minutes });
      const gap = tick?.prevClose && tick?.dayOpen ? tick.dayOpen / tick.prevClose - 1 : null;
      signals.push(sig
        ? { ...base, action: sig.optionType === "CE" ? "BUY_CALL" : "BUY_PUT", reason: `Opened ${sig.gapPercent > 0 ? "+" : ""}${sig.gapPercent}% vs yesterday - fading the gap`, atmStrike: atm(symbol, spot), indexStop: sig.stop, validUntil: "09:45", movePercent: sig.gapPercent,
          contract: await contractFor(symbol, "GAP_FADE", sig.optionType, spot, now), evidence: AUTO_SIGNAL_EVIDENCE.GAP_FADE[sig.optionType] }
        : { ...base, action: "WAIT", reason: minutes < 9 * 60 + 30 ? "Opens 09:30" : minutes >= 9 * 60 + 45 ? `Window closed (09:30-09:45); today's gap ${gap === null ? "-" : `${(gap * 100).toFixed(2)}%`}` : `Gap ${gap === null ? "-" : `${(gap * 100).toFixed(2)}%`} - needs 0.5%+ either way`, atmStrike: null, indexStop: null });
    }
    if (env.autoPilot.indicatorSymbols.includes(symbol)) {
      const base = { symbol, experiment: "INDICATOR" as const, label: "Indicator mode", spot, plan: INDICATOR_PLAN, window: "09:45-14:30", indexStop: null };
      const read = await intradayIndicatorRead(symbol, now);
      const s = indicatorSuggestion(read, minutes);
      if (s.action === "WAIT") signals.push({ ...base, action: "WAIT", reason: s.reason, atmStrike: null });
      else {
        const optionType = s.action === "BUY_CALL" ? "CE" : "PE";
        const guard = INDICATOR_ONE_LOSING_TRY[optionType] ? indicatorGuardBlock(optionType, await losses("INDICATOR", symbol, optionType)) : null;
        signals.push(guard
          ? { ...base, action: "BLOCKED", reason: `${s.reason} - but blocked: ${guard}`, atmStrike: atm(symbol, spot) }
          : { ...base, action: s.action, reason: s.reason, atmStrike: atm(symbol, spot), score: read?.score, contract: await contractFor(symbol, "INDICATOR", optionType, spot, now), evidence: AUTO_SIGNAL_EVIDENCE.INDICATOR[optionType] });
      }
    }
  }
  const withToday = signals.map((s) => (isBuy(s) && s.contract ? { ...s, today: todayView(s, s.contract, now) } : s));
  const openSignals = signalQualityConfig().noDuplicateIndexBet
    ? await prisma.optionsRadarSignal.findMany({ where: { tradeDate: istDateKey(new Date(now)), status: "OPEN", hidden: false }, select: { symbol: true, optionType: true } })
    : [];
  const shock = activeWorldShock(now);
  const { shown, hidden } = applySignalQuality(withToday, { eventToday, worldNews: shock ? shockText(shock) : null, openSignals, prediction: (symbol) => getLatestPrediction(symbol, signalQualityConfig().indicatorPredictionMaxAgeSec * 1000, now) }, now);
  const dataStatus: DataStatus = staleSymbols.length
    ? { ok: false, staleSymbols, message: `Prices for ${staleSymbols.join(" and ")} are not updating. Don't buy now. If you hold a signal, keep your stop-loss order at your broker.` }
    : { ok: true, staleSymbols: [], message: null };
  return { asOf: new Date(now).toISOString(), minutesIst: hhmm(minutes), signals: shown, hidden, dataStatus, eventToday };
}

/** A hidden BUY as the WAIT row the user sees: same signal, no contract, the rule's reason. Pure. */
export function asHiddenWait(s: AutoSignal, code: HiddenReason, detail: string): AutoSignal {
  return { ...s, action: "WAIT", reason: `Not shown: ${detail}`, contract: null, today: undefined, rank: undefined, ticket: undefined, state: undefined, lockable: undefined, actionLabel: actionLabel("WAIT"), hiddenReason: code };
}

/** Card fields for a shown BUY: label, entry state (B2 / B3 against its own fresh price) and the D2 ticket. Pure. */
export function decorateBuy(s: AutoSignal, now: number): AutoSignal {
  if (!isBuy(s)) return { ...s, actionLabel: actionLabel(s.action) };
  const c = s.contract;
  const st = c ? entryState({ signalPrice: c.premium, liveAsk: c.ask, quoteAt: c.quoteAt, now }) : { state: "STALE" as const, detail: "No option quote yet" };
  const evidence = c ? AUTO_SIGNAL_EVIDENCE[s.experiment][c.optionType] : null;
  return {
    ...s, actionLabel: actionLabel(s.action), state: st.state, stateDetail: st.detail, lockable: st.state === "SETUP_QUALIFIED",
    ...(c ? { ticket: signalTicket({ entry: c.premium, bid: c.bid, lotSize: c.lotSize, charges: roundTripCharges(c.premium, c.premium, c.lotSize), lossAtStop: s.today?.lossAtStop ?? null, target: c.targetPremium, evidence }) } : {}),
  };
}

/**
 * The signal-quality rules over today's signals (signalQuality.ts): A0-A4 and B1 per signal, then A5 (only the best
 * BUY). Every BUY a rule removes comes back in `hidden` with its contract, for the log (E2); the user sees a WAIT row
 * saying why. Pure given the inputs.
 */
export function applySignalQuality(signals: AutoSignal[], ctx: { eventToday: EventToday | null; worldNews?: string | null; prediction: (symbol: string) => { direction: string } | null; openSignals?: Array<{ symbol: string; optionType: string }> }, now: number): { shown: AutoSignal[]; hidden: HiddenSignal[] } {
  const hidden: HiddenSignal[] = [];
  const ruled = signals.map((s) => {
    if (!isBuy(s)) return s;
    const optionType = s.action === "BUY_CALL" ? "CE" : "PE";
    const block = signalRuleBlock({ symbol: s.symbol, experiment: s.experiment, optionType, verdict: s.today?.verdict ?? null, rewardRisk: s.today?.rewardRisk ?? null, bid: s.contract?.bid ?? null, ask: s.contract?.ask ?? null },
      { eventToday: ctx.eventToday, worldNews: ctx.worldNews, prediction: s.experiment === "INDICATOR" ? ctx.prediction(s.symbol) : null });
    if (!block) return s;
    hidden.push({ ...s, hiddenReason: block.code, hiddenDetail: block.detail });
    return asHiddenWait(s, block.code, block.detail);
  });
  const best = bestNowOnly(rankSignals(ruled));
  const notBestDetail = "another signal ranks higher right now - only the best one is shown";
  for (const s of best.hidden) hidden.push({ ...s, rank: undefined, hiddenReason: "NOT_BEST_NOW", hiddenDetail: notBestDetail });
  const dup = noDuplicateIndexBet(best.shown, ctx.openSignals ?? []);
  const dupDetail = "the same bet on the other index is already shown or open - one index per direction";
  for (const s of dup.hidden) hidden.push({ ...s, rank: undefined, hiddenReason: "DUPLICATE_INDEX_BET", hiddenDetail: dupDetail });
  const notBest = new Set(best.hidden), dupes = new Set(dup.hidden);
  const shown = rankSignals(best.shown.concat(best.hidden).map((s) => (notBest.has(s) ? asHiddenWait(s, "NOT_BEST_NOW", notBestDetail) : dupes.has(s) ? asHiddenWait(s, "DUPLICATE_INDEX_BET", dupDetail) : s))).map((s) => decorateBuy(s, now));
  return { shown, hidden };
}

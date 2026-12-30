import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { profitRetentionGainFloor } from "./profitProtection.js";
import { readyQuotesCheck, QUOTE_FRESHNESS_MS } from "./readinessPolicy.js";
import { trackJob } from "../utils/stallWatch.js";
import type { TrackedTrade, User } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { isIndianMarketOpen, istDateKey } from "../utils/marketHours.js";
import type { StrategyType } from "../models/strategy.model.js";
import type { HoldingOutlookDto } from "./holdingOutlook.js";
import * as userRepository from "../repositories/user.repository.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import * as watchlistRepository from "../repositories/watchlist.repository.js";
import * as watchlistService from "./watchlist.service.js";
import * as radarService from "./radar.service.js";
import { getSafeModePolicy } from "./safeMode.service.js";
import { lockOpportunity, exitTrade } from "./trackedTrade.service.js";
import { getProvenStrategies, getVerdictFor, horizonForTraderType, scopeOf, type ProvenStrategies, getRealEvidenceFor } from "./strategyEvidence.service.js";
import { parseStrategyPolicy, policyBlock } from "./optionsEvidencePolicy.js";
import { STRATEGY_CATALOG, STRATEGY_LABELS, strategyBias } from "./strategyCatalog.js";
import { liveBarStore } from "./intradayBars.service.js";
import { mergeLiveBars } from "./timeframeSignal.service.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import { keyForUnderlyingSymbol } from "./instrumentRegistry.js";
import { getTechnicalContext } from "./technicalContext.service.js";
import { getCurrentTick } from "./market.service.js";
import { estimateTransactionCost } from "./payoff.service.js";
import { getFeatureWeight } from "./featureWeights.service.js";
import { indicatorRead, type IndicatorReadDto } from "./indicatorRead.js";
import { hasAutoPilotTierException } from "./traderProfile.js";
import { getLatestPrediction } from "./predictionCache.js";
import { activeWorldShock } from "./worldNews.service.js";
import { entryShortDelta, SHORT_DELTA_CLEAR, SHORT_DELTA_EXIT } from "./lockedTradeRules.js";
import { accountTrips, decideEntry, loadPassBreakers, strategyKeyOf, type PassBreakers } from "./strategySuspension.service.js";
import { SHADOW_STATES, type BreakerTrip } from "./circuitBreaker.js";
import { experimentValidation, optionsValidation, usageAllowed, validationGateMode, validationHold } from "./validationGate.js";
import { breakoutEpisodeStart, duplicateSignalBlock, opportunityIdentity } from "./opportunityIdentity.js";

/**
 * Paper auto-pilot (spec §4/§7, PAPER mode). When the global kill switch
 * env.autoPilot.enabled is on, it acts only for users who opted in
 * (tradeAlertPrefs.autoPilotEnabled) and only on paper: it auto-locks-and-enters
 * the setups the radar rates QUALIFIED/READY for that user, and auto-closes the
 * positions it opened once the plan's own monitor says to close. It never places
 * a broker order (the app has no order-placement path). Trades the user bought themselves are closed only when their own
 * plan says to exit (ownTradeExit, owner 2026-12-23); the ones it opened also follow its tighter stop and warnings.
 */

/**
 * Plan-level monitor recommendations that mean "close". PROTECT_PROFIT (breakeven / give-back / trail level held)
 * and BOOK_PARTIAL (Target 1 reached) are closed in full: auto-pilot banks the gain rather than trailing a remainder.
 */
const CLOSE_ACTIONS = new Set(["EXIT", "BOOK_FULL", "INVALIDATED", "PROTECT_PROFIT", "BOOK_PARTIAL"]);
/**
 * Caution advice and statuses: any one of them closes the position at once, in profit or in loss. Waiting for a loss
 * threshold left weakening trades open for hours (SHRIRAMFIN sat WEAKENING at -₹965) while flagged winners were already
 * banked; auto-pilot now treats every monitor warning as "close". P&L is at executable prices after charges, so closing
 * realizes what it shows, and the re-entry block keeps it from buying the same setup straight back.
 */
const CAUTION_ACTIONS = new Set(["REVIEW_EXIT", "RISK_WARNING", "EXPIRY_WARNING", "COMPARE_ALTERNATIVES"]);
const CAUTION_STATUSES = new Set(["WEAKENING", "REVIEW_REQUIRED", "INVALID"]);
/**
 * Auto-pilot's own give-back guard, independent of the plan's protection level (which arms only at half of Target 1):
 * once the peak is worth GIVEBACK_ARM_CHARGES x the charges, giving back GIVEBACK_FRACTION of it closes the position.
 */
export const GIVEBACK_ARM_CHARGES = 3;
export const GIVEBACK_FRACTION = 0.3;
/**
 * With a known target the give-back guard also waits for the peak to reach this share of it. On 30 Oct it armed at
 * ~₹400 peaks and closed winners on ordinary wobble (average win ₹300) while losers ran to ₹1,440 - wins must be
 * given room to grow to the size of the losses.
 */
export const GIVEBACK_ARM_TARGET_FRACTION = 0.5;
/**
 * A loss is cut once it is as large as the target profit (or the plan's stop, if nearer): risk 1 to make 1. Waiting for
 * a monitor warning let losses reach ~5x the average win.
 */
export const STOP_TO_TARGET = 1;
/** Skip setups whose max loss is more than this multiple of their max profit (a ₹15,195-to-make-₹1,804 credit spread). */
export const MAX_RISK_TO_REWARD = 1.5;
/**
 * The target must be at least this multiple of what the round trip costs (bid/ask spread + charges). 2 Nov: 1-day
 * strangles with ₹124-₹204 targets were bought for ~₹300-₹360 of spread and charges - they could not pay for
 * themselves and were stopped out the minute they were bought.
 */
export const MIN_TARGET_TO_COST = 2;
/** A monitor warning on a losing position closes it only once the loss is past this share of the stop (beyond entry cost). */
export const WARNING_CUT_STOP_FRACTION = 0.5;
/**
 * Concentration caps per account: at most this many open auto-pilot positions of one strategy, and at most this many
 * new entries of one strategy per IST day. 3 Nov: one account bought 5 long strangles on different stocks within 3
 * hours, same expiry - one bet on volatility five times over, and it lost five times over.
 */
export const MAX_OPEN_PER_STRATEGY = 2;
export const MAX_DAILY_ENTRIES_PER_STRATEGY = 2;

/** Round-trip cost of one lot of these legs: the bid/ask spread crossed + entry and exit charges. Pure. */
export function roundTripCost(legs: ReadonlyArray<{ bid?: number | null; ask?: number | null; lotSize?: number; action?: string; optionType?: string }>, charges: number): number {
  let spread = 0;
  for (const leg of legs) {
    if (leg.optionType === "EQ") continue;
    const bid = leg.bid ?? null;
    const ask = leg.ask ?? null;
    if (bid !== null && ask !== null && ask >= bid) spread += (ask - bid) * (leg.lotSize ?? 1);
  }
  return Math.round((spread + charges) * 100) / 100;
}

/** Whether the target pays for the round trip MIN_TARGET_TO_COST times over. Unknown values pass. Pure. */
export function targetCoversCost(targetPnl: number | null | undefined, cost: number | null | undefined): boolean {
  if (targetPnl === null || targetPnl === undefined || cost === null || cost === undefined || !(cost > 0)) return true;
  return targetPnl >= MIN_TARGET_TO_COST * cost;
}

/** Whether the monitor warns about this position (auto-pilot closes it). Pure. */
export function isFlagged(recommendation: string, monitorStatus: string | undefined): boolean {
  return CAUTION_ACTIONS.has(recommendation) || (monitorStatus !== undefined && CAUTION_STATUSES.has(monitorStatus));
}
/** Hard ceiling on remembered ids, so the prefs blob can never grow without bound. */
const MAX_MANAGED_IDS = 50;

/**
 * A setup normally flickers between QUALIFIED and WATCH across scans (its structure re-versions, its
 * score dips a point and recovers). A setup seen QUALIFIED+READY within this window stays a buy
 * candidate, so auto-pilot's pass doesn't have to land on the exact tick it's QUALIFIED. The lock
 * re-validates live at purchase, so a setup that has genuinely decayed is still re-checked then.
 */
export const RECENT_QUALIFIED_MS = 90_000;
/**
 * How stale auto-pilot's per-user radar may be. Each one is a full-engine scan of every tracked symbol, so one per
 * user per 15s pass starved the event loop with many opted-in users - ticks were processed late, every symbol read
 * as stale, safe mode blocked READY, and no account could trade. Kept under RECENT_QUALIFIED_MS so a setup that
 * qualifies is still seen on a later pass.
 */
export const AUTO_PILOT_SCAN_MAX_AGE_MS = 60_000;
/** Per user: setups seen QUALIFIED+READY recently (symbol|strategy -> last seen). In memory - smoothing only. */
const recentQualified = new Map<string, Map<string, AutoCandidate & { at: number }>>();

/**
 * A setup auto-pilot may buy: either a confirmed-READY one (QUALIFIED), or one in WAIT_CONFIRMATION -
 * which has already passed every READY gate (score over the cutoff, risk check PASSED, no hold-back,
 * data quality OK) and is only finishing the 15s anti-flap confirmation window. Fast-re-versioning
 * setups reach confirmed QUALIFIED for only a scan at a time, so requiring that exact tick means
 * auto-pilot never catches them; acting on WAIT_CONFIRMATION too lets it trade them. The lock
 * re-validates live at purchase, so a setup that has genuinely decayed is still re-checked then.
 */
export function isBuyableState(recommendationState: string | undefined, status: string | undefined): boolean {
  return (recommendationState === "QUALIFIED" && status === "READY") || recommendationState === "WAIT_CONFIRMATION";
}

/**
 * Auto-pilot's own bar for a same-day (INTRADAY-model) hold: the chance the position is up at the end of the hold, after
 * charges and the exit spread, must be at least this. The radar offers such setups from MIN_HOLDING_CHANCE (25%), but
 * the hold model has no drift, so below 50% a scalp loses more often than it wins on costs alone - a scalper account
 * went 1W / 17L buying them. Swing and to-expiry holds are left to the radar's gates.
 */
export const AUTO_PILOT_MIN_SHORT_HOLD_CHANCE = 50;

/** Whether auto-pilot may buy a setup over the viewer's hold: same-day holds need a known chance of profit at the bar. Pure. */
export function hasHoldEdge(outlook: HoldingOutlookDto | null | undefined): boolean {
  if (!outlook || outlook.model !== "INTRADAY") return true;
  return outlook.probabilityOfProfit !== null && outlook.probabilityOfProfit >= AUTO_PILOT_MIN_SHORT_HOLD_CHANCE;
}

export type Trend = "UP" | "DOWN" | "FLAT";
/** Index underlyings: their own trend is the market's trend. */
export const INDEX_SYMBOLS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"]);
/** Move from the session's open, in %, that counts as a trending day. */
export const TREND_DAY_MOVE_PCT = 0.15;
/** Bars (minutes) a session needs before its trend is read - a restart or the first minutes give no trend. */
export const TREND_MIN_BARS = 15;

/**
 * Today's trend: UP when price is TREND_DAY_MOVE_PCT above the session open and neither the 15- nor the 60-minute
 * move points down; DOWN the mirror image; otherwise FLAT. Null = not enough of today's bars to say. Pure.
 */
export function classifyTrend(dayMovePct: number | null, tf15: Trend | null, tf60: Trend | null): Trend | null {
  if (dayMovePct === null) return null;
  if (dayMovePct >= TREND_DAY_MOVE_PCT && tf15 !== "DOWN" && tf60 !== "DOWN") return "UP";
  if (dayMovePct <= -TREND_DAY_MOVE_PCT && tf15 !== "UP" && tf60 !== "UP") return "DOWN";
  return "FLAT";
}

/**
 * Trade with the tape. On 30 Oct auto-pilot made 89 of its 104 trades bullish while the market fell - every bullish
 * idea the radar scored lost and every bearish one won. A bullish strategy is bought only when the symbol and the
 * market are both trending up, a bearish one only when both trend down, a range strategy (condor, butterfly) only on a
 * flat symbol in a market that isn't running. Long volatility takes no side and passes; hedges are never auto-bought.
 * Unknown trend = no directional buy. Pure.
 */
export function trendAllows(strategy: StrategyType, own: Trend | null | undefined, market: Trend | null | undefined): boolean {
  switch (strategyBias(strategy)) {
    case "UP":
      return own === "UP" && market === "UP";
    case "DOWN":
      return own === "DOWN" && market === "DOWN";
    case "NEUTRAL":
      return own === "FLAT" && market !== null && market !== undefined;
    case "VOLATILITY":
      return true;
    default:
      return false;
  }
}

/**
 * Credit structures win often and small, so they always risk more than they make - the backtest proved them in its own
 * layout (backtestStrategies LAYOUT, Black-Scholes at 12-20% IV): a condor with shorts 1 expected move out and wings
 * half a move beyond collects ~21.7% of the width (risks 3.6x), a credit spread 0.5 -> 1.5 moves out 18% (4.5x) / 15%
 * (5.5x, put side). Their limit is that proven ratio: a live one paying at least as well as the tested one has at
 * least its edge; one paying less does not. MAX_RISK_TO_REWARD (1.5x) blocked every proven condor (3 Nov: BANKNIFTY
 * 4.86x was failed at 1.5x - right to skip, for the wrong reason). The 30 Oct CIPLA bull put at 8.4x stays blocked.
 */
export const PROVEN_LAYOUT_RISK_REWARD: Partial<Record<StrategyType, number>> = {
  IRON_CONDOR: 3.6,
  BEAR_CALL_SPREAD: 4.5,
  BULL_PUT_SPREAD: 5.5,
};

export function riskRewardLimit(strategy: StrategyType | undefined): number {
  return (strategy && PROVEN_LAYOUT_RISK_REWARD[strategy]) || MAX_RISK_TO_REWARD;
}

/** Whether a setup's max loss is within its risk/reward limit (riskRewardLimit) of its max profit. Unknown values pass (the radar sizes them). Pure. */
export function rewardWorthRisk(maxLoss: number | null | undefined, maxProfit: number | null | undefined, strategy?: StrategyType): boolean {
  if (maxLoss === null || maxLoss === undefined) return true;
  if (maxProfit === null || maxProfit === undefined) return true; // unlimited upside (long options)
  if (!(maxProfit > 0)) return false;
  return Math.abs(maxLoss) <= riskRewardLimit(strategy) * maxProfit;
}

/** The day's loss that pauses a user's buying: dailyLossPercent of their capital, or the rupee fallback. Pure. */
export function dailyLossLimit(accountCapital: number | null | undefined): number {
  if (!env.autoPilot.dailyLossLimitEnabled) return Number.POSITIVE_INFINITY;
  return accountCapital && accountCapital > 0 ? (accountCapital * env.autoPilot.dailyLossPercent) / 100 : env.autoPilot.dailyLossRupees;
}

/** Today's trend for a symbol from the live intraday bars; null without enough fresh bars. */
export function liveTrend(symbol: string, now: number): Trend | null {
  const key = keyForUnderlyingSymbol(symbol);
  if (!key) return null;
  const bars = liveBarStore.getBars(key, 1, now);
  if (bars.length < TREND_MIN_BARS) return earlyTrend(getCurrentTick(key), now);
  const last = bars[bars.length - 1];
  if (now - last.t > 5 * 60_000) return null; // feed gone quiet - don't trade on an old read
  const state = liveBarStore.state(key, now);
  return classifyTrend(dayMovePercent(last.close, getCurrentTick(key)?.dayOpen, bars[0].open), state?.timeframes["15m"] ?? null, state?.timeframes["60m"] ?? null);
}

const NSE_OPEN_IST_MINUTES = 9 * 60 + 15;
const EARLY_TREND_MAX_TICK_AGE_MS = 60_000;

/**
 * Today's trend before the bar store holds TREND_MIN_BARS bars: the store starts empty on every restart, so for 15
 * minutes after each deploy every symbol read "unknown" and auto-pilot bought nothing directional or range-bound for
 * anyone (3 Nov 11:11 deploy). The exchange's own day open on a fresh tick says how far the day has moved; the
 * 15/60-minute reads aren't there yet, so they don't veto. Still null in the session's first TREND_MIN_BARS minutes
 * (a day that young has no trend) and on a stale tick. Pure.
 */
export function earlyTrend(tick: { ltp: number; dayOpen?: number | null; capturedAt: Date | string | number } | undefined | null, now: number): Trend | null {
  if (!tick || !(tick.ltp > 0) || !(tick.dayOpen && tick.dayOpen > 0)) return null;
  if (now - new Date(tick.capturedAt).getTime() > EARLY_TREND_MAX_TICK_AGE_MS) return null;
  if (istMinutes(now) < NSE_OPEN_IST_MINUTES + TREND_MIN_BARS) return null;
  return classifyTrend(dayMovePercent(tick.ltp, tick.dayOpen, tick.dayOpen), null, null);
}

/**
 * % move since the session open. The exchange's day open, not the first bar in memory: the bar store starts empty
 * after a restart, so a 10:00 deploy measured NIFTY from 10:00 and read a +0.42%-since-open day (+242 pts on the
 * previous close, 2 Nov) as FLAT. The first bar is only the fallback when the feed has no day open. Pure.
 */
export function dayMovePercent(close: number, dayOpen: number | null | undefined, firstBarOpen: number): number {
  const open = dayOpen && dayOpen > 0 ? dayOpen : firstBarOpen;
  return ((close - open) / open) * 100;
}

/** The underlying's TradingView indicator score (daily bars, cached with its technical context); null when unknown. */
export async function indicatorScoreFor(symbol: string): Promise<number | null> {
  return (await indicatorReadFor(symbol))?.score ?? null;
}

/** The underlying's full TradingView indicator read at its latest price; null without a price or enough history. */
export async function indicatorReadFor(symbol: string): Promise<IndicatorReadDto | null> {
  const key = keyForUnderlyingSymbol(symbol);
  const spot = key ? getCurrentTick(key)?.ltp : undefined;
  if (!spot) return null;
  const context = await getTechnicalContext(symbol.toUpperCase(), spot).catch(() => null);
  return context?.indicatorRead ?? null;
}

export interface AutoCandidate {
  symbol: string;
  strategy: StrategyType;
  /** Per-lot max loss / max profit from the radar; undefined = not known (no risk-reward gate). */
  maxLoss?: number | null;
  maxProfit?: number | null;
  /** The radar's prediction for the underlying at this scan; undefined = not known. */
  prediction?: { direction: string; probabilityUp?: number } | null;
  /** Per-lot plan target and round-trip cost (spread + charges); undefined = not known. */
  targetPnl?: number | null;
  roundTripCost?: number | null;
  /** The thinnest option leg: widest bid/ask spread (% of mid) and smallest open interest; undefined = not known. */
  liquidity?: LegLiquidity | null;
  /** Largest sold-option delta a credit setup would start with (entryShortDelta); null / undefined = not credit, or not known. */
  shortDelta?: number | null;
}

export interface LegLiquidity {
  maxSpreadPercent: number | null;
  minOpenInterest: number | null;
}

/**
 * Auto-pilot buys only contracts it can get in and out of cheaply: every option leg's bid/ask spread at most
 * MAX_LEG_SPREAD_PERCENT of its mid and open interest at least MIN_LEG_OPEN_INTEREST. 3 Nov: a Long-Term account bought
 * a HINDUNILVR December strangle whose put had 18 open contracts and a 3.8% spread - ₹1,000 lost the moment it was
 * bought (RELIANCE's legs, 0.7-1.4%, cost ₹380). The radar's configured filter allows 10% spreads.
 */
export const MAX_LEG_SPREAD_PERCENT = 2.5;
export const MIN_LEG_OPEN_INTEREST = 100;

/** The thinnest option leg's spread and open interest (EQ legs ignored); null without option legs. Pure. */
export function legLiquidity(legs: Array<{ optionType?: string; bid?: number | null; ask?: number | null; oi?: number | null }> | null | undefined): LegLiquidity | null {
  const options = (legs ?? []).filter((leg) => leg.optionType !== "EQ");
  if (options.length === 0) return null;
  let maxSpreadPercent: number | null = null;
  let minOpenInterest: number | null = null;
  for (const leg of options) {
    if (leg.bid && leg.ask && leg.ask >= leg.bid) {
      const spread = ((leg.ask - leg.bid) / ((leg.ask + leg.bid) / 2)) * 100;
      maxSpreadPercent = Math.max(maxSpreadPercent ?? 0, spread);
    }
    if (typeof leg.oi === "number") minOpenInterest = Math.min(minOpenInterest ?? Number.POSITIVE_INFINITY, leg.oi);
  }
  return { maxSpreadPercent: maxSpreadPercent === null ? null : Math.round(maxSpreadPercent * 100) / 100, minOpenInterest };
}

/** Whether every leg is liquid enough to buy (unknown values pass - the radar's own filters vetted them). Pure. */
export function liquidEnough(liquidity: LegLiquidity | null | undefined): boolean {
  if (!liquidity) return true;
  if (liquidity.maxSpreadPercent !== null && liquidity.maxSpreadPercent > MAX_LEG_SPREAD_PERCENT) return false;
  if (liquidity.minOpenInterest !== null && liquidity.minOpenInterest < MIN_LEG_OPEN_INTEREST) return false;
  return true;
}

/** TradingView indicator score (indicatorRead, -1..1) a directional buy needs in its own direction. */
export const INDICATOR_CONFIRM = 0.2;
/** A range strategy (condor, butterfly) is skipped when the indicators show a trend this strong either way. */
export const INDICATOR_RANGE_MAX = 0.5;

/**
 * Confirmation: the radar's prediction and the TradingView indicators must both point the way the strategy pays.
 * Bullish = prediction UP and indicator score >= INDICATOR_CONFIRM; bearish the mirror; a range strategy needs the
 * indicators to show no strong trend; long volatility takes no side. Unknown = no buy. Pure.
 */
export function signalsAgree(strategy: StrategyType, prediction: AutoCandidate["prediction"], indicatorScore: number | null | undefined): boolean {
  const score = indicatorScore ?? null;
  switch (strategyBias(strategy)) {
    case "UP":
      return prediction?.direction === "UP" && score !== null && score >= INDICATOR_CONFIRM;
    case "DOWN":
      return prediction?.direction === "DOWN" && score !== null && score <= -INDICATOR_CONFIRM;
    case "NEUTRAL":
      return score !== null && Math.abs(score) < INDICATOR_RANGE_MAX;
    case "VOLATILITY":
      return true;
    default:
      return false;
  }
}

/**
 * The radar + TradingView confirmation applies only once the indicators have passed walk-forward validation and an
 * admin applied a weight (FeatureValidation TA_INDICATORS > 0) - "gated until validated". On 30 Oct the live
 * validation found no edge at 1 or 5 days and the indicators working against the trend reading at 10-20 days, so a
 * filter on them would only drop trades at random (or pick the wrong side).
 */
export function indicatorGateOn(): boolean {
  return env.autoPilot.requireIndicators && getFeatureWeight("TA_INDICATORS") > 0;
}

/** Market-wide inputs for the signal checks. */
export interface SignalContext {
  /**
   * Strategies auto-pilot may buy (those with a proven backtest edge - strategyEvidence.service.ts): one set for every
   * symbol, or one per scope (indices / stocks) at the user's holding period; null = any. Only gates new buys:
   * positions already open are still managed and closed as usual.
   */
  allowedStrategies?: Set<string> | ProvenStrategies | null;
  /** Today's trend per underlying (uppercased) and NIFTY's; `trends` undefined = trend check off. */
  trends?: Map<string, Trend | null>;
  marketTrend?: Trend | null;
  /** The holding period (days) the proven-edge verdicts are for - shown in the check's detail. */
  horizonDays?: number;
  /** TradingView indicator score per underlying (uppercased); undefined = indicator check off. */
  indicatorScores?: Map<string, number | null>;
  /** This account's open auto-pilot positions and today's entries per strategy; undefined = concentration check off. */
  concentration?: { open: Map<string, number>; entriesToday: Map<string, number> };
}

export interface SignalCheck {
  check: "PROVEN_EDGE" | "RISK_REWARD" | "COVERS_COSTS" | "LIQUIDITY" | "SHORT_DELTA" | "CONCENTRATION" | "TREND" | "RADAR_AND_INDICATORS";
  pass: boolean;
  detail: string;
}

/** Every signal check a setup must pass before auto-pilot buys it, with why. Pure. */
export function signalChecks(opp: AutoCandidate, ctx: SignalContext): SignalCheck[] {
  const symbol = opp.symbol.toUpperCase();
  const checks: SignalCheck[] = [];
  if (ctx.allowedStrategies) {
    const scope = scopeOf(symbol);
    const allowed = ctx.allowedStrategies instanceof Set ? ctx.allowedStrategies : ctx.allowedStrategies[scope];
    const pass = allowed.has(opp.strategy);
    const where = ctx.allowedStrategies instanceof Set ? "" : ` on ${scope === "INDEX" ? "indices" : "stocks"}`;
    const over = ctx.horizonDays ? ` over a ${ctx.horizonDays}-day hold` : "";
    checks.push({ check: "PROVEN_EDGE", pass, detail: pass ? `Backtest verdict EDGE${where}${over}` : `No proven profit after costs${where}${over}` });
  }
  const rr = opp.maxLoss && opp.maxProfit ? Math.round((Math.abs(opp.maxLoss) / opp.maxProfit) * 100) / 100 : null;
  const limit = riskRewardLimit(opp.strategy);
  const provenShape = limit !== MAX_RISK_TO_REWARD ? " - the backtested layout's ratio" : "";
  checks.push({ check: "RISK_REWARD", pass: rewardWorthRisk(opp.maxLoss, opp.maxProfit, opp.strategy), detail: rr === null ? "Upside not capped / unknown" : `Risks ${rr}x the max profit (limit ${limit}x${provenShape})` });
  if (opp.targetPnl !== undefined && opp.roundTripCost !== undefined) {
    checks.push({
      check: "COVERS_COSTS",
      pass: targetCoversCost(opp.targetPnl, opp.roundTripCost),
      detail: opp.targetPnl === null || opp.roundTripCost === null ? "Target or cost unknown" : `Target ₹${Math.round(opp.targetPnl)} vs ₹${Math.round(opp.roundTripCost)} spread + charges (needs ${MIN_TARGET_TO_COST}x)`,
    });
  }
  if (opp.liquidity !== undefined) {
    const liq = opp.liquidity;
    checks.push({
      check: "LIQUIDITY",
      pass: liquidEnough(liq),
      detail: liq ? `Thinnest leg: spread ${liq.maxSpreadPercent ?? "?"}% (max ${MAX_LEG_SPREAD_PERCENT}%), open interest ${liq.minOpenInterest ?? "?"} (min ${MIN_LEG_OPEN_INTEREST})` : "No option legs",
    });
  }
  if (opp.shortDelta !== undefined && opp.shortDelta !== null) {
    checks.push({
      check: "SHORT_DELTA",
      pass: opp.shortDelta <= SHORT_DELTA_CLEAR,
      detail: `Sold option's delta ${opp.shortDelta} (max ${SHORT_DELTA_CLEAR} to enter; the plan exits past ${SHORT_DELTA_EXIT})`,
    });
  }
  if (ctx.concentration) {
    const open = ctx.concentration.open.get(opp.strategy) ?? 0;
    const entries = ctx.concentration.entriesToday.get(opp.strategy) ?? 0;
    checks.push({
      check: "CONCENTRATION",
      pass: open < MAX_OPEN_PER_STRATEGY && entries < MAX_DAILY_ENTRIES_PER_STRATEGY,
      detail: `${open} open (max ${MAX_OPEN_PER_STRATEGY}) and ${entries} bought today (max ${MAX_DAILY_ENTRIES_PER_STRATEGY}) of this strategy`,
    });
  }
  if (ctx.trends) {
    const own = ctx.trends.get(symbol) ?? null;
    const market = INDEX_SYMBOLS.has(symbol) ? own : (ctx.marketTrend ?? null);
    checks.push({ check: "TREND", pass: trendAllows(opp.strategy, own, market), detail: `${symbol} today ${own ?? "unknown"}, market ${market ?? "unknown"}; strategy leans ${strategyBias(opp.strategy)}` });
  }
  if (ctx.indicatorScores) {
    const score = ctx.indicatorScores.get(symbol) ?? null;
    checks.push({
      check: "RADAR_AND_INDICATORS",
      pass: signalsAgree(opp.strategy, opp.prediction, score),
      detail: `Radar predicts ${opp.prediction?.direction ?? "unknown"}, TradingView indicators ${score === null ? "unknown" : score.toFixed(2)}; strategy leans ${strategyBias(opp.strategy)}`,
    });
  }
  return checks;
}

/** Pure: buy candidates = setups seen QUALIFIED within recentMs; prunes anything older in place. */
export function candidatesFromRecent(
  seen: Map<string, AutoCandidate & { at: number }>,
  now: number,
  recentMs = RECENT_QUALIFIED_MS
): AutoCandidate[] {
  const out: AutoCandidate[] = [];
  for (const [key, { at, ...candidate }] of seen) {
    if (now - at > recentMs) {
      seen.delete(key);
      continue;
    }
    out.push(candidate);
  }
  return out;
}

/**
 * How an account's auto-pilot decides (tradeAlertPrefs.autoPilotMode):
 * - COMPUTED (default): the app's own analysis - proven strategies from the radar, the GAP_FADE / MIDDAY_MOMENTUM
 *   rules - and no indicator input at all.
 * - INDICATOR: only the TradingView-style indicator read on 5-minute bars (indicatorEntrySignal) - none of the above.
 */
export type AutoPilotMode = "COMPUTED" | "INDICATOR";

export interface AutoPilotConfig {
  enabled: boolean;
  mode: AutoPilotMode;
  /** Infinity = no cap. */
  maxPositions: number;
  /** Ids of the paper trades this worker opened and is responsible for. */
  managedIds: string[];
  /** symbol|strategy -> epoch ms until which auto-pilot will not re-buy it (set when it closes one). */
  blocked: Record<string, number>;
  /** Underlyings (uppercased) this account may trade; null = any. tradeAlertPrefs.autoPilotSymbols. */
  symbols: Set<string> | null;
  /** P&L auto-pilot realized today (IST day key), for the daily loss limit. */
  day: { day: string; realized: number; entries?: Record<string, number> } | null;
  /** symbol|strategy -> the watchlist item auto-pilot added for it and when the setup was last seen (planAutoWatch). */
  watch: Record<string, AutoWatchEntry>;
  /** Open experiment trades auto-pilot runs by their own exit rule: trade id -> rule state. */
  experiments: Record<string, ExperimentTrade>;
}

/**
 * GAP_FADE paper experiment: fade a 0.5%+ opening gap with an ATM option, decided once the first 15 minutes are known
 * (09:30-09:45 IST), stop = the index running past the first 15 minutes' extreme, else out at 15:15. Tested on a year
 * of 5-minute data (Nov 2025 - Oct 2026, modelled premiums, full costs): profitable in both halves on NIFTY and
 * BANKNIFTY, not statistically proven (t 0.8-1.0) - so it runs only as a labelled experiment for chosen trader types.
 */
export const GAP_FADE_MIN_GAP = 0.005;
const GAP_FADE_FROM = 9 * 60 + 30;
const GAP_FADE_UNTIL = 9 * 60 + 45;
export const GAP_FADE_EXIT_AT = 15 * 60 + 15;

/** Minutes since IST midnight. Pure. */
export function istMinutes(now: number): number {
  const ist = new Date(now + 330 * 60_000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

export interface GapFadeEntry {
  optionType: "CE" | "PE";
  /** Underlying level that stops it out. */
  stop: number;
  gapPercent: number;
}

/**
 * Indices this account fades: its auto-pilot market list if set, else the index markets it chose (preferredMarkets -
 * a NIFTY-only account fades NIFTY only; "STOCKS" only = none), else every configured one. Pure.
 */
export function gapFadeSymbolsFor(configured: string[], autoPilotSymbols: Set<string> | null, preferredMarkets: string[] | null | undefined): string[] {
  if (autoPilotSymbols) return configured.filter((symbol) => autoPilotSymbols.has(symbol));
  const markets = (preferredMarkets ?? []).map((market) => market.toUpperCase());
  if (markets.length === 0) return configured;
  return configured.filter((symbol) => markets.includes(symbol));
}

/** The fade to enter now, if any: gap up -> put, gap down -> call, in the entry window only. Pure. */
export function gapFadeSignal(input: { prevClose: number | null | undefined; dayOpen: number | null | undefined; dayHigh: number | null | undefined; dayLow: number | null | undefined; minutes: number }): GapFadeEntry | null {
  const { prevClose, dayOpen, dayHigh, dayLow, minutes } = input;
  if (minutes < GAP_FADE_FROM || minutes >= GAP_FADE_UNTIL) return null;
  if (!prevClose || !dayOpen || !dayHigh || !dayLow) return null;
  const gap = dayOpen / prevClose - 1;
  const gapPercent = Math.round(gap * 10_000) / 100;
  if (gap >= GAP_FADE_MIN_GAP) return { optionType: "PE", stop: Math.round(dayHigh * 1.001 * 100) / 100, gapPercent };
  if (gap <= -GAP_FADE_MIN_GAP) return { optionType: "CE", stop: Math.round(dayLow * 0.999 * 100) / 100, gapPercent };
  return null;
}

/** Why an open gap-fade experiment closes now (its own rule only), or null. Pure. */
export function gapFadeExit(entry: Pick<GapFadeEntry, "optionType" | "stop">, underlying: number | null | undefined, minutes: number): string | null {
  if (minutes >= GAP_FADE_EXIT_AT) return "Auto-pilot: gap-fade experiment - time exit 15:15";
  if (!underlying) return null;
  if (entry.optionType === "PE" && underlying >= entry.stop) return `Auto-pilot: gap-fade experiment - stop, the gap kept running (index ${underlying} >= ${entry.stop})`;
  if (entry.optionType === "CE" && underlying <= entry.stop) return `Auto-pilot: gap-fade experiment - stop, the gap kept running (index ${underlying} <= ${entry.stop})`;
  return null;
}

/**
 * MIDDAY_MOMENTUM paper experiment, for same-day option traders on a trending index. At each half-hour checkpoint
 * 11:30-14:00 IST (entry in the 15 minutes after the checkpoint bar closes), with no momentum trade open on that index:
 * if the index is 0.3%+ from its open, moved the same way over the last 30 minutes and sits on that side of its average
 * price so far today, buy the ATM call (up) / put (down). Out when the option is up 50% (book it, then look again at
 * the next checkpoint), when the index gives back half the day's move from the entry (stop - a later checkpoint may
 * re-enter, either way), or at 15:15.
 *
 * Tested 3 Nov 2026 on 517 sessions of 5-minute data (Oct 2024 - Oct 2026, Black-Scholes at that moment's India VIX,
 * full charges + spread, one lot), against a single 12:30 entry: NIFTY ₹98,803 total vs ₹73,966 (t 1.79 per day),
 * SENSEX ₹130,417 vs ₹81,035 (t 2.32), ~1.1 trades a day, positive in both halves (the first year weaker). BANKNIFTY
 * lost in every variant (monthly expiry only - too little gamma for a few hours) and is left out; entries before 11:30
 * were unstable. Consistent, not proven - so, like GAP_FADE, a labelled experiment for chosen trader types only.
 */
export const MOMENTUM_MIN_MOVE = 0.003;
/** Checkpoint bars (IST minutes of the 5-minute bar's start): 11:30, 12:00 ... 14:00; entry while the next 15 minutes run. */
export const MOMENTUM_CHECKPOINTS = [11 * 60 + 30, 12 * 60, 12 * 60 + 30, 13 * 60, 13 * 60 + 30, 14 * 60];
export const MOMENTUM_ENTRY_DELAY = 5; // the checkpoint bar closes 5 minutes after it starts
export const MOMENTUM_ENTRY_WINDOW = 15;
const MOMENTUM_LOOKBACK_BARS = 6; // 30 minutes of 5-minute bars
const MOMENTUM_STOP_GIVEBACK = 0.5;
/** Book the option once it is worth this much more than it cost (gross), then look again at the next checkpoint. */
export const MOMENTUM_BOOK_GAIN = 0.5;
/**
 * Previous gain lock (LEGACY_GAIN_LOCK, replaced 23 Dec 2026 by MOMENTUM_GAIN_LOCK): once the option had been up
 * MOMENTUM_LOCK_ARM, it was sold if it fell MOMENTUM_LOCK_GIVEBACK from its best value. Of the loss-cutting exits tested (3 Nov, same data), the only one
 * that helped on both indices: worst drawdown NIFTY ₹36,786 -> ₹28,624, SENSEX ₹26,149 -> ₹23,964, average loss ~9%
 * smaller, total about unchanged (NIFTY ₹96,445 vs ₹98,803, SENSEX ₹132,763 vs ₹130,417). A tighter index stop and
 * a premium stop each cut the profit on one index or both.
 */
export const MOMENTUM_LOCK_ARM = 0.2;
export const MOMENTUM_LOCK_GIVEBACK = 0.25;
/** Gain lock now: once the option has been up this much, it is sold when less than MOMENTUM_KEEP of its best profit is left. */
export const MOMENTUM_KEEP_ARM = 0.1;
export const MOMENTUM_KEEP = 0.7;

/**
 * Entry guards for the midday-momentum experiment (added 2 Dec 2026 after reviewing a trader's 28 auto-pilot trades -
 * only guard 1 is ON, see MOMENTUM_GUARDS:
 * all 17 calls were bought with the prediction engine saying UP (+Rs 26,931); none of the 11 puts had it saying DOWN -
 * 6 were bought while it said UP (-Rs 7,695); three puts on one day after stops lost Rs 6,607; losers were often bought
 * after the move was already stretched). Each guard can only BLOCK an entry - none adds one. Small sample: treat as a
 * forward test, not proof.
 *   1. the prediction engine must agree: a call needs UP, a put needs DOWN (no / stale reading = no entry)
 *   2. after a losing momentum trade in a direction, no new entry in that direction on that index that day
 *   3. no entry once the index is more than MOMENTUM_MAX_MOVE from its open (the move is already stretched)
 */
export const MOMENTUM_PREDICTION_MAX_AGE_MS = 15 * 60_000;
export const MOMENTUM_MAX_MOVE = 0.005;
export const MOMENTUM_MAX_LOSSES_PER_DIRECTION = 1;
/**
 * Which guards are on. Replayed on the trader's 28 real trades (2 Dec 2026): guard 1 alone 28 -> 20 trades, net
 * Rs 19,236 -> Rs 23,915; guard 2 alone -> Rs 10,767 and guard 3 alone -> Rs 11,798 (both block the strongest call
 * winners - re-entries and trend continuation). So only guard 1 is on; 2 and 3 stay available, off, until forward
 * data supports them.
 * 1-year model test (2 Dec 2026, research/options/autotrade_rules.py): guard 2 for CALLS passed the pre-registered rule
 * only barely (holdout calls removed: 21 trades, -Rs 61) while on the real trades it would block +Rs 10,890 of calls -
 * kept OFF. No filter passed for puts.
 */
export const MOMENTUM_GUARDS = Object.freeze({ requirePrediction: true, oneLosingTryPerDirection: false, maxMoveFromOpen: false });

/** Why a midday-momentum entry is blocked by the guards, or null when it may proceed. Pure. */
export function momentumGuardBlock(input: { optionType: "CE" | "PE"; moveFromOpen: number; prediction: { direction: string } | null; lossesTodaySameDirection: number },
  guards: { requirePrediction: boolean; oneLosingTryPerDirection: boolean; maxMoveFromOpen: boolean } = MOMENTUM_GUARDS): string | null {
  const want = input.optionType === "CE" ? "UP" : "DOWN";
  if (guards.requirePrediction && input.prediction?.direction !== want)
    return `prediction engine says ${input.prediction?.direction ?? "nothing (no fresh reading)"} - a ${input.optionType === "CE" ? "call" : "put"} needs ${want}`;
  if (guards.oneLosingTryPerDirection && input.lossesTodaySameDirection >= MOMENTUM_MAX_LOSSES_PER_DIRECTION)
    return `already ${input.lossesTodaySameDirection} losing ${input.optionType} momentum trade(s) on this index today - no more in this direction`;
  if (guards.maxMoveFromOpen && Math.abs(input.moveFromOpen) > MOMENTUM_MAX_MOVE)
    return `index already ${(Math.abs(input.moveFromOpen) * 100).toFixed(2)}% from its open (limit ${(MOMENTUM_MAX_MOVE * 100).toFixed(1)}%) - the move is stretched`;
  return null;
}

/** The checkpoint whose entry window `minutes` falls in, or null. Pure. */
export function momentumCheckpoint(minutes: number, checkpoints: readonly number[] = MOMENTUM_CHECKPOINTS): number | null {
  return checkpoints.find((cp) => minutes >= cp + MOMENTUM_ENTRY_DELAY && minutes < cp + MOMENTUM_ENTRY_DELAY + MOMENTUM_ENTRY_WINDOW) ?? null;
}

/**
 * The momentum entry now, if any. `closes`: today's closed 5-minute bars' closes since 09:15, in order; needs the
 * session mostly covered (a restart that lost the morning skips the day rather than average half of it). Pure.
 */
export function middayMomentumSignal(input: { dayOpen: number | null | undefined; price: number | null | undefined; closes: number[]; minutes: number; checkpoints?: readonly number[] }): GapFadeEntry | null {
  const { dayOpen, price, closes, minutes } = input;
  if (momentumCheckpoint(minutes, input.checkpoints) === null) return null;
  if (!dayOpen || !price || !(dayOpen > 0) || !(price > 0)) return null;
  const expectedBars = Math.floor((minutes - (9 * 60 + 15)) / 5);
  if (closes.length < Math.max(MOMENTUM_LOOKBACK_BARS + 1, Math.floor(expectedBars * 0.8))) return null;
  const move = price / dayOpen - 1;
  const recent = price / closes[closes.length - 1 - MOMENTUM_LOOKBACK_BARS] - 1;
  const average = closes.reduce((sum, close) => sum + close, 0) / closes.length;
  const giveBack = MOMENTUM_STOP_GIVEBACK * Math.max(Math.abs(price - dayOpen), price * 0.002);
  const gapPercent = Math.round(move * 10_000) / 100;
  if (move >= MOMENTUM_MIN_MOVE && recent > 0 && price > average) return { optionType: "CE", stop: Math.round((price - giveBack) * 100) / 100, gapPercent };
  if (move <= -MOMENTUM_MIN_MOVE && recent < 0 && price < average) return { optionType: "PE", stop: Math.round((price + giveBack) * 100) / 100, gapPercent };
  return null;
}

/**
 * The midday-momentum gain lock. LEGACY: armed at +20%, exits on a 25% fall of the WHOLE premium from its best, which
 * fires below the entry (best +20% -> exit at -10%). PROFIT_RETENTION: keeps `retention` of the best net gain
 * (services/profitProtection). In use since 23 Dec 2026 (owner: trades in profit must not end in a loss): MOMENTUM_GAIN_LOCK.
 * Replayed that day on real 1-minute NIFTY option prices (Oct 2024 - Oct 2026, 1 lot, charges + 0.25% each side, without
 * the prediction guard): trades up 10%+ that still ended in a loss 132 -> 18, win rate 36% -> 61%, net -Rs 99,008 ->
 * -Rs 51,009, better in both the older and the newer part. The midday entry itself still LOSES on real prices.
 */
export type MomentumGainLock = { mode: "LEGACY" } | { mode: "PROFIT_RETENTION"; retention: number; armAtGain?: number; costGain?: number };
export const LEGACY_GAIN_LOCK: MomentumGainLock = Object.freeze({ mode: "LEGACY" });
export const MOMENTUM_GAIN_LOCK = Object.freeze({ mode: "PROFIT_RETENTION", retention: MOMENTUM_KEEP, armAtGain: MOMENTUM_KEEP_ARM } as const);

/**
 * Why an open midday-momentum experiment closes now (its own rule only), or null. `gain` / `peakGain`: gross P&L now
 * and at its best, as a share of the premium paid. Pure.
 */
export function middayMomentumExit(entry: Pick<GapFadeEntry, "optionType" | "stop">, underlying: number | null | undefined, minutes: number, gain: number | null = null, peakGain: number | null = null, lock: MomentumGainLock = MOMENTUM_GAIN_LOCK): string | null {
  if (minutes >= GAP_FADE_EXIT_AT) return "Auto-pilot: midday-momentum experiment - time exit 15:15";
  if (gain !== null && gain >= MOMENTUM_BOOK_GAIN) return `Auto-pilot: midday-momentum experiment - book profit, the option is up ${Math.round(gain * 100)}%`;
  if (lock.mode === "PROFIT_RETENTION" && gain !== null && peakGain !== null) {
    const floor = profitRetentionGainFloor(peakGain, lock.retention, lock.costGain ?? 0, lock.armAtGain ?? MOMENTUM_LOCK_ARM);
    if (floor !== null && gain <= floor) return `Auto-pilot: midday-momentum experiment - protect profit, kept ${Math.round(lock.retention * 100)}% of the best net gain (best +${Math.round(peakGain * 100)}% -> ${gain >= 0 ? "+" : ""}${Math.round(gain * 100)}%)`;
  } else if (gain !== null && peakGain !== null && peakGain >= MOMENTUM_LOCK_ARM && 1 + gain <= (1 - MOMENTUM_LOCK_GIVEBACK) * (1 + peakGain)) {
    return `Auto-pilot: midday-momentum experiment - lock the gain, the option fell ${Math.round(MOMENTUM_LOCK_GIVEBACK * 100)}% from its best (+${Math.round(peakGain * 100)}% -> ${gain >= 0 ? "+" : ""}${Math.round(gain * 100)}%)`;
  }
  if (!underlying) return null;
  if (entry.optionType === "CE" && underlying <= entry.stop) return `Auto-pilot: midday-momentum experiment - stop, the index gave back half the move (${underlying} <= ${entry.stop})`;
  if (entry.optionType === "PE" && underlying >= entry.stop) return `Auto-pilot: midday-momentum experiment - stop, the index gave back half the move (${underlying} >= ${entry.stop})`;
  return null;
}

export type ExperimentName = "GAP_FADE" | "MIDDAY_MOMENTUM" | "INDICATOR";
const EXPERIMENT_NAMES: ReadonlySet<string> = new Set<ExperimentName>(["GAP_FADE", "MIDDAY_MOMENTUM", "INDICATOR"]);

/**
 * INDICATOR mode (AutoPilotMode): trade only on the TradingView-style indicator read (indicatorRead: EMA 20/50, RSI 14,
 * MACD 12/26/9, ADX/DMI 14, Supertrend 10/3, Bollinger 20/2 -> one score -1..1) of the index's last 120 5-minute bars.
 * Score >= +0.5 buys the ATM call, <= -0.5 the ATM put (09:45-14:30, one open per index); out at +50% (book), -30%
 * (stop) or 15:15; after an exit the index waits 15 minutes. Tested 3 Nov 2026 on 517 sessions of 5-minute data
 * (Black-Scholes at that moment's India VIX, full charges + spread, one lot): NIFTY +₹1,12,649 (t 1.35), SENSEX
 * +₹1,23,904 (t 1.42), positive in both halves; BANKNIFTY -₹64,304 (left out by default). Stricter scores and exiting
 * on a score flip were weaker or unstable.
 */
export const INDICATOR_ENTRY_SCORE = 0.5;
const INDICATOR_FROM = 9 * 60 + 45;
const INDICATOR_UNTIL = 14 * 60 + 30;
export const INDICATOR_BOOK_GAIN = 0.5;
export const INDICATOR_STOP_LOSS = 0.3;
export const INDICATOR_COOLDOWN_MS = 15 * 60_000;
const INDICATOR_BARS = 120;

/**
 * One losing try per direction per day, INDICATOR calls only (added 2 Dec 2026, research/options CHANGELOG): after a
 * losing indicator CALL on an index today, no more indicator calls on it that day. Pre-registered test
 * (autotrade-rules-preregistration-2026-12-02.json, model option prices): the calls it removes lost in discovery
 * (80 trades, -Rs 7,142) and in the holdout (78, -Rs 8,305) on the 15-minute replay, and again on the live 5-minute
 * signal, 30 Sep - 2 Dec 2026 (54, -Rs 863). Puts: no filter passed, so none is applied. "Skip expiry day" passed on
 * 15-minute bars but its removed calls MADE Rs 5,592 on the 5-minute signal - not applied.
 */
export const INDICATOR_ONE_LOSING_TRY = Object.freeze({ CE: true, PE: false });

/** Why an indicator entry is blocked by the one-losing-try rule, or null. Pure. */
export function indicatorGuardBlock(optionType: "CE" | "PE", lossesTodaySameDirection: number, rule: { CE: boolean; PE: boolean } = INDICATOR_ONE_LOSING_TRY): string | null {
  return rule[optionType] && lossesTodaySameDirection >= 1
    ? `already ${lossesTodaySameDirection} losing indicator ${optionType === "CE" ? "call" : "put"}${lossesTodaySameDirection > 1 ? "s" : ""} on this index today - no more ${optionType === "CE" ? "calls" : "puts"} today`
    : null;
}

/** Losing auto-pilot trades of one experiment, index and option type opened today (IST). */
export async function lossesTodayFor(userId: string, experiment: ExperimentName, symbol: string, optionType: "CE" | "PE", now: number): Promise<number> {
  const today = istDateKey(new Date(now));
  return (await trackedTradeRepository.findByUser(userId, 100)).filter((trade) => trade.sourceStrategy === experiment && trade.underlyingSymbol.toUpperCase() === symbol &&
    istDateKey(trade.openedAt) === today && trade.realizedPnl !== null && trade.realizedPnl < 0 && Array.isArray(trade.legs) && (trade.legs as Array<{ optionType?: string }>)[0]?.optionType === optionType).length;
}

/** The indicator entry now, if any: CE on a bullish read, PE on a bearish one, in the entry hours only. Pure. */
export function indicatorEntrySignal(score: number | null | undefined, minutes: number): "CE" | "PE" | null {
  if (score === null || score === undefined || minutes < INDICATOR_FROM || minutes > INDICATOR_UNTIL) return null;
  if (score >= INDICATOR_ENTRY_SCORE) return "CE";
  if (score <= -INDICATOR_ENTRY_SCORE) return "PE";
  return null;
}

/** Why an open indicator trade closes now, or null. `gain`: gross P&L / premium paid. Pure. */
export function indicatorExit(gain: number | null, minutes: number): string | null {
  if (minutes >= GAP_FADE_EXIT_AT) return "Auto-pilot: indicator trade - time exit 15:15";
  if (gain === null) return null;
  if (gain >= INDICATOR_BOOK_GAIN) return `Auto-pilot: indicator trade - book profit, the option is up ${Math.round(gain * 100)}%`;
  if (gain <= -INDICATOR_STOP_LOSS) return `Auto-pilot: indicator trade - stop, the option is down ${Math.round(-gain * 100)}%`;
  return null;
}

/** The suggestion an indicator read gives (shown to INDICATOR-mode users), with why. Pure. */
export function indicatorSuggestion(read: IndicatorReadDto | null, minutes: number): { action: "BUY_CALL" | "BUY_PUT" | "WAIT"; reason: string } {
  if (!read) return { action: "WAIT", reason: "Not enough 5-minute bars yet for the indicators" };
  const lean = read.score >= INDICATOR_ENTRY_SCORE ? "bullish" : read.score <= -INDICATOR_ENTRY_SCORE ? "bearish" : null;
  if (!lean) return { action: "WAIT", reason: `Indicator score ${read.score.toFixed(2)} - needs ${INDICATOR_ENTRY_SCORE} or more either way` };
  if (minutes < INDICATOR_FROM || minutes > INDICATOR_UNTIL) return { action: "WAIT", reason: `Indicators ${lean} (${read.score.toFixed(2)}), outside the 09:45-14:30 entry hours` };
  return lean === "bullish"
    ? { action: "BUY_CALL", reason: `Indicators bullish (${read.score.toFixed(2)}) - ATM call, book +${INDICATOR_BOOK_GAIN * 100}%, stop -${INDICATOR_STOP_LOSS * 100}%, out by 15:15` }
    : { action: "BUY_PUT", reason: `Indicators bearish (${read.score.toFixed(2)}) - ATM put, book +${INDICATOR_BOOK_GAIN * 100}%, stop -${INDICATOR_STOP_LOSS * 100}%, out by 15:15` };
}

/** The indicator read of a symbol's last INDICATOR_BARS 5-minute bars (stored candles + live bars); null without enough. */
export async function intradayIndicatorRead(symbol: string, now: number): Promise<IndicatorReadDto | null> {
  try {
    const key = keyForUnderlyingSymbol(symbol);
    const instrument = await instrumentRepository.findBySymbol(symbol);
    if (!key || !instrument) return null;
    const stored = (await candleRepository.findRange(instrument.id, "5minute", new Date(now - 7 * 86_400_000), new Date(now))).map((row) => ({ timestamp: row.timestamp, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close), volume: null }));
    const bars = mergeLiveBars(stored, liveBarStore.getBars(key, 5, now), 5, now).slice(-INDICATOR_BARS);
    return indicatorRead(bars.map((bar) => ({ high: bar.high, low: bar.low, close: bar.close })));
  } catch (err) {
    logger.warn({ err, symbol }, "Indicator mode: 5-minute indicator read unavailable");
    return null;
  }
}

function readExperiments(raw: unknown): Record<string, ExperimentTrade> {
  const out: Record<string, ExperimentTrade> = {};
  if (raw && typeof raw === "object") {
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const v = value as Partial<ExperimentTrade>;
      if (v?.name && EXPERIMENT_NAMES.has(v.name) && (v.optionType === "CE" || v.optionType === "PE") && typeof v.stop === "number" && typeof v.symbol === "string") out[id] = { name: v.name, optionType: v.optionType, stop: v.stop, symbol: v.symbol };
    }
  }
  return out;
}

export interface ExperimentTrade {
  name: ExperimentName;
  optionType: "CE" | "PE";
  stop: number;
  symbol: string;
}

function readWatch(raw: unknown): Record<string, AutoWatchEntry> {
  const out: Record<string, AutoWatchEntry> = {};
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const entry = value as { id?: unknown; lastSeen?: unknown };
      if (typeof entry?.id === "string" && typeof entry.lastSeen === "number") out[key] = { id: entry.id, lastSeen: entry.lastSeen };
    }
  }
  return out;
}

/**
 * Auto-watch: a setup auto-pilot would buy once it turns READY - proven for the user's holding period and market, in a
 * market the account trades, risk worth the reward - is put on the user's watchlist meanwhile, so a radar full of
 * WATCH shows what auto-pilot is waiting on instead of looking idle. Bought, or gone from the radar for
 * AUTO_WATCH_STALE_MS, and auto-pilot takes it off again. Only items it added are ever removed.
 */
/** Default: no cap (AUTO_PILOT_MAX_AUTO_WATCH > 0 sets one). */
export const AUTO_WATCH_MAX = env.autoPilot.maxAutoWatch > 0 ? env.autoPilot.maxAutoWatch : Number.POSITIVE_INFINITY;
export const AUTO_WATCH_STALE_MS = 60 * 60_000;

export interface AutoWatchEntry {
  /** The watchlist item id. */
  id: string;
  lastSeen: number;
}

/** Which watchable setups to add, which tracked items to remove, and the tracking after. Pure. */
export function planAutoWatch(input: {
  watchable: Array<{ key: string; score: number }>;
  tracked: Record<string, AutoWatchEntry>;
  /** symbol|strategy of every position the user holds now (bought = no longer a watch). */
  heldKeys: Set<string>;
  now: number;
  max?: number;
}): { add: string[]; remove: Array<{ key: string; id: string }>; tracked: Record<string, AutoWatchEntry> } {
  const max = input.max ?? AUTO_WATCH_MAX;
  const visible = new Set(input.watchable.map((item) => item.key));
  const tracked: Record<string, AutoWatchEntry> = {};
  const remove: Array<{ key: string; id: string }> = [];
  for (const [key, entry] of Object.entries(input.tracked)) {
    const lastSeen = visible.has(key) ? input.now : entry.lastSeen;
    if (input.heldKeys.has(key) || input.now - lastSeen > AUTO_WATCH_STALE_MS) remove.push({ key, id: entry.id });
    else tracked[key] = { id: entry.id, lastSeen };
  }
  const add: string[] = [];
  for (const { key } of [...input.watchable].sort((a, b) => b.score - a.score)) {
    if (Object.keys(tracked).length + add.length >= max) break;
    if (tracked[key] || input.heldKeys.has(key) || add.includes(key)) continue;
    add.push(key);
  }
  return { add, remove, tracked };
}

/**
 * The index markets an account trades, kept on its watchlist by auto-pilot whatever the radar shows: an index account
 * on a day with no qualifying structure otherwise had an empty watchlist and no sign auto-pilot was working. Its
 * auto-pilot list if set, else the index markets among its preferences; no preference = none pinned. Pure.
 */
export function pinnedIndexMarkets(autoPilotSymbols: Set<string> | null, preferredMarkets: string[] | null | undefined): string[] {
  const source = autoPilotSymbols ? [...autoPilotSymbols] : (preferredMarkets ?? []).map((market) => market.toUpperCase());
  return source.filter((symbol) => INDEX_SYMBOLS.has(symbol));
}

/** Reads a user's auto-pilot settings from their tradeAlertPrefs JSON (all optional, safe defaults). */
export function readConfig(user: Pick<User, "tradeAlertPrefs">): AutoPilotConfig {
  const prefs = (user.tradeAlertPrefs ?? {}) as Record<string, unknown>;
  const maxRaw = Number(prefs.autoPilotMaxPositions);
  // No cap unless one is set (per account, or AUTO_PILOT_MAX_POSITIONS > 0): Infinity = unlimited.
  const maxPositions = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : env.autoPilot.maxPositionsPerUser > 0 ? env.autoPilot.maxPositionsPerUser : Number.POSITIVE_INFINITY;
  const managedIds = Array.isArray(prefs.autoPilotTradeIds) ? (prefs.autoPilotTradeIds as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const blocked: Record<string, number> = {};
  if (prefs.autoPilotBlocked && typeof prefs.autoPilotBlocked === "object") {
    for (const [key, until] of Object.entries(prefs.autoPilotBlocked as Record<string, unknown>)) if (typeof until === "number") blocked[key] = until;
  }
  const symbolList = Array.isArray(prefs.autoPilotSymbols) ? (prefs.autoPilotSymbols as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  const dayRaw = prefs.autoPilotDay as { day?: unknown; realized?: unknown; entries?: unknown } | undefined;
  const entries: Record<string, number> = {};
  if (dayRaw?.entries && typeof dayRaw.entries === "object") {
    for (const [strategy, count] of Object.entries(dayRaw.entries as Record<string, unknown>)) if (typeof count === "number") entries[strategy] = count;
  }
  const day = dayRaw && typeof dayRaw.day === "string" && typeof dayRaw.realized === "number" ? { day: dayRaw.day, realized: dayRaw.realized, entries } : null;
  return {
    enabled: prefs.autoPilotEnabled === true,
    mode: prefs.autoPilotMode === "INDICATOR" ? "INDICATOR" : "COMPUTED",
    maxPositions,
    managedIds,
    blocked,
    symbols: symbolList.length ? new Set(symbolList.map((s) => s.trim().toUpperCase())) : null,
    day,
    watch: readWatch(prefs.autoPilotWatch),
    experiments: readExperiments(prefs.autoPilotExperiments),
  };
}

/** After a winning auto-close, the same symbol + strategy waits this long before auto-pilot may buy it again. */
export const REENTRY_AFTER_PROFIT_MS = 30 * 60_000;
const IST_OFFSET_MS = 330 * 60_000;

/**
 * Until when auto-pilot must not re-buy a setup it just closed. Without this it re-bought the identical setup on the
 * next pass: scalper accounts bought, got stopped out and re-bought the same spread five times in 16 minutes, paying
 * spread and charges on every round. After a loss: not again today (IST). After a profit: REENTRY_AFTER_PROFIT_MS. Pure.
 */
export function reentryBlockedUntil(realized: number | null | undefined, now: number): number {
  if (realized !== null && realized !== undefined && realized > 0) return now + REENTRY_AFTER_PROFIT_MS;
  const istNow = now + IST_OFFSET_MS;
  return istNow - (istNow % 86_400_000) + 86_400_000 - IST_OFFSET_MS; // next IST midnight
}

export interface ManagedPosition {
  id: string;
  /** The position's strategy - counted against MAX_OPEN_PER_STRATEGY (experiments are not). */
  strategy?: string;
  /** The monitor's latest recommendation action. */
  recommendation: string;
  monitorStatus?: string;
  /** Open P&L after charges for the lots still open; null when unpriced. */
  netPnl?: number | null;
  /** Best P&L after charges seen while open. */
  peakNet?: number | null;
  /** Estimated charges for the lots still open. */
  charges?: number;
  /** Prices are stale - the profit-taking rules wait for a fresh price before acting on it. */
  dataStale?: boolean;
  /** The plan's target and stop for the lots still open (target > 0, stop < 0); null/undefined = unknown. */
  targetPnl?: number | null;
  stopPnl?: number | null;
  /** An experiment trade: only its own rule closes it - the close reason, or null to keep it. */
  experimentExit?: string | null;
  /**
   * What the position was down the moment it was bought (bid/ask spread + charges, lots still open). The stop and the
   * warning cut are measured from there - a market move, not the cost of entering.
   */
  entryCost?: number;
}

/** The loss at which auto-pilot cuts: STOP_TO_TARGET x the target, or the plan's stop if that is nearer. Null = unknown. Pure. */
export function stopLossFor(targetPnl: number | null | undefined, stopPnl: number | null | undefined): number | null {
  const fromTarget = targetPnl && targetPnl > 0 ? STOP_TO_TARGET * targetPnl : null;
  const fromPlan = stopPnl && stopPnl < 0 ? -stopPnl : null;
  if (fromTarget === null) return fromPlan;
  return fromPlan === null ? fromTarget : Math.min(fromTarget, fromPlan);
}

/** Why auto-pilot would close this position now, or null to keep it. Pure. */
export function closeReason(trade: ManagedPosition): string | null {
  // An experiment is judged on the rule being tested - the generic stop / target / monitor warnings would change it.
  if (trade.experimentExit !== undefined) return trade.experimentExit;
  if (CLOSE_ACTIONS.has(trade.recommendation)) return `Auto-pilot: plan said ${trade.recommendation}`;
  const net = trade.netPnl ?? null;
  if (trade.dataStale || net === null) return null;
  const stop = stopLossFor(trade.targetPnl, trade.stopPnl);
  const entryCost = trade.entryCost ?? 0;
  if (stop !== null && net <= -(stop + entryCost)) return `Auto-pilot: cut loss - stop hit (₹${Math.round(-net)} loss, stop ₹${Math.round(stop)} beyond ₹${Math.round(entryCost)} entry cost)`;
  if (trade.targetPnl && trade.targetPnl > 0 && net >= trade.targetPnl) return `Auto-pilot: book profit - target ₹${Math.round(trade.targetPnl)} reached`;
  if (isFlagged(trade.recommendation, trade.monitorStatus)) {
    const flag = CAUTION_ACTIONS.has(trade.recommendation) ? trade.recommendation : trade.monitorStatus;
    if (net > 0) return `Auto-pilot: protect profit - ${flag} while in profit`;
    // A small loss on a warning is mostly the entry cost and noise: the stop decides until half of it is gone.
    if (stop !== null && net > -(WARNING_CUT_STOP_FRACTION * stop + entryCost)) return null;
    return `Auto-pilot: cut loss - ${flag}`;
  }
  const peak = trade.peakNet ?? null;
  const armAt = Math.max(GIVEBACK_ARM_CHARGES * (trade.charges ?? 0), trade.targetPnl && trade.targetPnl > 0 ? GIVEBACK_ARM_TARGET_FRACTION * trade.targetPnl : 0, 1);
  if (peak !== null && peak >= armAt && net <= peak * (1 - GIVEBACK_FRACTION)) {
    return `Auto-pilot: protect profit - gave back ${Math.round((1 - net / peak) * 100)}% of the peak`;
  }
  return null;
}

/**
 * The exit levels auto-pilot actually manages a position by (closeReason / the experiment rules), in rupees of P&L
 * after charges for the lots still open - the trade's stored exitPlan is the radar's plan, usually much wider. Shown on
 * the trade so the stop / target on screen are the ones that will fire.
 */
export interface AutoPilotLevels {
  /** PLAN = the generic rules (stop / target / give-back); otherwise the experiment whose own rule runs it. */
  rule: "PLAN" | ExperimentName;
  /** Net P&L at which it books the profit; null = no fixed target. */
  targetNetPnl: number | null;
  /** Net P&L (negative) at which it cuts the loss; null = no P&L stop (index stop / time exit only). */
  stopNetPnl: number | null;
  /** Experiments: the index level that stops it out; null = none. */
  indexStop: number | null;
  /** Experiments: same-day exit time (IST). */
  timeExit: string | null;
  detail: string;
}

type LevelsTrade = { exitPlan: unknown; lots: number; exitedLots: number; legs: unknown; chargesEstimate: number | null };

/** Auto-pilot's own stop / target for one of its positions. Pure. */
export function autoPilotLevels(trade: LevelsTrade, experiment?: ExperimentTrade | null): AutoPilotLevels {
  const openLots = Math.max(0, trade.lots - trade.exitedLots);
  const charges = trade.chargesEstimate && trade.lots > 0 ? (trade.chargesEstimate * openLots) / trade.lots : 0;
  const rupees = (x: number | null) => (x === null ? null : Math.round(x));
  const inr = (x: number) => `₹${Math.round(Math.abs(x)).toLocaleString("en-IN")}`;
  if (experiment) {
    const legs = Array.isArray(trade.legs) ? (trade.legs as Array<{ action?: string; entryPrice?: number | null; ltp?: number; lotSize?: number; optionType?: string }>) : [];
    const paid = legs.filter((leg) => leg.action === "BUY" && leg.optionType !== "EQ").reduce((sum, leg) => sum + (leg.entryPrice ?? leg.ltp ?? 0) * (leg.lotSize ?? 1), 0) * openLots;
    const at = (gain: number) => (paid > 0 ? gain * paid - charges : null);
    const side = experiment.optionType === "CE" ? "below" : "above";
    if (experiment.name === "INDICATOR") {
      const target = at(INDICATOR_BOOK_GAIN);
      const stop = at(-INDICATOR_STOP_LOSS);
      return { rule: "INDICATOR", targetNetPnl: rupees(target), stopNetPnl: rupees(stop), indexStop: null, timeExit: "15:15", detail: `Indicator trade: book at +${INDICATOR_BOOK_GAIN * 100}% on the option${target === null ? "" : ` (${inr(target)})`}, stop at -${INDICATOR_STOP_LOSS * 100}%${stop === null ? "" : ` (-${inr(stop)})`}, out by 15:15` };
    }
    if (experiment.name === "MIDDAY_MOMENTUM") {
      const target = at(MOMENTUM_BOOK_GAIN);
      return { rule: "MIDDAY_MOMENTUM", targetNetPnl: rupees(target), stopNetPnl: null, indexStop: experiment.stop, timeExit: "15:15", detail: `Midday momentum: book at +${MOMENTUM_BOOK_GAIN * 100}% on the option${target === null ? "" : ` (${inr(target)})`}; once up ${MOMENTUM_KEEP_ARM * 100}%, sold when less than ${MOMENTUM_KEEP * 100}% of its best profit is left; stop if ${experiment.symbol} goes ${side} ${experiment.stop}; out by 15:15` };
    }
    return { rule: experiment.name, targetNetPnl: null, stopNetPnl: null, indexStop: experiment.stop, timeExit: "15:15", detail: `Gap fade: stop if ${experiment.symbol} goes ${side} ${experiment.stop}, else out at 15:15` };
  }
  const { targetPnl, stopPnl } = planLevels(trade.exitPlan, openLots);
  const stop = stopLossFor(targetPnl, stopPnl);
  const entryCost = entrySpread(trade.legs, openLots) + charges;
  const stopNet = stop === null ? null : -(stop + entryCost);
  const target = targetPnl && targetPnl > 0 ? targetPnl : null;
  const parts = [
    target !== null ? `book profit at ${inr(target)}` : null,
    stopNet !== null ? `cut the loss at -${inr(stopNet)} (${inr(stop!)} stop + ${inr(entryCost)} spread and charges paid to enter)` : null,
    target !== null ? `after a peak of ${inr(Math.max(GIVEBACK_ARM_CHARGES * charges, GIVEBACK_ARM_TARGET_FRACTION * target, 1))}+, close if ${GIVEBACK_FRACTION * 100}% of it is given back` : null,
  ].filter(Boolean);
  return { rule: "PLAN", targetNetPnl: rupees(target), stopNetPnl: rupees(stopNet), indexStop: null, timeExit: null, detail: parts.length ? `Auto-pilot will ${parts.join("; ")}` : "Auto-pilot: target and stop unknown - closes on the monitor's exit call" };
}

type OwnTrade = Pick<TrackedTrade, "legs" | "entryFills" | "verification" | "pausedAt">;

/**
 * Whether auto-pilot may close a trade the user bought themselves. Never one that may be real at their broker (matched to
 * broker positions, or entered at prices they typed) - closing it here would leave the real one open unwatched - nor one
 * whose monitoring they paused, nor one built on shares they already own. Pure.
 */
export function mayCloseOwnTrade(trade: OwnTrade): boolean {
  if (trade.verification === "BROKER_MATCHED" || trade.pausedAt) return false;
  if (Array.isArray(trade.entryFills) && (trade.entryFills as Array<{ source?: string }>).some((fill) => fill?.source === "USER_REPORTED")) return false;
  return !(Array.isArray(trade.legs) && (trade.legs as Array<{ existingPosition?: boolean }>).some((leg) => leg?.existingPosition));
}

/** Why auto-pilot closes a user's own trade now, or null: only its plan's exit advice (target, stop, protect profit, time). Pure. */
export function ownTradeExit(trade: OwnTrade & Pick<TrackedTrade, "recommendation">): string | null {
  return CLOSE_ACTIONS.has(trade.recommendation) && mayCloseOwnTrade(trade) ? `Auto-pilot: your trade's plan said ${trade.recommendation}` : null;
}

/** The plan's own target and stop, for a trade the user bought and auto-pilot will close. Pure. */
export function ownTradeLevels(trade: LevelsTrade): AutoPilotLevels {
  const { targetPnl, stopPnl } = planLevels(trade.exitPlan, Math.max(0, trade.lots - trade.exitedLots));
  const rounded = (x: number | null) => (x === null ? null : Math.round(x));
  return { rule: "PLAN", targetNetPnl: rounded(targetPnl), stopNetPnl: rounded(stopPnl), indexStop: null, timeExit: null, detail: "Auto-pilot will close this trade when its plan says to exit" };
}

/**
 * Sets `autoPilot` on each trade auto-pilot manages for this user (open ones it opened, and the user's own
 * ones it may close while it is on); others get null. For the
 * trade list / detail and the admin pages.
 */
export async function withAutoPilotLevels<T extends LevelsTrade & { id: string; autoPilot?: AutoPilotLevels | null }>(userId: string, trades: T[]): Promise<T[]> {
  if (!Array.isArray(trades) || trades.length === 0) return trades;
  const user = await userRepository.findById(userId).catch(() => null);
  if (!user) return trades;
  const cfg = readConfig(user);
  const managed = new Set(cfg.managedIds);
  const open = cfg.enabled ? await trackedTradeRepository.findOpenByUser(userId).catch(() => []) : [];
  const ownOpen = new Set(open.filter((trade) => !managed.has(trade.id) && mayCloseOwnTrade(trade)).map((trade) => trade.id));
  for (const trade of trades) {
    const experiment = cfg.experiments[trade.id];
    trade.autoPilot = managed.has(trade.id) || experiment ? autoPilotLevels(trade, experiment)
      : cfg.enabled && ownOpen.has(trade.id) ? ownTradeLevels(trade) : null;
  }
  return trades;
}

export interface AutoPlanInput extends SignalContext {
  /** The worker's own open positions, with the monitor's latest recommendation and P&L. */
  managedOpen: ManagedPosition[];
  /** Setups the radar rates actionable (QUALIFIED/READY) for this user. */
  qualified: AutoCandidate[];
  /** symbol|strategy of every open position the user holds - never auto-buy a duplicate. */
  openKeys: Set<string>;
  maxPositions: number;
  /**
   * Symbols (uppercased) on the user's watchlist. When slots are scarce, a qualifying setup on a
   * watchlisted symbol is preferred over one that is not. This only reorders which qualifying setups
   * are taken first - it never makes a non-qualifying (not READY) setup eligible.
   */
  watchlistSymbols?: Set<string>;
  /** symbol|strategy keys (uppercased symbol) auto-pilot closed recently and must not re-buy yet. */
  blockedKeys?: Set<string>;
  /** Underlyings (uppercased) this account may trade; null/undefined = any. */
  allowedSymbols?: Set<string> | null;
  /** How many accounts already hold auto-pilot positions on each underlying (uppercased), and the cap. */
  holders?: Map<string, number>;
  maxHoldersPerSymbol?: number;
  /** Day's loss limit reached - manage and close, but buy nothing. */
  buyingPaused?: boolean;
  /** New auto-pilot entries per strategy so far today (IST); undefined = none. */
  entriesToday?: Record<string, number>;
}
export interface AutoPlan {
  closes: string[];
  /** Why each id in `closes` is being closed - recorded as the trade's close reason. */
  closeReasons: Record<string, string>;
  buys: Array<{ symbol: string; strategy: StrategyType }>;
}

/**
 * Pure decision core - no I/O, fully unit-testable. Closes first (which frees
 * slots), then buys up to the per-user cap, skipping anything the user already
 * holds. Only the worker's own trades are ever closed.
 */
export function planAutoActions(input: AutoPlanInput): AutoPlan {
  const closeReasons: Record<string, string> = {};
  for (const trade of input.managedOpen) {
    const reason = closeReason(trade);
    if (reason) closeReasons[trade.id] = reason;
  }
  const closes = Object.keys(closeReasons);
  const stayingOpen = input.managedOpen.length - closes.length;
  let slots = Math.max(0, input.maxPositions - stayingOpen);
  const buys: Array<{ symbol: string; strategy: StrategyType }> = [];
  const taken = new Set(input.openKeys);
  // Prefer watchlisted symbols first, keeping the radar's order within each group (stable sort).
  const watch = input.watchlistSymbols;
  const ordered =
    watch && watch.size > 0
      ? [...input.qualified].sort((a, b) => Number(watch.has(b.symbol.toUpperCase())) - Number(watch.has(a.symbol.toUpperCase())))
      : input.qualified;
  const heldSymbols = new Set([...input.openKeys].map((key) => key.split("|")[0]));
  // Concentration: positions staying open (experiments run by their own rules and don't count) + today's entries.
  const openPerStrategy = new Map<string, number>();
  for (const trade of input.managedOpen) {
    if (closeReasons[trade.id] || trade.experimentExit !== undefined || !trade.strategy) continue;
    openPerStrategy.set(trade.strategy, (openPerStrategy.get(trade.strategy) ?? 0) + 1);
  }
  const concentration = { open: openPerStrategy, entriesToday: new Map(Object.entries(input.entriesToday ?? {})) };
  const checkCtx: SignalContext = { ...input, concentration };
  for (const opp of input.buyingPaused ? [] : ordered) {
    if (slots <= 0) break;
    const symbol = opp.symbol.toUpperCase();
    const key = `${symbol}|${opp.strategy}`;
    if (taken.has(key)) continue; // already hold an equivalent position
    if (input.blockedKeys?.has(key)) continue; // closed recently - no churn back into it
    if (input.allowedSymbols && !input.allowedSymbols.has(symbol)) continue; // not this account's market
    if (!signalChecks(opp, checkCtx).every((check) => check.pass)) continue; // edge, risk-reward, concentration, trend, confirmation
    if (input.holders && input.maxHoldersPerSymbol !== undefined && !heldSymbols.has(symbol) && (input.holders.get(symbol) ?? 0) >= input.maxHoldersPerSymbol) continue; // crowded
    heldSymbols.add(symbol);
    taken.add(key);
    buys.push({ symbol: opp.symbol, strategy: opp.strategy });
    openPerStrategy.set(opp.strategy, (openPerStrategy.get(opp.strategy) ?? 0) + 1);
    concentration.entriesToday.set(opp.strategy, (concentration.entriesToday.get(opp.strategy) ?? 0) + 1);
    slots -= 1;
  }
  return { closes, closeReasons, buys };
}

/** Whether any strategy is proven for the markets this account trades (null = gate off = anything may be bought). Pure. */
export function mayBuyAnything(allowed: ProvenStrategies | null, symbols: Set<string> | null): boolean {
  if (!allowed) return true;
  const scopes = symbols ? new Set([...symbols].map(scopeOf)) : new Set(["INDEX", "STOCK"] as const);
  return [...scopes].some((scope) => allowed[scope].size > 0);
}

/** Today's closed 5-minute closes since 09:15 IST: stored candles extended with the bars built from live ticks. */
export async function todaysFiveMinuteCloses(symbol: string, now: number): Promise<number[]> {
  try {
    const key = keyForUnderlyingSymbol(symbol);
    const instrument = await instrumentRepository.findBySymbol(symbol);
    if (!key || !instrument) return [];
    const open = new Date(`${istDateKey(new Date(now))}T09:15:00+05:30`);
    const stored = (await candleRepository.findRange(instrument.id, "5minute", open, new Date(now))).map((row) => ({ timestamp: row.timestamp, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close), volume: null }));
    return mergeLiveBars(stored, liveBarStore.getBars(key, 5, now), 5, now).filter((bar) => bar.timestamp.getTime() >= open.getTime()).map((bar) => bar.close);
  } catch (err) {
    logger.warn({ err, symbol }, "Midday-momentum: today's 5-minute bars unavailable");
    return [];
  }
}

/** An open experiment's exit, from the live underlying price. */
function experimentExitFor(experiment: ExperimentTrade, now: number, gain: number | null, peakGain: number | null, costGain: number): string | null {
  const key = keyForUnderlyingSymbol(experiment.symbol);
  const underlying = key ? getCurrentTick(key)?.ltp : null;
  if (experiment.name === "INDICATOR") return indicatorExit(gain, istMinutes(now));
  return experiment.name === "MIDDAY_MOMENTUM" ? middayMomentumExit(experiment, underlying, istMinutes(now), gain, peakGain, { ...MOMENTUM_GAIN_LOCK, costGain }) : gapFadeExit(experiment, underlying, istMinutes(now));
}

/** Shared across one pass: accounts per underlying (updated as users buy) and the market's trend. */
interface PassContext {
  holders: Map<string, number>;
  /** Today's 5-minute closes per index for MIDDAY_MOMENTUM, loaded once per pass. */
  momentumCloses: Map<string, number[]>;
  /** 5-minute indicator read per index for INDICATOR mode, loaded once per pass. */
  indicatorReads: Map<string, IndicatorReadDto | null>;
  marketTrend: Trend | null;
  trends: Map<string, Trend | null>;
  indicatorScores: Map<string, number | null>;
  /** V2.3 AP-07 breaker inputs shared by every account this pass; null = not loaded (OFF) or failed (fail closed). */
  breakers?: PassBreakers | null;
  breakersFailed?: boolean;
}

/** The bid/ask spread crossed to enter (and exit) the lots still open, from the legs as stored at lock. */
/** Gross P&L as a share of the premium paid for the bought legs still open; null when unknown. */
function premiumGain(legsJson: unknown, openLots: number, grossPnl: number | null): number | null {
  if (grossPnl === null || !(openLots > 0)) return null;
  const legs = Array.isArray(legsJson) ? (legsJson as Array<{ action?: string; entryPrice?: number | null; ltp?: number; lotSize?: number; optionType?: string }>) : [];
  const paid = legs.filter((leg) => leg.action === "BUY" && leg.optionType !== "EQ").reduce((sum, leg) => sum + (leg.entryPrice ?? leg.ltp ?? 0) * (leg.lotSize ?? 1), 0) * openLots;
  return paid > 0 ? grossPnl / paid : null;
}

function entrySpread(legsJson: unknown, openLots: number): number {
  const legs = Array.isArray(legsJson) ? (legsJson as Array<{ bid?: number | null; ask?: number | null; lotSize?: number; optionType?: string }>) : [];
  return roundTripCost(legs, 0) * Math.max(0, openLots);
}

/** Per-lot target / stop from a trade's stored exit plan, scaled to the lots still open. */
function planLevels(exitPlan: unknown, openLots: number): { targetPnl: number | null; stopPnl: number | null } {
  const plan = (exitPlan ?? {}) as { targetPnl?: unknown; stopPnl?: unknown };
  const scaled = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value * openLots : null);
  return { targetPnl: scaled(plan.targetPnl), stopPnl: scaled(plan.stopPnl) };
}

async function runForUser(user: User, canBuy: boolean, ctx: PassContext): Promise<{ bought: number; closed: number }> {
  const cfg = readConfig(user);
  if (!cfg.enabled) return { bought: 0, closed: 0 };

  const open = await trackedTradeRepository.findOpenByUser(user.id); // ENTERED positions only
  const openKeys = new Set(open.map((trade) => `${trade.underlyingSymbol.toUpperCase()}|${trade.strategy}`));
  const now = Date.now();
  const managedOpen = open
    .filter((trade) => cfg.managedIds.includes(trade.id))
    .map((trade): ManagedPosition => {
      // Same basis as the monitor's protection rules: gross P&L less the charges for the lots still open.
      const charges = trade.chargesEstimate && trade.lots > 0 ? (trade.chargesEstimate * (trade.lots - trade.exitedLots)) / trade.lots : 0;
      return {
        id: trade.id,
        strategy: trade.strategy,
        recommendation: String(trade.recommendation),
        monitorStatus: trade.monitorStatus,
        netPnl: trade.lastPnl === null ? null : trade.lastPnl - charges,
        peakNet: trade.peakPnl - charges,
        charges,
        dataStale: trade.dataStale,
        ...planLevels(trade.exitPlan, trade.lots - trade.exitedLots),
        entryCost: entrySpread(trade.legs, trade.lots - trade.exitedLots) + charges,
        ...(cfg.experiments[trade.id] ? { experimentExit: experimentExitFor(cfg.experiments[trade.id], now, premiumGain(trade.legs, trade.lots - trade.exitedLots, trade.lastPnl), premiumGain(trade.legs, trade.lots - trade.exitedLots, trade.peakPnl), premiumGain(trade.legs, trade.lots - trade.exitedLots, charges) ?? 0) } : {}),
      };
    });

  // Daily loss limit: today's realized auto-pilot P&L plus what is open now.
  const today = istDateKey(new Date(now));
  let dayRealized = cfg.day?.day === today ? cfg.day.realized : 0;
  const entriesToday: Record<string, number> = cfg.day?.day === today ? { ...(cfg.day.entries ?? {}) } : {};
  const openNet = managedOpen.reduce((sum, trade) => sum + (trade.netPnl ?? 0), 0);
  const buyingPaused = dayRealized + openNet <= -dailyLossLimit(user.accountCapital);

  // V2.3 AP-07: circuit breakers block NEW entries only (open positions keep their stops, targets and exits). Trips are
  // computed on the first entry this pass needs them; unreadable inputs fail closed under ENFORCE.
  let trips: BreakerTrip[] | null = null;
  let breakerInputsFailed = ctx.breakersFailed === true;
  const breakerBlock = async (source: string, symbol: string): Promise<string | null> => {
    if (env.autoPilot.circuitBreakers === "OFF") return null;
    if (!breakerInputsFailed && ctx.breakers && trips === null) {
      try {
        trips = await accountTrips(user, openNet, ctx.breakers, now);
      } catch (err) {
        breakerInputsFailed = true;
        logger.warn({ err, userId: user.id }, "Circuit breaker inputs unavailable for this account");
      }
    }
    if (breakerInputsFailed || !ctx.breakers || trips === null) return env.autoPilot.circuitBreakers === "ENFORCE" ? "CIRCUIT_BREAKER_UNAVAILABLE: breaker inputs could not be read - no new entries" : null;
    const decision = await decideEntry(trips, ctx.breakers, { accountKey: user.id, source, symbol: symbol.toUpperCase() }, now);
    return decision.allowed ? null : `CIRCUIT_BREAKER (${decision.state}): ${decision.reasons.join("; ")}`;
  };
  // V2.3 central validation engine on auto-pilot entries: radar buys by their options verdict, paper experiments by their
  // own evidence. VALIDATION_GATE=ENFORCE blocks any entry whose strategy is not VALIDATED + APPROVED; LABEL only logs.
  const validationBlock = async (source: string, symbol: string, kind: "STRATEGY" | "EXPERIMENT"): Promise<string | null> => {
    // TODAY (owner, 2026-12-23): paper auto-pilot buys the options shown Ready - today's profit decides, not past tests.
    if (validationGateMode() === "TODAY" && kind === "STRATEGY") return null;
    if (validationGateMode() !== "ENFORCE" && validationGateMode() !== "TODAY") return null;
    const v = kind === "STRATEGY"
      ? optionsValidation({
          strategy: source,
          verdict: await getVerdictFor(source, scopeOf(symbol), horizonForTraderType(user.traderType)),
          now,
          researchOnly: policyBlock(source, parseStrategyPolicy(env.optionsV2?.strategyPolicy)),
          real: await getRealEvidenceFor(source, scopeOf(symbol), horizonForTraderType(user.traderType)).catch(() => null),
        })
      : experimentValidation({ source, lifecycleState: ctx.breakers?.lifecycles.get(strategyKeyOf(source))?.state ?? null, now });
    // V2.4: a radar buy is an ACTIONABLE use; an auto-pilot experiment is EXPERIMENTAL_PAPER (paper, 1 lot, labelled).
    if (usageAllowed(v, kind === "STRATEGY" ? "ACTIONABLE" : "EXPERIMENTAL_PAPER")) return null;
    return validationHold(v, "ENFORCE");
  };
  // V2.3 AP-01/08: an entry a SUSPENDED (or under-recovery) strategy would have taken is logged once as a hidden
  // SHADOW_PAPER row and followed with the strategy's own exits at live prices - fresh evidence without user P&L.
  // Loaded lazily: shadowTrack -> autoSignals imports this module.
  const shadowIfSuspended = async (source: "GAP_FADE" | "MIDDAY_MOMENTUM" | "INDICATOR", symbol: string, optionType: "CE" | "PE", indexStop: number | null, identity: string | null): Promise<void> => {
    const state = ctx.breakers?.lifecycles.get(strategyKeyOf(source))?.state;
    if (!env.autoPilot.shadowTrack || !state || !SHADOW_STATES.has(state)) return;
    const key = keyForUnderlyingSymbol(symbol);
    const spot = key ? getCurrentTick(key)?.ltp ?? null : null;
    const { recordShadowEntry } = await import("./shadowTrack.service.js");
    const outcome = await recordShadowEntry({ source, symbol, optionType, spot, indexStop, identity, now });
    if (outcome === "RECORDED") logger.info({ source, symbol, optionType, state }, "Shadow entry recorded for a suspended strategy");
  };

  // Proven for this user's holding period (trader type), per scope - a 5-day edge says nothing about a same-day scalp.
  const horizonDays = horizonForTraderType(user.traderType);
  // TODAY mode: the setup's own profit today replaces the past verdicts, as on the screen.
  const todayMode = validationGateMode() === "TODAY";
  const allowedStrategies = env.autoPilot.requireProvenEdge && !todayMode ? await getProvenStrategies(horizonDays) : null;

  // Use the user's own per-user scan (the one their radar page runs), not peekRadarSummary()'s shared scan:
  // that view never showed short-hold setups as QUALIFIED. Reused for AUTO_PILOT_SCAN_MAX_AGE_MS - see there.
  // Skip the costly scan whenever nothing could be bought anyway - safe mode blocking READY, the day's loss limit hit,
  // or no strategy proven for this user's holding period in the markets it trades: 31 accounts each scanning all 55
  // symbols every minute for nothing put the feed ~13s behind (2 Nov), every price read stale and safe mode blocked
  // all buying. Closes above don't need the radar and keep running every pass.
  // Types auto-pilot may buy above their risk tier (AUTO_PILOT_TIER_EXCEPTIONS) get auto-pilot's own scan.
  const ownScan = !todayMode && hasAutoPilotTierException(user.traderType);
  const computed = cfg.mode === "COMPUTED";
  // TODAY mode reads the list the user's own screen shows, built from the shared scan: no full scan per account.
  const shared = todayMode && computed && canBuy && !buyingPaused && radarService.peekRadarSummary() ? await radarService.getRadarSummary().catch(() => null) : null;
  const personal = todayMode ? (shared ? await radarService.personalizeSummary(shared, user.id, { ownScan: true }).catch(() => null) : null) : computed && canBuy && !buyingPaused && mayBuyAnything(allowedStrategies, cfg.symbols)
    ? await radarService.getRadarSummary(user.id, { maxAgeMs: AUTO_PILOT_SCAN_MAX_AGE_MS, autoPilot: ownScan }).catch(() => null)
    : null;
  let seen = recentQualified.get(user.id);
  if (!seen) {
    seen = new Map();
    recentQualified.set(user.id, seen);
  }
  for (const opp of personal?.topOpportunities ?? []) {
    const quotesFreshForExec =
      !opp.legs?.length ||
      !opp.legs.some((l) => Boolean(l.quoteTimestamp)) ||
      readyQuotesCheck(opp.legs, now, { maxAgeMs: QUOTE_FRESHNESS_MS.autoExecution, syncMs: QUOTE_FRESHNESS_MS.multiLegSync }).ok;
    const buyable = todayMode ? opp.recommendationState === "QUALIFIED" && opp.status === "READY" : isBuyableState(opp.recommendationState, opp.status);
    if (buyable && hasHoldEdge(opp.holdingOutlook) && quotesFreshForExec) {
      seen.set(`${opp.underlyingSymbol.toUpperCase()}|${opp.strategy}`, { symbol: opp.underlyingSymbol, strategy: opp.strategy, maxLoss: opp.maxLoss, maxProfit: opp.maxProfit, prediction: opp.prediction ? { direction: opp.prediction.direction, probabilityUp: opp.prediction.probabilityUp } : null, targetPnl: opp.exitPlan?.targetPnl ?? null, roundTripCost: opp.legs?.length ? roundTripCost(opp.legs, estimateTransactionCost(opp.legs, opp.legs[0]?.lotSize ?? 1)) : null, liquidity: legLiquidity(opp.legs), shortDelta: entryShortDelta(opp), at: now });
    }
  }
  // Buy anything seen QUALIFIED in the last RECENT_QUALIFIED_MS, not only what is QUALIFIED this exact pass. TODAY mode: only what is Ready now.
  if (todayMode) for (const [key, item] of seen) if (item.at !== now) seen.delete(key);
  const qualified = candidatesFromRecent(seen, now);

  // The user's watchlist only prioritises which qualifying setups are taken first - it never lowers the bar.
  const watchlist = await watchlistRepository.listForUser(user.id).catch(() => []);
  const watchlistSymbols = new Set(watchlist.map((item) => item.underlyingSymbol.toUpperCase()));

  const activeBlocks = new Set(Object.entries(cfg.blocked).filter(([, until]) => until > now).map(([key]) => key));
  let trends: Map<string, Trend | null> | undefined;
  if (env.autoPilot.requireTrend) {
    for (const { symbol } of qualified) {
      const upper = symbol.toUpperCase();
      if (!ctx.trends.has(upper)) ctx.trends.set(upper, liveTrend(upper, now));
    }
    trends = ctx.trends;
  }
  let indicatorScores: Map<string, number | null> | undefined;
  // COMPUTED mode is the app's own analysis only - indicators are INDICATOR mode's job (AutoPilotMode).
  if (computed && indicatorGateOn()) {
    for (const { symbol } of qualified) {
      const upper = symbol.toUpperCase();
      if (!ctx.indicatorScores.has(upper)) ctx.indicatorScores.set(upper, await indicatorScoreFor(upper));
    }
    indicatorScores = ctx.indicatorScores;
  }
  const plan = planAutoActions({
    managedOpen,
    qualified,
    openKeys,
    maxPositions: cfg.maxPositions,
    watchlistSymbols,
    blockedKeys: activeBlocks,
    allowedStrategies,
    horizonDays,
    allowedSymbols: cfg.symbols,
    trends,
    marketTrend: ctx.marketTrend,
    indicatorScores,
    holders: ctx.holders,
    maxHoldersPerSymbol: env.autoPilot.maxAccountsPerSymbol > 0 ? env.autoPilot.maxAccountsPerSymbol : undefined,
    buyingPaused,
    entriesToday,
  });
  const managed = new Set(cfg.managedIds);
  // The user's own trades: closed when their plan says exit. Kept out of auto-pilot's caps and its day's loss limit.
  const ownIds = new Set<string>();
  for (const trade of open) {
    const reason = managed.has(trade.id) || cfg.experiments[trade.id] ? null : ownTradeExit(trade);
    if (!reason) continue;
    ownIds.add(trade.id);
    plan.closes.push(trade.id);
    plan.closeReasons[trade.id] = reason;
  }
  let closed = 0;
  let bought = 0;

  const blocked = Object.fromEntries(Object.entries(cfg.blocked).filter(([, until]) => until > now));
  const keyOf = new Map(open.map((trade) => [trade.id, `${trade.underlyingSymbol.toUpperCase()}|${trade.strategy}`]));
  for (const id of plan.closes) {
    try {
      const result = await exitTrade(user.id, id, { reason: plan.closeReasons[id] });
      const key = keyOf.get(id);
      if (key) blocked[key] = reentryBlockedUntil(result.realizedPnl, now);
      const experiment = cfg.experiments[id];
      if (experiment?.name === "INDICATOR") blocked[`${experiment.symbol}|INDICATOR`] = now + INDICATOR_COOLDOWN_MS;
      if (!ownIds.has(id)) dayRealized += result.realizedPnl ?? 0;
      managed.delete(id);
      closed += 1;
      logger.info({ userId: user.id, tradeId: id, reason: plan.closeReasons[id] }, "Auto-pilot closed a paper position");
    } catch (err) {
      logger.warn({ err, userId: user.id, tradeId: id }, "Auto-pilot close skipped");
    }
  }
  const heldSymbols = new Set(open.map((trade) => trade.underlyingSymbol.toUpperCase()));
  for (const buy of plan.buys) {
    const notValidated = await validationBlock(buy.strategy, buy.symbol, "STRATEGY");
    if (notValidated) {
      logger.info({ userId: user.id, symbol: buy.symbol, strategy: buy.strategy, notValidated }, "Auto-pilot buy blocked by the validation gate");
      continue;
    }
    const breaker = await breakerBlock(buy.strategy, buy.symbol);
    if (breaker) {
      logger.info({ userId: user.id, symbol: buy.symbol, strategy: buy.strategy, breaker }, "Auto-pilot buy blocked by a circuit breaker");
      continue;
    }
    try {
      const trade = await lockOpportunity(user.id, { symbol: buy.symbol, strategy: buy.strategy, kind: "STRATEGY", entered: true }, { autoPilot: ownScan, requireReady: true });
      managed.add(trade.id);
      entriesToday[buy.strategy] = (entriesToday[buy.strategy] ?? 0) + 1;
      const symbol = buy.symbol.toUpperCase();
      if (!heldSymbols.has(symbol)) {
        heldSymbols.add(symbol);
        ctx.holders.set(symbol, (ctx.holders.get(symbol) ?? 0) + 1);
      }
      bought += 1;
      logger.info({ userId: user.id, tradeId: trade.id, symbol: buy.symbol, strategy: buy.strategy }, "Auto-pilot opened a paper position");
    } catch (err) {
      // A lock refuses on fresh re-validation, a hit cap, or a duplicate - all expected; skip and move on.
      logger.warn({ err, userId: user.id, symbol: buy.symbol, strategy: buy.strategy }, "Auto-pilot buy skipped");
    }
  }

  // Paper experiments for this trader type (GAP_FADE): their own entry signal, 1 lot, once per index per day.
  const experiments: Record<string, ExperimentTrade> = { ...cfg.experiments };
  if (computed && canBuy && !buyingPaused && user.traderType && env.autoPilot.gapFadeTraderTypes.includes(user.traderType)) {
    const openNow = await trackedTradeRepository.findOpenByUser(user.id);
    for (const symbol of gapFadeSymbolsFor(env.autoPilot.gapFadeSymbols, cfg.symbols, user.preferredMarkets)) {
      const blockKey = `${symbol}|GAP_FADE`;
      if ((blocked[blockKey] ?? 0) > now || openNow.some((trade) => trade.underlyingSymbol.toUpperCase() === symbol && trade.sourceStrategy === "GAP_FADE")) continue;
      const key = keyForUnderlyingSymbol(symbol);
      const tick = key ? getCurrentTick(key) : undefined;
      const signal = gapFadeSignal({ prevClose: tick?.prevClose, dayOpen: tick?.dayOpen, dayHigh: tick?.dayHigh, dayLow: tick?.dayLow, minutes: istMinutes(now) });
      if (!signal) continue;
      const reason = `${symbol} opened ${signal.gapPercent > 0 ? "+" : ""}${signal.gapPercent}% vs yesterday - fading the gap with an ATM ${signal.optionType === "PE" ? "put" : "call"}; stop if the index passes ${signal.stop}, else out at 15:15.`;
      blocked[blockKey] = reentryBlockedUntil(null, now); // one try per index per day, filled or not
      const gapBreakerValidation = await validationBlock("GAP_FADE", symbol, "EXPERIMENT");
      if (gapBreakerValidation) {
        logger.info({ userId: user.id, symbol, notValidated: gapBreakerValidation }, "Auto-pilot experiment entry blocked by the validation gate");
        continue;
      }
      const gapBreaker = await breakerBlock("GAP_FADE", symbol);
      if (gapBreaker) {
        logger.info({ userId: user.id, symbol, breaker: gapBreaker }, "Gap-fade entry blocked by a circuit breaker");
        await shadowIfSuspended("GAP_FADE", symbol, signal.optionType, signal.stop, null);
        continue;
      }
      try {
        const trade = await lockOpportunity(user.id, { symbol, kind: "LEG", strategy: signal.optionType === "PE" ? "LONG_PUT" : "LONG_CALL", entered: true }, { experiment: { name: "GAP_FADE", optionType: signal.optionType, reason } });
        managed.add(trade.id);
        experiments[trade.id] = { name: "GAP_FADE", optionType: signal.optionType, stop: signal.stop, symbol };
        bought += 1;
        logger.info({ userId: user.id, tradeId: trade.id, symbol, signal }, "Auto-pilot opened a gap-fade experiment");
      } catch (err) {
        logger.warn({ err, userId: user.id, symbol }, "Gap-fade experiment entry skipped");
      }
    }
  }

  // MIDDAY_MOMENTUM paper experiment: same-day option trade with a trending index, 1 lot, one try per index per
  // half-hour checkpoint while none is open - after a profit booking or a stop, a later checkpoint may buy again.
  if (computed && canBuy && !buyingPaused && user.traderType && env.autoPilot.momentumTraderTypes.includes(user.traderType)) {
    const minutes = istMinutes(now);
    const checkpoint = momentumCheckpoint(minutes);
    const symbols = checkpoint !== null ? gapFadeSymbolsFor(env.autoPilot.momentumSymbols, cfg.symbols, user.preferredMarkets) : [];
    const openNow = symbols.length ? await trackedTradeRepository.findOpenByUser(user.id) : [];
    for (const symbol of symbols) {
      const blockKey = `${symbol}|MIDDAY_MOMENTUM`;
      if ((blocked[blockKey] ?? 0) > now || openNow.some((trade) => trade.underlyingSymbol.toUpperCase() === symbol && trade.sourceStrategy === "MIDDAY_MOMENTUM")) continue;
      const key = keyForUnderlyingSymbol(symbol);
      const tick = key ? getCurrentTick(key) : undefined;
      const closes = ctx.momentumCloses.get(symbol) ?? (await todaysFiveMinuteCloses(symbol, now));
      ctx.momentumCloses.set(symbol, closes);
      const signal = middayMomentumSignal({ dayOpen: tick?.dayOpen, price: tick?.ltp, closes, minutes });
      if (!signal) continue;
      // Entry guards: prediction agreement, one losing try per direction per day, no stretched entries.
      const lossesToday = await lossesTodayFor(user.id, "MIDDAY_MOMENTUM", symbol, signal.optionType, now);
      const guard = momentumGuardBlock({ optionType: signal.optionType, moveFromOpen: signal.gapPercent / 100, prediction: getLatestPrediction(symbol, MOMENTUM_PREDICTION_MAX_AGE_MS, now), lossesTodaySameDirection: lossesToday });
      if (guard) {
        blocked[blockKey] = now + ((checkpoint as number) + MOMENTUM_ENTRY_DELAY + MOMENTUM_ENTRY_WINDOW - minutes) * 60_000;
        logger.info({ userId: user.id, symbol, signal, guard }, "Midday-momentum entry blocked by a guard");
        continue;
      }
      // V2.3 AP-02: a later checkpoint on the SAME breakout episode is not a new opportunity (duplicate-signal guard).
      const episodeStart = tick?.dayOpen && tick?.ltp ? breakoutEpisodeStart([...closes, tick.ltp], tick.dayOpen, signal.optionType === "PE" ? "DOWN" : "UP", MOMENTUM_MIN_MOVE) : null;
      const identity = episodeStart === null ? null : opportunityIdentity({ strategy: "MIDDAY_MOMENTUM", strategyVersion: "v1", symbol, direction: signal.optionType, session: istDateKey(new Date(now)), episodeStartBar: episodeStart });
      if (env.autoPilot.duplicateSignalGuard && identity) {
        const duplicate = duplicateSignalBlock(identity, Object.keys(blocked).filter((k) => (blocked[k] ?? 0) > now).map((k) => ({ identity: k })));
        if (duplicate) {
          blocked[blockKey] = now + ((checkpoint as number) + MOMENTUM_ENTRY_DELAY + MOMENTUM_ENTRY_WINDOW - minutes) * 60_000;
          logger.info({ userId: user.id, symbol, signal, identity }, "Midday-momentum entry blocked: duplicate signal on the same breakout");
          continue;
        }
      }
      const momentumBreakerValidation = await validationBlock("MIDDAY_MOMENTUM", symbol, "EXPERIMENT");
      if (momentumBreakerValidation) {
        logger.info({ userId: user.id, symbol, notValidated: momentumBreakerValidation }, "Auto-pilot experiment entry blocked by the validation gate");
        continue;
      }
      const momentumBreaker = await breakerBlock("MIDDAY_MOMENTUM", symbol);
      if (momentumBreaker) {
        blocked[blockKey] = now + ((checkpoint as number) + MOMENTUM_ENTRY_DELAY + MOMENTUM_ENTRY_WINDOW - minutes) * 60_000;
        logger.info({ userId: user.id, symbol, breaker: momentumBreaker }, "Midday-momentum entry blocked by a circuit breaker");
        await shadowIfSuspended("MIDDAY_MOMENTUM", symbol, signal.optionType, signal.stop, identity);
        continue;
      }
      const reason = `${symbol} is ${signal.gapPercent > 0 ? "+" : ""}${signal.gapPercent}% from its open, still moving that way and on that side of its average - riding it with an ATM ${signal.optionType === "PE" ? "put" : "call"}; book at +${MOMENTUM_BOOK_GAIN * 100}%, stop if the index passes ${signal.stop}, else out at 15:15.`;
      // One try per checkpoint, filled or not: blocked until this checkpoint's entry window ends.
      blocked[blockKey] = now + ((checkpoint as number) + MOMENTUM_ENTRY_DELAY + MOMENTUM_ENTRY_WINDOW - minutes) * 60_000;
      // The identity is recorded before the attempt (filled or not) and held until the next IST midnight.
      if (identity) blocked[identity] = reentryBlockedUntil(null, now);
      try {
        const trade = await lockOpportunity(user.id, { symbol, kind: "LEG", strategy: signal.optionType === "PE" ? "LONG_PUT" : "LONG_CALL", entered: true }, { experiment: { name: "MIDDAY_MOMENTUM", optionType: signal.optionType, reason } });
        managed.add(trade.id);
        experiments[trade.id] = { name: "MIDDAY_MOMENTUM", optionType: signal.optionType, stop: signal.stop, symbol };
        bought += 1;
        logger.info({ userId: user.id, tradeId: trade.id, symbol, signal }, "Auto-pilot opened a midday-momentum experiment");
      } catch (err) {
        logger.warn({ err, userId: user.id, symbol }, "Midday-momentum experiment entry skipped");
      }
    }
  }

  // INDICATOR mode: the indicator read alone opens the trade (any trader type that chose this mode), 1 lot, one open
  // per index, a 15-minute wait after each exit.
  if (!computed && canBuy && !buyingPaused) {
    const minutes = istMinutes(now);
    const symbols = minutes >= INDICATOR_FROM && minutes <= INDICATOR_UNTIL ? gapFadeSymbolsFor(env.autoPilot.indicatorSymbols, cfg.symbols, user.preferredMarkets) : [];
    const openNow = symbols.length ? await trackedTradeRepository.findOpenByUser(user.id) : [];
    for (const symbol of symbols) {
      if ((blocked[`${symbol}|INDICATOR`] ?? 0) > now || openNow.some((trade) => trade.underlyingSymbol.toUpperCase() === symbol && trade.sourceStrategy === "INDICATOR")) continue;
      if (!ctx.indicatorReads.has(symbol)) ctx.indicatorReads.set(symbol, await intradayIndicatorRead(symbol, now));
      const read = ctx.indicatorReads.get(symbol) ?? null;
      const optionType = indicatorEntrySignal(read?.score, minutes);
      if (!optionType || !read) continue;
      const indicatorGuard = INDICATOR_ONE_LOSING_TRY[optionType] ? indicatorGuardBlock(optionType, await lossesTodayFor(user.id, "INDICATOR", symbol, optionType, now)) : null;
      if (indicatorGuard) {
        blocked[`${symbol}|INDICATOR`] = now + INDICATOR_COOLDOWN_MS;
        logger.info({ userId: user.id, symbol, optionType, guard: indicatorGuard }, "Indicator entry blocked by the one-losing-try rule");
        continue;
      }
      const reason =`${symbol} 5-minute indicators ${optionType === "CE" ? "bullish" : "bearish"} (score ${read.score.toFixed(2)}: ${read.detail}) - ATM ${optionType === "CE" ? "call" : "put"}; book +${INDICATOR_BOOK_GAIN * 100}%, stop -${INDICATOR_STOP_LOSS * 100}%, out by 15:15.`;
      const indicatorBreakerValidation = await validationBlock("INDICATOR", symbol, "EXPERIMENT");
      if (indicatorBreakerValidation) {
        logger.info({ userId: user.id, symbol, notValidated: indicatorBreakerValidation }, "Auto-pilot experiment entry blocked by the validation gate");
        continue;
      }
      const indicatorBreaker = await breakerBlock("INDICATOR", symbol);
      if (indicatorBreaker) {
        blocked[`${symbol}|INDICATOR`] = now + INDICATOR_COOLDOWN_MS;
        logger.info({ userId: user.id, symbol, breaker: indicatorBreaker }, "Indicator entry blocked by a circuit breaker");
        await shadowIfSuspended("INDICATOR", symbol, optionType, null, null);
        continue;
      }
      blocked[`${symbol}|INDICATOR`] = now + INDICATOR_COOLDOWN_MS; // a failed entry waits too
      try {
        const trade = await lockOpportunity(user.id, { symbol, kind: "LEG", strategy: optionType === "PE" ? "LONG_PUT" : "LONG_CALL", entered: true }, { experiment: { name: "INDICATOR", optionType, reason } });
        managed.add(trade.id);
        experiments[trade.id] = { name: "INDICATOR", optionType, stop: 0, symbol };
        bought += 1;
        logger.info({ userId: user.id, tradeId: trade.id, symbol, score: read.score }, "Auto-pilot opened an indicator trade");
      } catch (err) {
        logger.warn({ err, userId: user.id, symbol }, "Indicator trade entry skipped");
      }
    }
  }

  // Auto-watch what it would buy once READY (only when this pass scanned the radar - no scan, no change).
  let watch = cfg.watch;
  if (personal && !todayMode) {
    const nowOpen = await trackedTradeRepository.findOpenByUser(user.id);
    const heldKeys = new Set(nowOpen.map((trade) => `${trade.underlyingSymbol.toUpperCase()}|${trade.strategy}`));
    const signalCtx = { allowedStrategies, horizonDays };
    const watchable = personal.topOpportunities
      .filter((opp) => !isBuyableState(opp.recommendationState, opp.status) && (opp.recommendationState === "WATCH" || opp.status === "WATCH" || opp.status === "EMERGING"))
      .filter((opp) => !cfg.symbols || cfg.symbols.has(opp.underlyingSymbol.toUpperCase()))
      .filter((opp) => signalChecks({ symbol: opp.underlyingSymbol, strategy: opp.strategy, maxLoss: opp.maxLoss, maxProfit: opp.maxProfit }, signalCtx).every((check) => check.pass));
    const byKey = new Map(watchable.map((opp) => [`${opp.underlyingSymbol.toUpperCase()}|${opp.strategy}`, opp]));
    const watchPlan = planAutoWatch({ watchable: [...byKey].map(([key, opp]) => ({ key, score: opp.confidenceScore })), tracked: cfg.watch, heldKeys, now });
    watch = watchPlan.tracked;
    for (const { id } of watchPlan.remove) await watchlistService.removeForAutoPilot(user.id, id).catch((err) => logger.warn({ err, userId: user.id }, "Auto-watch remove failed"));
    for (const key of watchPlan.add) {
      const opp = byKey.get(key)!;
      const reason = `${opp.strategyLabel ?? opp.strategy} is proven for your ${horizonDays}-day hold - auto-pilot buys it when it turns READY (now ${String(opp.recommendationState ?? opp.status).toLowerCase()}).`;
      const id = await watchlistService.addForAutoPilot(user.id, opp.underlyingSymbol, opp.strategy, reason).catch((err) => {
        logger.warn({ err, userId: user.id, key }, "Auto-watch add failed");
        return null;
      });
      if (id) watch = { ...watch, [key]: { id, lastSeen: now } };
    }
  }

  // The account's own index markets stay on its watchlist (key "SYMBOL|", the whole underlying), refreshed every pass
  // so the setup cleanup never drops them. An index the user already watches is left as theirs ("USER" marker).
  for (const symbol of pinnedIndexMarkets(cfg.symbols, user.preferredMarkets)) {
    const key = `${symbol}|`;
    if (watch[key]) {
      watch = { ...watch, [key]: { ...watch[key], lastSeen: now } };
      continue;
    }
    const scope = scopeOf(symbol);
    const proven = allowedStrategies instanceof Set ? [...allowedStrategies] : allowedStrategies ? [...allowedStrategies[scope]] : [];
    const tradable = proven.filter((strategy) => !STRATEGY_CATALOG[strategy as StrategyType]?.requiresHolding).map((strategy) => STRATEGY_LABELS[strategy as StrategyType] ?? strategy);
    const fades = !!user.traderType && env.autoPilot.gapFadeTraderTypes.includes(user.traderType) && env.autoPilot.gapFadeSymbols.includes(symbol);
    const rides = !!user.traderType && env.autoPilot.momentumTraderTypes.includes(user.traderType) && env.autoPilot.momentumSymbols.includes(symbol);
    const parts = [
      tradable.length ? `its proven strategies for your ${horizonDays}-day hold (${tradable.join(", ")})` : null,
      fades ? "the gap-fade experiment (09:30-09:45 after a 0.5%+ opening gap)" : null,
      rides ? "the midday-momentum experiment (every half hour 11:30-14:00 when the day is 0.3%+ from its open and still moving; books +50%, then can buy again)" : null,
    ].filter(Boolean);
    const reason = computed
      ? `Auto-pilot is watching ${symbol} for ${[...(todayMode ? ["any option that turns Ready"] : []), ...parts].join(" and ") || "any setup proven for your trading type"} - it buys as soon as one qualifies.${todayMode ? "" : " Every other strategy lost money or was unproven in the backtest at this hold, so it is not bought even on a strong up or down day."}`
      : `Auto-pilot (indicators only) is watching ${symbol}: it buys the ATM call when the 5-minute indicator score reaches +${INDICATOR_ENTRY_SCORE}, the put at -${INDICATOR_ENTRY_SCORE} (09:45-14:30); book +${INDICATOR_BOOK_GAIN * 100}%, stop -${INDICATOR_STOP_LOSS * 100}%, out by 15:15.`;
    const id = await watchlistService.addForAutoPilot(user.id, symbol, "", reason).catch((err) => {
      logger.warn({ err, userId: user.id, symbol }, "Auto-watch market add failed");
      return null;
    });
    watch = { ...watch, [key]: { id: id ?? "USER", lastSeen: now } };
  }

  // Remember only the ids still open (prune closed/expired), newest last, bounded.
  const stillOpen = new Set((await trackedTradeRepository.findOpenByUser(user.id)).map((trade) => trade.id));
  const nextManaged = [...managed].filter((id) => stillOpen.has(id)).slice(-MAX_MANAGED_IDS);
  const changed = nextManaged.length !== cfg.managedIds.length || nextManaged.some((id, i) => id !== cfg.managedIds[i]);
  const blockedChanged = JSON.stringify(blocked) !== JSON.stringify(cfg.blocked);
  const dayChanged = cfg.day?.day !== today || cfg.day.realized !== dayRealized || JSON.stringify(cfg.day.entries ?? {}) !== JSON.stringify(entriesToday);
  const nextExperiments = Object.fromEntries(Object.entries(experiments).filter(([id]) => stillOpen.has(id)));
  const experimentsChanged = JSON.stringify(Object.keys(nextExperiments).sort()) !== JSON.stringify(Object.keys(cfg.experiments).sort());
  const watchChanged = JSON.stringify(Object.keys(watch).sort()) !== JSON.stringify(Object.keys(cfg.watch).sort()) || Object.entries(watch).some(([key, entry]) => cfg.watch[key]?.lastSeen !== entry.lastSeen && now - (cfg.watch[key]?.lastSeen ?? 0) > 5 * 60_000);
  if (changed || blockedChanged || dayChanged || watchChanged || experimentsChanged) {
    await userRepository.patchTradeAlertPrefs(user.id, { autoPilotTradeIds: nextManaged, autoPilotBlocked: blocked, autoPilotDay: { day: today, realized: Math.round(dayRealized * 100) / 100, entries: entriesToday }, autoPilotWatch: watch, autoPilotExperiments: nextExperiments }).catch((err) => logger.warn({ err, userId: user.id }, "Auto-pilot: failed to persist managed ids"));
  }
  return { bought, closed };
}

let running = false;

/** How many auto-pilot accounts hold an entered position on each underlying (uppercased). */
async function accountsPerSymbol(users: User[]): Promise<Map<string, number>> {
  const ids = new Set(users.map((user) => user.id));
  const holders = new Map<string, Set<string>>();
  for (const trade of await trackedTradeRepository.findMonitorable().catch(() => [])) {
    if (trade.tradeState !== "ENTERED" || !trade.userId || !ids.has(trade.userId)) continue;
    const symbol = trade.underlyingSymbol.toUpperCase();
    (holders.get(symbol) ?? holders.set(symbol, new Set()).get(symbol)!).add(trade.userId);
  }
  return new Map([...holders].map(([symbol, accounts]) => [symbol, accounts.size]));
}

/** One pass across every opted-in user. No-op unless the master switch is on and the market is open. */
export function runAutoPilotPass(now = Date.now()): Promise<{ bought: number; closed: number; users: number }> {
  return trackJob("auto-pilot", () => runAutoPilotPassUntracked(now));
}

async function runAutoPilotPassUntracked(now = Date.now()): Promise<{ bought: number; closed: number; users: number }> {
  if (!env.autoPilot.enabled || running || !isIndianMarketOpen(new Date(now))) return { bought: 0, closed: 0, users: 0 };
  running = true;
  try {
    const canBuy = getSafeModePolicy(now).allowReady && activeWorldShock(now) === null; // exits still run
    const users = await userRepository.findAutoPilotUsers();
    const ctx: PassContext = { holders: await accountsPerSymbol(users), marketTrend: liveTrend("NIFTY", now), trends: new Map(), indicatorScores: new Map(), momentumCloses: new Map(), indicatorReads: new Map() };
    if (env.autoPilot.circuitBreakers !== "OFF") {
      ctx.breakers = await loadPassBreakers(now).catch((err) => {
        logger.error({ err }, "Circuit breaker inputs failed to load - new auto-pilot entries are blocked this pass");
        ctx.breakersFailed = true;
        return null;
      });
    }
    let bought = 0;
    let closed = 0;
    for (const user of users) {
      try {
        // Let feed frames, requests and pings in between users - a user with nothing to do runs from memory.
        await yieldToEventLoop();
        const result = await runForUser(user, canBuy, ctx);
        bought += result.bought;
        closed += result.closed;
      } catch (err) {
        logger.warn({ err, userId: user.id }, "Auto-pilot pass failed for user");
      }
    }
    if (bought || closed) logger.info({ users: users.length, bought, closed }, "Auto-pilot pass complete");
    return { bought, closed, users: users.length };
  } finally {
    running = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Starts the interval worker - only when the master switch is on (otherwise it never runs). */
export function startAutoPilot(intervalMs = env.autoPilot.intervalMs): void {
  if (!env.autoPilot.enabled || timer) return;
  logger.info({ intervalMs }, "Starting paper auto-pilot (PAPER mode - never places broker orders)");
  timer = setInterval(() => void runAutoPilotPass().catch((err) => logger.warn({ err }, "Auto-pilot interval error")), intervalMs);
}

export function stopAutoPilot(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

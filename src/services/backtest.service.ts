import { env } from "../config/env.js";
import type { StrategyType } from "../models/strategy.model.js";
import { NotFoundError } from "../utils/errors.js";
import { istDateKey } from "../utils/marketHours.js";
import { blackScholes } from "../utils/blackScholes.js";
import { estimateTransactionCost } from "./payoff.service.js";
import type { PredictionDto } from "../models/prediction.model.js";
import * as candleRepository from "../repositories/candle.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import { DEFAULT_PREDICTION_PARAMS, predict, type PredictionFeatures, type PredictionParams } from "./predictionEngine.service.js";
import { atrPercent, findCorporateActionBreak, findNearestLevels, realizedVolatility } from "./technicalContext.service.js";
import * as dailyIvRepository from "../repositories/dailyIv.repository.js";
import { SYNTHETIC_STRATEGIES, isNetDebit, settleSynthetic, summarizePricingErrors, wouldTake, type ExpiryCadence, type LiveTradeModel, type PricingCheck, type PricingSample } from "./backtestStrategies.js";
import * as marketSnapshotRepository from "../repositories/marketSnapshot.repository.js";
import { getOptionDailyQuotes } from "./optionHistory.service.js";

/**
 * Backtesting + walk-forward validation (rulebook Parts 69-74).
 *
 * - Runs the SAME prediction engine the live system uses (predict()), fed
 *   only with bars up to and including the decision day - featuresAt()
 *   receives an explicit slice and never sees later bars (Part 71/72).
 * - Walk-forward: parameters are chosen on a training window using only
 *   outcomes that resolved INSIDE that window, then applied unchanged to
 *   the following out-of-sample test window; the window rolls forward.
 * - Historical option chains/expiries are not stored, so strategy P&L uses
 *   MODELLED premiums (Black-Scholes at realized vol) and synthetic expiries
 *   at the horizon - stated in `assumptions`, never presented as real fills
 *   (Parts 73-74).
 */
export interface DailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface BacktestConfig {
  /** Trading days from the decision close to the outcome close. */
  horizonDays: number;
  trainBars: number;
  testBars: number;
}

export const DEFAULT_BACKTEST_CONFIG: BacktestConfig = { horizonDays: 5, trainBars: 120, testBars: 20 };

const TREND_LOOKBACK = 30;
const MOMENTUM_LOOKBACK = 5;
const WARMUP = TREND_LOOKBACK + 2;
const TRADING_TO_CALENDAR = 7 / 5;

export const PARAM_GRID: PredictionParams[] = [0.1, 0.15, 0.25].flatMap((neutralBand) =>
  [0.4, 0.6, 1].flatMap((momentumScale) => [3, 4, 6].map((trendScale) => ({ ...DEFAULT_PREDICTION_PARAMS, neutralBand, momentumScale, trendScale })))
);

/** The same grid fading the evidence (mean reversion) - a research hypothesis, never used live. */
export const CONTRARIAN_GRID: PredictionParams[] = PARAM_GRID.map((params) => ({ ...params, contrarian: true }));

/** Which parameter family the walk-forward may choose from; the default (momentum) params stay the validation fallback either way. */
export type GridChoice = "momentum" | "contrarian" | "both";
const GRIDS: Record<GridChoice, PredictionParams[]> = { momentum: PARAM_GRID, contrarian: CONTRARIAN_GRID, both: [...PARAM_GRID, ...CONTRARIAN_GRID] };

const pct = (to: number, from: number) => (from > 0 ? ((to - from) / from) * 100 : null);

/** Evidence groups that can be switched off for ablation (Part 31). */
export type AblatableGroup = "TREND" | "MOMENTUM" | "STRUCTURE";

/** Prediction inputs as of the close of bars[bars.length - 1] - `bars` must already be sliced to the decision day. */
export function featuresAt(bars: DailyBar[], horizonDays: number, disabled: AblatableGroup[] = []): PredictionFeatures {
  const t = bars.length - 1;
  const today = bars[t];
  const previous = bars[t - 1];
  const points = bars.map((bar) => ({ high: bar.high, low: bar.low, close: bar.close }));
  const { support, resistance } = findNearestLevels(points.slice(-TREND_LOOKBACK - 1, -1), today.close);

  const off = new Set(disabled);
  return {
    spot: today.close,
    mediumTermChangePercent: !off.has("TREND") && t >= TREND_LOOKBACK ? pct(today.close, bars[t - TREND_LOOKBACK].close) : null,
    shortTermChangePercent: !off.has("MOMENTUM") && t >= MOMENTUM_LOOKBACK ? pct(today.close, bars[t - MOMENTUM_LOOKBACK].close) : null,
    intradayChangePercent: off.has("MOMENTUM") ? null : pct(today.close, today.open),
    gapPercent: !off.has("STRUCTURE") && previous ? pct(today.open, previous.close) : null,
    dayHigh: off.has("STRUCTURE") ? null : today.high,
    dayLow: off.has("STRUCTURE") ? null : today.low,
    nearestSupport: off.has("STRUCTURE") ? null : support,
    nearestResistance: off.has("STRUCTURE") ? null : resistance,
    vwapDeviationPercent: null,
    oiFlowRatio: null,
    bookImbalance: null,
    marketChangePercent: null,
    relativeVolume: null,
    relativeRange: null,
    impliedVol: null,
    realizedVol: realizedVolatility(points),
    atrPercent: atrPercent(points, today.close),
    daysToExpiry: horizonDays * TRADING_TO_CALENDAR,
    minutesToClose: null,
    dataQuality: 1,
    now: new Date(`${today.date}T15:30:00+05:30`),
  };
}

export interface BacktestTrade {
  date: string;
  direction: PredictionDto["direction"];
  probabilityUp: number;
  strategy: string | null;
  returnPercent: number;
  directionHit: boolean | null;
  inExpectedRange: boolean | null;
  /** Modelled P&L as % of spot (one unit). Null = no trade (UNCERTAIN / no vol). */
  /** Modelled P&L after round-trip costs and slippage, % of spot (one unit). Null = no trade. */
  pnlPercent: number | null;
  /** Before costs. */
  grossPnlPercent?: number | null;
  /** Round-trip transaction costs + slippage, % of spot. */
  costPercent?: number | null;
  /** Ex-ante market regime at the decision close (trend x volatility) - from bars up to that day only. */
  regime?: string;
  /** Trading days held (entry close to exit close). */
  holdingDays?: number;
  /** Volatility the premiums were priced at: recorded ATM IV, India VIX, or realized vol when neither exists. */
  ivSource?: IvSource;
}

export type IvSource = "RECORDED_IV" | "VIX" | "REALIZED_VOL";
/** Implied vol by decision date (decimal) - what the market actually charged, when it was recorded. */
export type IvByDate = Map<string, { iv: number; source: Exclude<IvSource, "REALIZED_VOL"> }>;

/**
 * Ex-ante regime label from bars[0..t] only: 30-day trend (±4%) and
 * current 20-day realized vol against its own recent history (±25%).
 */
export function regimeAt(bars: DailyBar[]): string {
  const t = bars.length - 1;
  const points = bars.map((bar) => ({ high: bar.high, low: bar.low, close: bar.close }));
  const change = t >= TREND_LOOKBACK ? pct(bars[t].close, bars[t - TREND_LOOKBACK].close) : null;
  const trend = change === null ? "UNKNOWN" : change > 4 ? "BULL" : change < -4 ? "BEAR" : "SIDEWAYS";
  const now = realizedVolatility(points);
  const history = [20, 40, 60, 80, 100, 120]
    .filter((back) => t - back >= 21)
    .map((back) => realizedVolatility(points.slice(0, t - back + 1)))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const median = history.length ? history[Math.floor(history.length / 2)] : null;
  const vol = now === null || median === null ? "UNKNOWN_VOL" : now > median * 1.25 ? "HIGH_VOL" : now < median * 0.75 ? "LOW_VOL" : "NORMAL_VOL";
  return `${trend}_${vol}`;
}

/**
 * Lot size used to turn per-order charges into a per-unit cost when the
 * instrument's own F&O lot isn't known. Flat per-order brokerage spread over
 * the real lot matters: a stock's lot is often thousands of shares.
 */
export const DEFAULT_BACKTEST_LOT = 75;

/** Per-unit round-trip charges + slippage for synthetic legs (env.charges / env.market.slippagePercent). */
function costPerUnit(legs: Array<{ action: "BUY" | "SELL"; optionType: "CE" | "PE"; strike: number; premium: number }>, lotSize = DEFAULT_BACKTEST_LOT): number {
  const dtoLegs = legs.map((leg) => ({
    action: leg.action, optionType: leg.optionType, strike: leg.strike, ltp: leg.premium, entryPrice: leg.premium, expiry: "", instrumentKey: "", symbol: "",
    bid: null, ask: null, volume: null, oi: null, lotSize,
  }));
  const charges = estimateTransactionCost(dtoLegs, lotSize) / lotSize;
  const slippage = legs.reduce((sum, leg) => sum + leg.premium * (env.market.slippagePercent / 100) * 2, 0); // entry and exit
  return charges + slippage;
}

/**
 * Settles one decision at bars[t + horizon]. Strategy per direction, with
 * premiums from Black-Scholes at the decision-day realized vol:
 * UP -> ATM/+1σ bull call spread, DOWN -> ATM/-1σ bear put spread,
 * NEUTRAL -> iron condor with shorts at ±1σ and wings at ±1.5σ.
 */
export function settle(bars: DailyBar[], t: number, horizonDays: number, prediction: PredictionDto, ivByDate?: IvByDate, lotSize?: number): BacktestTrade {
  const spot = bars[t].close;
  const exit = bars[t + horizonDays].close;
  const returnPercent = ((exit - spot) / spot) * 100;
  const range = prediction.expectedRange;
  const sigma = range ? (range.upperBound - range.lowerBound) / 2 : null;

  const directionHit =
    prediction.direction === "UP" ? exit > spot : prediction.direction === "DOWN" ? exit < spot : prediction.direction === "NEUTRAL" && sigma ? Math.abs(exit - spot) < sigma : null;
  const inExpectedRange = range ? exit >= range.lowerBound && exit <= range.upperBound : null;

  const recorded = ivByDate?.get(bars[t].date);
  const vol = recorded?.iv ?? featuresAt(bars.slice(0, t + 1), horizonDays).realizedVol;
  const ivSource: IvSource = recorded ? recorded.source : "REALIZED_VOL";
  if (!sigma || !vol || prediction.direction === "UNCERTAIN") {
    return { date: bars[t].date, direction: prediction.direction, probabilityUp: prediction.probabilityUp, strategy: null, returnPercent, directionHit, inExpectedRange, pnlPercent: null, holdingDays: horizonDays, ivSource };
  }

  const timeYears = (horizonDays * TRADING_TO_CALENDAR) / 365;
  const price = (optionType: "CE" | "PE", strike: number) => blackScholes({ optionType, spot, strike, timeYears, iv: vol, rate: env.market.riskFreeRate })?.price ?? 0;
  const call = (strike: number) => Math.max(0, exit - strike);
  const put = (strike: number) => Math.max(0, strike - exit);

  let strategy: BacktestTrade["strategy"];
  let pnl: number;
  let legs: Array<{ action: "BUY" | "SELL"; optionType: "CE" | "PE"; strike: number; premium: number }>;
  if (prediction.direction === "UP") {
    strategy = "BULL_CALL_SPREAD";
    legs = [{ action: "BUY", optionType: "CE", strike: spot, premium: price("CE", spot) }, { action: "SELL", optionType: "CE", strike: spot + sigma, premium: price("CE", spot + sigma) }];
    pnl = call(spot) - call(spot + sigma) - (price("CE", spot) - price("CE", spot + sigma));
  } else if (prediction.direction === "DOWN") {
    strategy = "BEAR_PUT_SPREAD";
    legs = [{ action: "BUY", optionType: "PE", strike: spot, premium: price("PE", spot) }, { action: "SELL", optionType: "PE", strike: spot - sigma, premium: price("PE", spot - sigma) }];
    pnl = put(spot) - put(spot - sigma) - (price("PE", spot) - price("PE", spot - sigma));
  } else {
    strategy = "IRON_CONDOR";
    legs = [
      { action: "SELL", optionType: "CE", strike: spot + sigma, premium: price("CE", spot + sigma) },
      { action: "BUY", optionType: "CE", strike: spot + 1.5 * sigma, premium: price("CE", spot + 1.5 * sigma) },
      { action: "SELL", optionType: "PE", strike: spot - sigma, premium: price("PE", spot - sigma) },
      { action: "BUY", optionType: "PE", strike: spot - 1.5 * sigma, premium: price("PE", spot - 1.5 * sigma) },
    ];
    const credit = price("CE", spot + sigma) - price("CE", spot + 1.5 * sigma) + price("PE", spot - sigma) - price("PE", spot - 1.5 * sigma);
    pnl = credit - (call(spot + sigma) - call(spot + 1.5 * sigma)) - (put(spot - sigma) - put(spot - 1.5 * sigma));
  }
  const cost = costPerUnit(legs, lotSize);
  const toPct = (value: number) => Math.round((value / spot) * 100 * 10000) / 10000;

  return {
    date: bars[t].date,
    direction: prediction.direction,
    probabilityUp: prediction.probabilityUp,
    strategy,
    returnPercent: Math.round(returnPercent * 1000) / 1000,
    directionHit,
    inExpectedRange,
    pnlPercent: toPct(pnl - cost),
    grossPnlPercent: toPct(pnl),
    costPercent: toPct(cost),
    holdingDays: horizonDays,
    ivSource,
  };
}

export interface BacktestStats {
  decisions: number;
  calls: number;
  abstentions: number;
  directionHitRate: number | null;
  expectedRangeHitRate: number | null;
  trades: number;
  winRate: number | null;
  totalPnlPercent: number;
  avgPnlPercent: number | null;
  maxDrawdownPercent: number;
  /** 5th-percentile single-trade P&L (tail loss). */
  tailLossPercent: number | null;
  /** Brier score of probabilityUp vs "closed higher" (0.25 = coin flip). */
  brierScore: number | null;
  /** Below 30 decisions nothing here is statistically meaningful (Part 70). */
  lowSample: boolean;
  /** Before costs, and the costs themselves (Part 34). */
  grossPnlPercent: number;
  costsPercent: number;
  /** Net P&L per trade (= avgPnlPercent, after costs). */
  expectancyPercent: number | null;
  avgWinPercent: number | null;
  avgLossPercent: number | null;
  /** Gross wins / gross losses, after costs. Null with no losses. */
  profitFactor: number | null;
  /** Trades per decision. */
  turnover: number | null;
  /** Annualized mean/stdev of per-trade net P&L (periods = 252 / holding days). Null below 2 trades or zero variance. */
  sharpe: number | null;
  /** Same with downside deviation only. */
  sortino: number | null;
  maxConsecutiveLosses: number;
  avgHoldingDays: number | null;
  /** mean / (stdev / sqrt(n)) of net P&L - below ~2 the edge is indistinguishable from noise. */
  tStat: number | null;
}

export function summarize(trades: BacktestTrade[]): BacktestStats {
  const calls = trades.filter((trade) => trade.directionHit !== null);
  const ranged = trades.filter((trade) => trade.inExpectedRange !== null);
  const traded = trades.filter((trade) => trade.pnlPercent !== null);
  const pnls = traded.map((trade) => trade.pnlPercent as number);

  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const pnl of pnls) {
    equity += pnl;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  const sorted = [...pnls].sort((a, b) => a - b);
  const wins = pnls.filter((pnl) => pnl > 0);
  const losses = pnls.filter((pnl) => pnl < 0);
  const r = (value: number) => Math.round(value * 10000) / 10000;
  const mean = pnls.length ? pnls.reduce((a, b) => a + b, 0) / pnls.length : 0;
  const sd = pnls.length > 1 ? Math.sqrt(pnls.reduce((sum, pnl) => sum + (pnl - mean) ** 2, 0) / (pnls.length - 1)) : 0;
  const downside = pnls.length > 1 ? Math.sqrt(pnls.reduce((sum, pnl) => sum + Math.min(0, pnl) ** 2, 0) / (pnls.length - 1)) : 0;
  const holding = traded.map((trade) => trade.holdingDays ?? 0).filter((days) => days > 0);
  const avgHolding = holding.length ? holding.reduce((a, b) => a + b, 0) / holding.length : null;
  const periodsPerYear = avgHolding ? 252 / avgHolding : 252;
  let streak = 0;
  let maxStreak = 0;
  for (const pnl of pnls) {
    streak = pnl < 0 ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
  }

  return {
    decisions: trades.length,
    calls: calls.length,
    abstentions: trades.length - calls.length,
    directionHitRate: calls.length ? r(calls.filter((trade) => trade.directionHit).length / calls.length) : null,
    expectedRangeHitRate: ranged.length ? r(ranged.filter((trade) => trade.inExpectedRange).length / ranged.length) : null,
    trades: traded.length,
    winRate: traded.length ? r(pnls.filter((pnl) => pnl > 0).length / traded.length) : null,
    totalPnlPercent: r(pnls.reduce((sum, pnl) => sum + pnl, 0)),
    avgPnlPercent: traded.length ? r(pnls.reduce((sum, pnl) => sum + pnl, 0) / traded.length) : null,
    maxDrawdownPercent: r(maxDrawdown),
    tailLossPercent: sorted.length ? r(sorted[Math.floor(sorted.length * 0.05)]) : null,
    brierScore: trades.length ? r(trades.reduce((sum, trade) => sum + (trade.probabilityUp - (trade.returnPercent > 0 ? 1 : 0)) ** 2, 0) / trades.length) : null,
    lowSample: trades.length < 30,
    grossPnlPercent: r(traded.reduce((sum, trade) => sum + (trade.grossPnlPercent ?? trade.pnlPercent ?? 0), 0)),
    costsPercent: r(traded.reduce((sum, trade) => sum + (trade.costPercent ?? 0), 0)),
    expectancyPercent: traded.length ? r(pnls.reduce((sum, pnl) => sum + pnl, 0) / traded.length) : null,
    avgWinPercent: wins.length ? r(wins.reduce((a, b) => a + b, 0) / wins.length) : null,
    avgLossPercent: losses.length ? r(losses.reduce((a, b) => a + b, 0) / losses.length) : null,
    profitFactor: losses.length ? r(wins.reduce((a, b) => a + b, 0) / Math.abs(losses.reduce((a, b) => a + b, 0))) : null,
    turnover: trades.length ? r(traded.length / trades.length) : null,
    sharpe: sd > 0 ? r((mean / sd) * Math.sqrt(periodsPerYear)) : null,
    sortino: downside > 0 ? r((mean / downside) * Math.sqrt(periodsPerYear)) : null,
    maxConsecutiveLosses: maxStreak,
    avgHoldingDays: avgHolding,
    tStat: sd > 0 ? r(mean / (sd / Math.sqrt(pnls.length))) : null,
  };
}

/** Stats per value of `key` (strategy, regime, ...). */
export function breakdown(trades: BacktestTrade[], key: (trade: BacktestTrade) => string | null): Record<string, BacktestStats> {
  const groups = new Map<string, BacktestTrade[]>();
  for (const trade of trades) {
    const value = key(trade);
    if (value === null) continue;
    groups.set(value, [...(groups.get(value) ?? []), trade]);
  }
  return Object.fromEntries([...groups.entries()].map(([value, group]) => [value, summarize(group)]));
}

export interface CalibrationBin {
  from: number;
  to: number;
  decisions: number;
  /** Mean model probability that the close is higher at the horizon. */
  predictedUp: number | null;
  /** How often it actually was. Well calibrated = close to predictedUp. */
  realizedUp: number | null;
}

/** Reliability table for probabilityUp (Radar spec §14: a score is not a probability until this says so). */
export function calibrationTable(trades: BacktestTrade[]): CalibrationBin[] {
  const edges = [0, 0.3, 0.4, 0.5, 0.6, 0.7, 1.0001];
  return edges.slice(0, -1).map((from, i) => {
    const to = edges[i + 1];
    const bin = trades.filter((trade) => trade.probabilityUp >= from && trade.probabilityUp < to);
    const r = (value: number) => Math.round(value * 1000) / 1000;
    return {
      from,
      to: Math.min(1, to),
      decisions: bin.length,
      predictedUp: bin.length ? r(bin.reduce((sum, trade) => sum + trade.probabilityUp, 0) / bin.length) : null,
      realizedUp: bin.length ? r(bin.filter((trade) => trade.returnPercent > 0).length / bin.length) : null,
    };
  });
}

export type EdgeVerdict = "EDGE" | "NO_EDGE" | "INCONCLUSIVE";

/** Minimum out-of-sample trades before any verdict other than INCONCLUSIVE. */
export const MIN_VERDICT_TRADES = 30;

/**
 * Radar spec §§19-20 - EDGE needs all of: enough trades, positive expectancy
 * after costs, t-stat >= 2, profit factor >= 1.2, beating the best naive
 * baseline, and no overfitting flag. NO_EDGE: enough trades and expectancy
 * <= 0 or t-stat < 1. Everything else is INCONCLUSIVE - never rounded up.
 */
export function edgeVerdict(stats: BacktestStats, bestBaselineExpectancy: number | null, overfitFlags: string[]): { verdict: EdgeVerdict; reasons: string[] } {
  const reasons: string[] = [];
  if (stats.trades < MIN_VERDICT_TRADES) return { verdict: "INCONCLUSIVE", reasons: [`Only ${stats.trades} out-of-sample trades (need ${MIN_VERDICT_TRADES})`] };
  const expectancy = stats.expectancyPercent ?? 0;
  if (expectancy <= 0) return { verdict: "NO_EDGE", reasons: [`Expectancy after costs is ${expectancy}% per trade`] };
  if ((stats.tStat ?? 0) < 1) return { verdict: "NO_EDGE", reasons: [`t-stat ${stats.tStat} - indistinguishable from noise`] };
  if ((stats.tStat ?? 0) < 2) reasons.push(`t-stat ${stats.tStat} below 2`);
  if ((stats.profitFactor ?? Infinity) < 1.2) reasons.push(`Profit factor ${stats.profitFactor} below 1.2`);
  if (bestBaselineExpectancy !== null && expectancy <= bestBaselineExpectancy) reasons.push(`Doesn't beat the best naive baseline (${bestBaselineExpectancy}% per trade)`);
  reasons.push(...overfitFlags);
  return reasons.length ? { verdict: "INCONCLUSIVE", reasons } : { verdict: "EDGE", reasons: ["Positive, significant, beats baselines, no overfitting flag"] };
}

/**
 * Radar spec §20 - an edge that only exists because of one period or one
 * regime, or that needs a different parameter set every window, is
 * treated as overfit.
 */
export function overfittingFlags(trades: BacktestTrade[], windows: Array<{ testFrom: string; testTo: string; chosenParams: PredictionParams }>): string[] {
  const flags: string[] = [];
  const traded = trades.filter((trade) => trade.pnlPercent !== null);
  if (traded.length < 2) return flags;
  const expectancy = (list: BacktestTrade[]) => (list.length ? list.reduce((sum, trade) => sum + (trade.pnlPercent as number), 0) / list.length : 0);
  if (expectancy(traded) <= 0) return flags;

  // One period: drop the single best test window.
  const byWindow = windows.map((window) => traded.filter((trade) => trade.date >= window.testFrom && trade.date <= window.testTo));
  if (byWindow.length > 1) {
    const best = byWindow.reduce((top, list) => (list.reduce((s, t) => s + (t.pnlPercent as number), 0) > top.reduce((s, t) => s + (t.pnlPercent as number), 0) ? list : top), byWindow[0]);
    const rest = traded.filter((trade) => !best.includes(trade));
    if (rest.length && expectancy(rest) <= 0) flags.push("ONE_PERIOD: the edge disappears without its single best test window");
  }

  // One regime: all the profit from one regime, none elsewhere.
  const regimes = breakdown(traded, (trade) => trade.regime ?? null);
  const positive = Object.entries(regimes).filter(([, stats]) => stats.totalPnlPercent > 0);
  const totalPositive = positive.reduce((sum, [, stats]) => sum + stats.totalPnlPercent, 0);
  const others = Object.entries(regimes).filter(([, stats]) => stats.trades >= 5);
  if (positive.length === 1 && others.length > 1 && totalPositive > 0) flags.push(`ONE_REGIME: all profit comes from ${positive[0][0]}`);

  // Parameter instability: a different optimum nearly every window.
  const distinct = new Set(windows.map((window) => JSON.stringify(window.chosenParams))).size;
  if (windows.length >= 4 && distinct / windows.length > 0.6) flags.push(`UNSTABLE_PARAMS: ${distinct} different parameter sets across ${windows.length} windows`);
  return flags;
}

export interface WalkForwardWindow {
  trainFrom: string;
  trainTo: string;
  testFrom: string;
  testTo: string;
  chosenParams: PredictionParams;
  trainHitRate: number | null;
  /** Chosen params on the held-out validation slice of the training window, and the default's; the default is kept unless the chosen set also wins there. */
  validationHitRate: number | null;
  defaultValidationHitRate: number | null;
  test: BacktestStats;
}

export interface WalkForwardResult {
  windows: WalkForwardWindow[];
  /** Aggregate over every out-of-sample test decision. */
  outOfSample: BacktestStats;
  trades: BacktestTrade[];
  /** Out-of-sample stats with each evidence group removed (default params), Part 31. */
  ablation: Array<{ variant: string; stats: BacktestStats }>;
  /** Every defined-risk strategy on every out-of-sample day the engine's call fits it (backtestStrategies.ts). */
  strategyTrades: BacktestTrade[];
  /** Radar spec §19 - out-of-sample stats per strategy (from strategyTrades) and per ex-ante regime (engine trades). */
  byStrategy: Record<string, BacktestStats>;
  byRegime: Record<string, BacktestStats>;
  /** probabilityUp reliability table over the out-of-sample decisions. */
  calibration: CalibrationBin[];
  /** Naive strategies on exactly the same test days - the engine has to beat these. */
  baselines: Array<{ name: string; stats: BacktestStats }>;
  /** Radar spec §20. */
  overfitting: string[];
  verdict: { verdict: EdgeVerdict; reasons: string[] };
  assumptions: string[];
  warnings: string[];
}

function decide(bars: DailyBar[], t: number, horizonDays: number, params: PredictionParams, disabled: AblatableGroup[] = [], ivByDate?: IvByDate, lotSize?: number): BacktestTrade {
  // The explicit slice is the no-lookahead guarantee: the engine is handed
  // bars[0..t] and nothing else.
  const prediction = predict(featuresAt(bars.slice(0, t + 1), horizonDays, disabled), params);
  return settle(bars, t, horizonDays, prediction, ivByDate, lotSize);
}

/** Every strategy the engine would take on day t (given its call and the regime), each settled at the horizon. */
function strategyTradesAt(bars: DailyBar[], t: number, horizonDays: number, params: PredictionParams, regime: string, ivByDate?: IvByDate, lotSize?: number, market?: MarketModel): BacktestTrade[] {
  const prediction = predict(featuresAt(bars.slice(0, t + 1), horizonDays), params);
  const recorded = ivByDate?.get(bars[t].date);
  const iv = recorded?.iv ?? featuresAt(bars.slice(0, t + 1), horizonDays).realizedVol;
  if (!iv) return [];
  const spot = bars[t].close;
  const exit = bars[t + horizonDays].close;
  // The contract auto-pilot buys, closed at the end of the hold at that day's IV and across the measured spread.
  const live: LiveTradeModel | undefined = market ? { cadence: market.cadence, spreadPercent: market.spreadPercent, exitIv: ivByDate?.get(bars[t + horizonDays].date)?.iv ?? null } : undefined;
  const out: BacktestTrade[] = [];
  for (const strategy of SYNTHETIC_STRATEGIES) {
    if (!wouldTake(strategy, prediction, regime)) continue;
    const settled = settleSynthetic({ strategy, spot, exit, iv, decisionDate: bars[t].date, horizonDays, lotSize, live });
    if (!settled) continue;
    out.push({
      date: bars[t].date, direction: prediction.direction, probabilityUp: prediction.probabilityUp, strategy,
      returnPercent: Math.round(((exit - spot) / spot) * 100 * 1000) / 1000, directionHit: null, inExpectedRange: null,
      ...settled, regime, holdingDays: horizonDays, ivSource: recorded ? recorded.source : "REALIZED_VOL",
    });
  }
  return out;
}

/**
 * How the strategy backtest models the market it trades in: the symbol's expiry cadence, and the bid-ask spread (a
 * fraction of the option's mid) measured from recorded quotes - null when too few were recorded.
 */
export interface MarketModel {
  cadence: ExpiryCadence;
  spreadPercent: number | null;
}

export function runWalkForward(bars: DailyBar[], config: BacktestConfig = DEFAULT_BACKTEST_CONFIG, grid: PredictionParams[] = PARAM_GRID, options: { ivByDate?: IvByDate; lotSize?: number; market?: MarketModel } = {}): WalkForwardResult {
  const { ivByDate, market } = options;
  const lotSize = options.lotSize ?? DEFAULT_BACKTEST_LOT;
  const strategyTrades: BacktestTrade[] = [];
  const { horizonDays, trainBars, testBars } = config;
  const windows: WalkForwardWindow[] = [];
  const trades: BacktestTrade[] = [];
  const warnings: string[] = [];

  for (let start = WARMUP; start + trainBars + testBars + horizonDays <= bars.length; start += testBars) {
    const trainEnd = start + trainBars; // exclusive
    // Train = first 75% of the window, validation = the rest. Every label a
    // phase sees resolves before the next phase starts - no peeking forward.
    const validationStart = start + Math.floor(trainBars * 0.75);
    const decisionsIn = (from: number, until: number, params: PredictionParams) => {
      const results: BacktestTrade[] = [];
      for (let t = from; t + horizonDays < until; t++) results.push(decide(bars, t, horizonDays, params));
      return summarize(results);
    };

    let chosen = DEFAULT_PREDICTION_PARAMS;
    let bestScore = -Infinity;
    let chosenHitRate: number | null = null;
    for (const params of grid) {
      const stats = decisionsIn(start, validationStart, params);
      // Reward accuracy, but only over enough calls - a 3-for-3 parameter set is noise.
      const score = stats.directionHitRate !== null && stats.calls >= 15 ? stats.directionHitRate : -1;
      if (score > bestScore) {
        bestScore = score;
        chosen = params;
        chosenHitRate = stats.directionHitRate;
      }
    }
    // Validation: an optimised parameter set must also win on held-out days,
    // otherwise it's treated as overfit and the default is used (Part 49).
    const validationChosen = decisionsIn(validationStart, trainEnd, chosen).directionHitRate;
    const validationDefault = decisionsIn(validationStart, trainEnd, DEFAULT_PREDICTION_PARAMS).directionHitRate;
    if ((validationChosen ?? 0) < (validationDefault ?? 0)) chosen = DEFAULT_PREDICTION_PARAMS;

    const testTrades: BacktestTrade[] = [];
    // Regime is tagged on out-of-sample trades only (the grid search doesn't need it).
    for (let t = trainEnd; t < trainEnd + testBars; t++) {
      const regime = regimeAt(bars.slice(0, t + 1));
      testTrades.push({ ...decide(bars, t, horizonDays, chosen, [], ivByDate, lotSize), regime });
      strategyTrades.push(...strategyTradesAt(bars, t, horizonDays, chosen, regime, ivByDate, lotSize, market));
    }
    trades.push(...testTrades);

    windows.push({
      trainFrom: bars[start].date,
      trainTo: bars[trainEnd - 1].date,
      testFrom: bars[trainEnd].date,
      testTo: bars[trainEnd + testBars - 1].date,
      chosenParams: chosen,
      trainHitRate: chosenHitRate,
      validationHitRate: validationChosen,
      defaultValidationHitRate: validationDefault,
      test: summarize(testTrades),
    });
  }

  if (windows.length === 0) warnings.push(`Not enough history: need at least ${WARMUP + trainBars + testBars + horizonDays} daily bars, have ${bars.length}`);
  const outOfSample = summarize(trades);

  // Ablation over exactly the same out-of-sample test days, default params.
  const testIndices: number[] = [];
  for (const window of windows) {
    const from = bars.findIndex((bar) => bar.date === window.testFrom);
    const to = bars.findIndex((bar) => bar.date === window.testTo);
    for (let t = from; t <= to && t >= 0; t++) testIndices.push(t);
  }
  const variants: Array<[string, AblatableGroup[]]> = [["ALL", []], ["WITHOUT_TREND", ["TREND"]], ["WITHOUT_MOMENTUM", ["MOMENTUM"]], ["WITHOUT_STRUCTURE", ["STRUCTURE"]]];
  const ablation = variants.map(([variant, disabled]) => ({
    variant,
    stats: summarize(testIndices.map((t) => decide(bars, t, horizonDays, DEFAULT_PREDICTION_PARAMS, disabled))),
  }));
  if (outOfSample.lowSample) warnings.push(`Only ${outOfSample.decisions} out-of-sample decisions - results are not statistically reliable`);

  // Naive baselines on the same days, same modelled pricing and costs.
  const forced = (direction: "UP" | "NEUTRAL") => (t: number) => {
    const prediction = predict(featuresAt(bars.slice(0, t + 1), horizonDays), DEFAULT_PREDICTION_PARAMS);
    return settle(bars, t, horizonDays, { ...prediction, direction }, ivByDate, lotSize);
  };
  const baselines = [
    { name: "ALWAYS_BULL_CALL_SPREAD", stats: summarize(testIndices.map(forced("UP"))) },
    { name: "ALWAYS_IRON_CONDOR", stats: summarize(testIndices.map(forced("NEUTRAL"))) },
  ];
  const baselineExpectancies = baselines.map((baseline) => baseline.stats.expectancyPercent).filter((value): value is number => value !== null);
  const bestBaseline = baselineExpectancies.length ? Math.max(...baselineExpectancies) : null;
  const overfitting = overfittingFlags(trades, windows);

  return {
    windows,
    outOfSample,
    trades,
    ablation,
    strategyTrades,
    byStrategy: breakdown(strategyTrades, (trade) => trade.strategy),
    byRegime: breakdown(trades, (trade) => trade.regime ?? null),
    calibration: calibrationTable(trades),
    baselines,
    overfitting,
    verdict: edgeVerdict(outOfSample, bestBaseline, overfitting),
    assumptions: [
      "Prediction engine identical to live, fed only with bars up to each decision day (no look-ahead).",
      "Per window: parameters chosen on the first 75% of the training window, kept only if they also beat the default on the held-out last 25% (validation), then applied unchanged to the test window.",
      "Historical option chains are not stored: premiums are MODELLED with Black-Scholes at the day's recorded implied vol (India VIX / daily ATM IV) where available, else realized vol, with a synthetic expiry at the horizon. No volatility skew; real fills would differ - see pricingCheck for the measured model error against recorded quotes.",
      "Per-strategy results (strategyTrades/byStrategy) open each defined-risk strategy on every out-of-sample day the engine's call fits it; share overlays are measured as the value added over holding the shares.",
      "Flow, VWAP, order-book and market-index evidence are unavailable historically, so the backtest exercises trend/momentum/structure only.",
      `Modelled P&L is net of round-trip charges (env.charges, at a lot of ${lotSize}) and ${env.market.slippagePercent}% slippage per leg per side; grossPnlPercent shows it before costs.`,
    ],
    warnings,
  };
}

/**
 * What the market actually charged: India VIX daily closes for indices
 * (NIFTY's own implied vol - an approximation for other indices), the
 * recorded daily ATM IV for stocks. Missing days fall back to realized vol.
 */
async function loadIvHistory(symbol: string, isIndex: boolean, from: Date, to: Date): Promise<IvByDate> {
  const byDate: IvByDate = new Map();
  try {
    if (isIndex) {
      const vix = await instrumentRepository.findBySymbol("INDIA VIX");
      if (vix) {
        for (const candle of await candleRepository.findRange(vix.id, "day", from, to)) {
          const close = Number(candle.close);
          if (close > 0) byDate.set(istDateKey(candle.timestamp), { iv: close / 100, source: "VIX" });
        }
      }
    } else {
      for (const row of await dailyIvRepository.findSince(symbol, istDateKey(from))) {
        if (row.atmIv > 0) byDate.set(row.date, { iv: row.atmIv, source: "RECORDED_IV" });
      }
    }
  } catch {
    // No IV history is a pricing downgrade (realized vol), not a failure.
  }
  return byDate;
}

/** Most quotes one pricing check prices - spread evenly over the history, so a long one stays quick. */
const MAX_PRICING_QUOTES = 5000;

/**
 * Recorded quotes to measure the pricing model against: the daily option history (both tiers, ~400 days) when it
 * has any, else the last minutes still in Postgres.
 */
async function recordedQuotes(underlyingSymbol?: string) {
  const to = istDateKey(new Date());
  const from = istDateKey(new Date(Date.now() - 400 * 86_400_000));
  const history = await getOptionDailyQuotes({ from, to, underlyingSymbol }).catch(() => []);
  if (history.length === 0) return marketSnapshotRepository.sampleRecordedOptionQuotes({ underlyingSymbol });
  const step = Math.max(1, Math.ceil(history.length / MAX_PRICING_QUOTES));
  return history
    .filter((_, i) => i % step === 0)
    .map((q) => ({ underlyingSymbol: q.underlyingSymbol, optionType: q.optionType, strike: q.strike, expiry: new Date(`${q.expiry}T00:00:00.000Z`), bid: q.bid, ask: q.ask, underlyingPrice: q.underlyingPrice, capturedAt: new Date(q.capturedAt) }));
}

/**
 * Prices recorded option quotes the way the backtest would (Black-Scholes at
 * that day's VIX / recorded ATM IV) and measures the miss against the real
 * mid. Quotes on days with no IV record are skipped, not guessed.
 */
export async function checkPricingModel(options: { underlyingSymbol?: string } = {}): Promise<PricingCheck> {
  const quotes = await recordedQuotes(options.underlyingSymbol);
  const ivCache = new Map<string, IvByDate>();
  const samples: PricingSample[] = [];
  let skipped = 0;
  for (const quote of quotes) {
    let ivs = ivCache.get(quote.underlyingSymbol);
    if (!ivs) {
      const instrument = await instrumentRepository.findBySymbol(quote.underlyingSymbol).catch(() => null);
      const to = new Date();
      ivs = await loadIvHistory(quote.underlyingSymbol, String(instrument?.instrumentType) === "INDEX", new Date(to.getTime() - 400 * 86_400_000), to);
      ivCache.set(quote.underlyingSymbol, ivs);
    }
    const iv = ivs.get(istDateKey(quote.capturedAt))?.iv;
    const expiryAt = new Date(`${quote.expiry.toISOString().slice(0, 10)}T10:00:00.000Z`).getTime();
    const years = (expiryAt - quote.capturedAt.getTime()) / (365 * 86_400_000);
    if (!iv || !(years > 0) || !(quote.underlyingPrice > 0)) {
      skipped++;
      continue;
    }
    const modelled = blackScholes({ optionType: quote.optionType, spot: quote.underlyingPrice, strike: quote.strike, timeYears: years, iv, rate: env.market.riskFreeRate })?.price;
    const mid = (quote.bid + quote.ask) / 2;
    if (modelled === undefined || !(mid > 0)) continue;
    samples.push({ moneyness: quote.strike / quote.underlyingPrice - 1, modelled, mid, spread: (quote.ask - quote.bid) / mid });
  }
  return summarizePricingErrors(samples, skipped);
}

/** Fewest recorded quotes before a measured spread replaces the flat slippage assumption. */
export const MIN_SPREAD_SAMPLES = 50;

/**
 * The median bid-ask spread (fraction of mid) of recorded option quotes on these underlyings - what a backtest trade
 * really pays to get in and out. Null with fewer than MIN_SPREAD_SAMPLES quotes.
 */
export async function measuredSpread(symbols: string[]): Promise<number | null> {
  const wanted = new Set(symbols.map((symbol) => symbol.toUpperCase()));
  const spreads = (await recordedQuotes())
    .filter((quote) => wanted.has(quote.underlyingSymbol.toUpperCase()) && quote.bid > 0 && quote.ask >= quote.bid)
    .map((quote) => (quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2))
    .sort((a, b) => a - b);
  return spreads.length >= MIN_SPREAD_SAMPLES ? Math.round(spreads[Math.floor(spreads.length / 2)] * 10000) / 10000 : null;
}

/** Completed daily sessions for a symbol, oldest first: deduped, today's forming bar dropped, history before a split cut off. */
export async function loadCompletedDailyBars(symbol: string, from: Date, to: Date) {
  const instrument = await instrumentRepository.findBySymbolIncludingInactive(symbol);
  if (!instrument) throw new NotFoundError(`Instrument '${symbol}' not found`);
  const candles = await candleRepository.findRange(instrument.id, "day", from, to);
  const bars: DailyBar[] = candles
    .map((candle) => ({ date: istDateKey(candle.timestamp), open: Number(candle.open), high: Number(candle.high), low: Number(candle.low), close: Number(candle.close) }))
    .filter((bar) => bar.open > 0 && bar.close > 0 && bar.high >= bar.low);

  // Stored candles can include today's still-forming bar - a backtest
  // decision must only ever use completed sessions.
  const today = istDateKey(new Date());
  const completed = bars.filter((bar) => bar.date < today);
  let deduped = [...new Map(completed.map((bar) => [bar.date, bar])).values()].sort((a, b) => a.date.localeCompare(b.date));
  // Radar spec §19: unadjusted splits/bonuses would create fake crashes and fake trades - use only post-break history.
  const corporateBreak = String(instrument.instrumentType) === "INDEX" ? null : findCorporateActionBreak(deduped, null);
  if (corporateBreak) deduped = deduped.slice(corporateBreak.from);
  return { instrument, bars: deduped, corporateBreak };
}

/** Loads a symbol's stored daily candles and runs the walk-forward. */
/** NIFTY and SENSEX list weekly options; every other index and every stock lists monthlies. */
export const cadenceFor = (symbol: string): ExpiryCadence => (["NIFTY", "SENSEX"].includes(symbol.toUpperCase()) ? "WEEKLY" : "MONTHLY");

export async function runBacktestForSymbol(input: { symbol: string; from?: Date; to?: Date; grid?: GridChoice; spreadPercent?: number | null } & Partial<BacktestConfig>): Promise<WalkForwardResult & { symbol: string; bars: number }> {
  const to = input.to ?? new Date();
  const from = input.from ?? new Date(to.getTime() - 2 * 365 * 86_400_000);
  const { instrument, bars: deduped, corporateBreak } = await loadCompletedDailyBars(input.symbol, from, to);

  const config: BacktestConfig = {
    horizonDays: input.horizonDays ?? DEFAULT_BACKTEST_CONFIG.horizonDays,
    trainBars: input.trainBars ?? DEFAULT_BACKTEST_CONFIG.trainBars,
    testBars: input.testBars ?? DEFAULT_BACKTEST_CONFIG.testBars,
  };
  const ivByDate = await loadIvHistory(input.symbol, String(instrument.instrumentType) === "INDEX", from, to);
  // Charges are per order, so the per-unit cost depends on the real contract size.
  const lotSize = (await instrumentRepository.findNearestFuture(input.symbol).catch(() => null))?.lotSize ?? DEFAULT_BACKTEST_LOT;
  const grid = input.grid ?? "momentum";
  const market: MarketModel = { cadence: cadenceFor(input.symbol), spreadPercent: input.spreadPercent ?? null };
  const result = runWalkForward(deduped, config, GRIDS[grid], { ivByDate, lotSize, market });
  result.assumptions.push(
    `Strategies are traded as auto-pilot trades them: bought in the ${market.cadence.toLowerCase()} contract that expires after the hold and closed at the end of it at that day's implied vol, paying ${market.spreadPercent !== null ? `the measured ${Math.round(market.spreadPercent * 1000) / 10}% bid-ask spread` : `${env.market.slippagePercent}% slippage (no measured spread)`} on entry and exit.`
  );
  if (grid !== "momentum") result.assumptions.push(`Parameter grid: ${grid} - contrarian (mean-reversion) sets are chosen per window only if they beat the default momentum params on the held-out validation days.`);
  const priced = result.trades.filter((trade) => trade.ivSource);
  const recordedShare = priced.length ? priced.filter((trade) => trade.ivSource !== "REALIZED_VOL").length / priced.length : 0;
  result.assumptions.push(`${Math.round(recordedShare * 100)}% of decisions priced at recorded implied vol (${String(instrument.instrumentType) === "INDEX" ? "India VIX" : "daily ATM IV"}); the rest at realized vol, which understates what option sellers actually collected.`);
  if (corporateBreak) result.warnings.unshift(`Split-sized price break (x${corporateBreak.ratio}) in stored candles - ${corporateBreak.from} earlier bars dropped`);
  return { symbol: input.symbol, bars: deduped.length, ...result };
}

/** Strategies the historical backtest can price (every defined-risk one); restricted structures are never recommended, so never tested. */
export const BACKTESTED_STRATEGIES: readonly string[] = SYNTHETIC_STRATEGIES;

export interface StrategyValidation {
  strategy: string;
  pooled: BacktestStats;
  symbolsTested: number;
  /** Symbols (with >= 10 trades of it) where this strategy's expectancy after costs was positive. */
  symbolsPositive: number;
  flags: string[];
  verdict: EdgeVerdict;
  reasons: string[];
}

export interface CrossSymbolValidation {
  symbols: Array<{ symbol: string; bars: number; verdict: EdgeVerdict; expectancyPercent: number | null; trades: number; warnings: string[] }>;
  strategies: StrategyValidation[];
  untested: string[];
  /** Plain-language actions - never applied automatically; an admin applies them via the strategy config. */
  recommendations: string[];
  /** Measured error of the backtest's modelled premiums vs real recorded quotes (null = not run). */
  pricingCheck?: PricingCheck | null;
  /** Symbols tested that are no longer tracked/active - included to reduce survivorship bias. */
  inactiveSymbolsIncluded?: string[];
  assumptions: string[];
}

/**
 * Radar spec §20 across stocks: pools every symbol's out-of-sample trades
 * per strategy. An edge that exists in fewer than half the symbols tested,
 * or that disappears without its single best symbol, is ONE_STOCK - overfit.
 */
/** Share of a premium-paying strategy's trades that must be priced at recorded implied vol before it can show an EDGE. */
export const MIN_MARKET_IV_SHARE = 0.6;

export function aggregateValidation(runs: Array<{ symbol: string; bars: number; result: WalkForwardResult }>, allStrategies: readonly string[] = []): CrossSymbolValidation {
  const strategies: StrategyValidation[] = [];
  const baselineExpectancy = (() => {
    let weighted = 0;
    let n = 0;
    for (const { result } of runs) {
      const best = result.baselines.reduce<BacktestStats | null>((top, b) => (b.stats.expectancyPercent !== null && (!top || (b.stats.expectancyPercent ?? -Infinity) > (top.expectancyPercent ?? -Infinity)) ? b.stats : top), null);
      if (best?.expectancyPercent !== null && best?.expectancyPercent !== undefined) {
        weighted += best.expectancyPercent * best.trades;
        n += best.trades;
      }
    }
    return n ? Math.round((weighted / n) * 10000) / 10000 : null;
  })();

  for (const strategy of BACKTESTED_STRATEGIES) {
    const perSymbol = runs.map(({ symbol, result }) => ({ symbol, trades: (result.strategyTrades ?? result.trades).filter((trade) => trade.strategy === strategy && trade.pnlPercent !== null) }));
    const pooledTrades = perSymbol.flatMap((entry) => entry.trades);
    const pooled = summarize(pooledTrades);
    const eligible = perSymbol.filter((entry) => entry.trades.length >= 10);
    const expectancy = (list: BacktestTrade[]) => (list.length ? list.reduce((sum, trade) => sum + (trade.pnlPercent as number), 0) / list.length : 0);
    const positive = eligible.filter((entry) => expectancy(entry.trades) > 0).length;

    const flags: string[] = [];
    if ((pooled.expectancyPercent ?? 0) > 0 && eligible.length >= 2) {
      if (positive < eligible.length / 2) flags.push(`ONE_STOCK: positive in only ${positive} of ${eligible.length} symbols`);
      const bestSymbol = eligible.reduce((top, entry) => (expectancy(entry.trades) * entry.trades.length > expectancy(top.trades) * top.trades.length ? entry : top), eligible[0]);
      const withoutBest = pooledTrades.filter((trade) => !bestSymbol.trades.includes(trade));
      if (withoutBest.length && expectancy(withoutBest) <= 0) flags.push(`ONE_STOCK: the edge disappears without ${bestSymbol.symbol}`);
    }
    // A strategy that pays premium looks better priced at realized vol than at what the market charges (implied vol
    // usually runs above it), so its edge only counts when most of its trades were priced at the market's own IV.
    const priced = pooledTrades.filter((trade) => trade.ivSource);
    const marketShare = priced.length ? priced.filter((trade) => trade.ivSource !== "REALIZED_VOL").length / priced.length : 0;
    if (isNetDebit(strategy as StrategyType) && priced.length > 0 && marketShare < MIN_MARKET_IV_SHARE) {
      flags.push(`PRICED_AT_REALIZED_VOL: only ${Math.round(marketShare * 100)}% of trades priced at the market's implied vol (need ${MIN_MARKET_IV_SHARE * 100}%) - buying options looks cheaper than it was`);
    }
    // Per-symbol period/regime/parameter flags: one noisy symbol doesn't condemn a strategy, a third of them does.
    const flagged = eligible.filter((entry) => (runs.find((run) => run.symbol === entry.symbol)?.result.overfitting.length ?? 0) > 0);
    if (eligible.length > 0 && flagged.length > eligible.length / 3) {
      flags.push(`OVERFIT_IN_MANY: ${flagged.length}/${eligible.length} symbols show period/regime/parameter overfitting (${flagged.map((entry) => entry.symbol).join(", ")})`);
    }
    const { verdict, reasons } = edgeVerdict(pooled, baselineExpectancy, flags);
    strategies.push({ strategy, pooled, symbolsTested: eligible.length, symbolsPositive: positive, flags, verdict, reasons });
  }

  const untested = allStrategies.filter((strategy) => !BACKTESTED_STRATEGIES.includes(strategy));
  const recommendations = [
    ...strategies.filter((s) => s.verdict === "NO_EDGE").map((s) => `Disable ${s.strategy} in the strategy config: no out-of-sample edge after costs (${s.reasons.join("; ")}).`),
    ...strategies.filter((s) => s.verdict === "INCONCLUSIVE").map((s) => `Keep ${s.strategy} at WATCH-only / paper until the evidence improves (${s.reasons.join("; ")}).`),
    ...strategies.filter((s) => s.verdict === "EDGE").map((s) => `${s.strategy}: evidence supports it across ${s.symbolsPositive}/${s.symbolsTested} symbols - keep enabled, keep monitoring live calibration.`),
    ...(untested.length ? [`Not backtested because they are never recommended (restricted, unlimited loss): ${untested.join(", ")}.`] : []),
  ];

  return {
    symbols: runs.map(({ symbol, bars, result }) => ({ symbol, bars, verdict: result.verdict.verdict, expectancyPercent: result.outOfSample.expectancyPercent, trades: result.outOfSample.trades, warnings: result.warnings })),
    strategies,
    untested,
    recommendations,
    assumptions: [
      ...(runs[0]?.result.assumptions ?? []),
      "Pooled across symbols: each strategy's out-of-sample trades from every symbol's own walk-forward.",
      "Survivorship: every symbol with stored history is tested, including ones no longer tracked; names dropped before their history was synced are still missing, which can bias results upward.",
    ],
  };
}

/** Runs the walk-forward for each symbol (sequentially - bounded DB load) and aggregates. */
export async function validateAcrossSymbols(input: { symbols?: string[]; from?: Date; to?: Date; grid?: GridChoice } & Partial<BacktestConfig>, allStrategies: readonly string[] = []): Promise<CrossSymbolValidation> {
  // Default universe: every index/stock with stored history - including ones no longer tracked (survivorship).
  const withHistory = input.symbols?.length ? [] : await candleRepository.findSymbolsWithDailyCandles().catch(() => []);
  const symbols = input.symbols?.length
    ? input.symbols
    : [...new Set([...(await instrumentRepository.findTrackedUnderlyings()).map((instrument) => instrument.underlyingSymbol ?? instrument.symbol), ...withHistory.map((row) => row.symbol)])];
  // Only what can actually be traded: INDIA VIX is tracked as an input, and backtesting options on it prices trades that can't exist.
  const tradable: string[] = [];
  for (const symbol of symbols) if (await instrumentRepository.hasDerivatives(symbol).catch(() => true)) tradable.push(symbol);
  symbols.splice(0, symbols.length, ...tradable);
  const inactive = withHistory.filter((row) => !row.isActive && !withHistory.some((other) => other.symbol === row.symbol && other.isActive)).map((row) => row.symbol);
  const runs: Array<{ symbol: string; bars: number; result: WalkForwardResult }> = [];
  const spreadPercent = await measuredSpread(symbols).catch(() => null);
  for (const symbol of symbols) {
    try {
      const { symbol: s, bars, ...result } = await runBacktestForSymbol({ ...input, symbol, spreadPercent });
      runs.push({ symbol: s, bars, result });
    } catch {
      // A symbol without an instrument/candles is simply not part of the sample.
    }
  }
  const validation = aggregateValidation(runs, allStrategies);
  validation.inactiveSymbolsIncluded = inactive.filter((symbol) => runs.some((run) => run.symbol === symbol));
  validation.pricingCheck = await checkPricingModel().catch(() => null);
  if (validation.inactiveSymbolsIncluded.length === 0) {
    validation.assumptions.push("No delisted/untracked symbols had stored history, so survivorship bias can't be corrected beyond this - history for names dropped before candles were synced was never recorded.");
  }
  return validation;
}

import type { Bar } from "../types/futures.types.js";
import { OIClassification } from "../types/futures.types.js";
import type { FuturesQuoteDto } from "../types/marketData.types.js";
import { barCloseTime, type Timeframe } from "../calculations/candles.js";
import { roundTripCharges } from "../calculations/charges.js";
import type { BacktestTrade } from "../calculations/backtestMetrics.js";
import type { RadarConfig } from "../configurations/radar.config.js";
import type { BacktestConfig } from "../configurations/backtest.config.js";
import { buildFeatures } from "./features.js";
import { buildTradePlan } from "./trade.js";
import { isEligible, PROFILE_TIMEFRAMES, type Features, type Profile, type Side, type StrategyPlugin } from "./types.js";

/**
 * Futures strategy backtest for one symbol (spec Part J). Pure.
 *
 * - The SAME strategy plugins, features and trade builder the live Radar uses.
 * - At each entry-timeframe bar close t, every timeframe sees only bars CLOSED by t (no look-ahead).
 * - Signal at the close of bar t; entry at the NEXT bar's open plus slippage - skipped if that open is outside the
 *   planned entry range (no chasing) or already beyond the stop. Intraday never carries an entry overnight.
 * - Exit at the stop, the configured target, the time limit, or (intraday) the session close. A bar touching both stop
 *   and target counts as the stop; a gap through the stop exits at the open. Slippage on exit too; real charges.
 * - Strategy level: each strategy's own required conditions decide the entry (spec "independent backtesting per
 *   strategy"); the net reward-to-risk and spread gates apply as they do live. One open trade per strategy and side.
 *
 * Data limits (stated in every result): spot candles with zero basis; no historical OI (FUT-02 can't trigger), sector
 * or event history; today's lot size for the whole period.
 */

const istDay = (time: number) => new Date(time + 5.5 * 3_600_000).toISOString().slice(0, 10);

export interface SymbolBacktestInput {
  underlying: string;
  segment: "INDEX" | "STOCK";
  profile: Profile;
  /** Closed bars, oldest first. */
  bars: { entry: Bar[]; confirmation: Bar[]; primary: Bar[]; daily: Bar[] };
  lotSize: number;
  tickSize: number;
  strategies: StrategyPlugin[];
  radar: RadarConfig;
  backtest: BacktestConfig;
  /** Only signals whose bar closes inside [from, to] (epoch ms) are taken; earlier bars still warm the indicators up. */
  window?: { from: number; to: number };
  /**
   * Position size. null/undefined = 1 lot per trade (the default). A number = the rupees one trade may lose at its
   * stop: lots = floor(budget / (stop distance x lot size)); a signal whose single lot already risks more is skipped
   * and counted (tooLargeForCapital), never shrunk to a fractional lot.
   */
  riskBudget?: number | null;
  /**
   * Optional per-bar feature cache, for running several settings variants over the same bars (a parameter study):
   * features depend only on the bars, never on stop/target/R:R settings. Omitted = computed every time, as before.
   */
  featureCache?: Map<number, Features | null>;
}

export interface SymbolBacktestResult {
  trades: BacktestTrade[];
  barsTested: number;
  firstTested: number | null;
  lastTested: number | null;
  skippedEntries: { outsideEntryRange: number; rewardRisk: number; overnight: number; tooLargeForCapital: number };
}

/**
 * Features at entry bar `i` from CLOSED bars only (c / p / d = how many confirmation / primary / daily bars had closed by
 * then), with the spot price standing in for the futures quote (no historical futures book). Shared by the backtest and
 * the signal replay so both feed the production strategies exactly what the radar would have seen at that bar.
 */
export function spotFeaturesAt(a: {
  underlying: string; segment: "INDEX" | "STOCK"; profile: Profile;
  bars: { entry: Bar[]; confirmation: Bar[]; primary: Bar[]; daily: Bar[] };
  i: number; c: number; p: number; d: number; lotSize: number; tickSize: number; assumedSpreadPercent: number;
  event: { available: boolean; blockingEvent: string | null };
  /** Research only: point-in-time futures context (historical OI, futures change, fair value, sector). Absent = as before. */
  context?: HistoricalFuturesContext | null;
}): Features | null {
  const { bars, i, c, p, d } = a;
  const bar = bars.entry[i];
  const entryWin = bars.entry.slice(Math.max(0, i - 249), i + 1);
  const prevClose = d > 0 ? bars.daily[d - 1].close : null;
  const half = (a.assumedSpreadPercent / 200) * bar.close;
  const x = a.context ?? null;
  const quote = {
    instrumentKey: `BT|${a.underlying}`, tradingSymbol: `${a.underlying} (spot, backtest)`, underlying: a.underlying, segment: a.segment,
    contractMonth: "CURRENT", expiry: "9999-12-31", lotSize: a.lotSize, tickSize: a.tickSize,
    ltp: bar.close, bid: bar.close - half, ask: bar.close + half, basisPriceSource: "LTP", basis: 0, spot: bar.close,
    changePct: x ? x.changePct : prevClose ? (100 * (bar.close - prevClose)) / prevClose : null,
    oiChangePct: x ? x.oiChangePct : null, oiBuildup: x ? x.oiBuildup : OIClassification.UNAVAILABLE,
    intradayBuildup: x ? x.intradayBuildup : { classification: OIClassification.UNAVAILABLE, persistence: 0, confirmed: false },
    fairValueDeviationPct: x ? x.fairValueDeviationPct : null, spreadPct: a.assumedSpreadPercent, fresh: true,
  } as unknown as FuturesQuoteDto;
  return buildFeatures({
    underlying: a.underlying, segment: a.segment, profile: a.profile,
    bars: { entry: entryWin, confirmation: bars.confirmation.slice(Math.max(0, c - 150), c), primary: bars.primary.slice(Math.max(0, p - 150), p), daily: bars.daily.slice(Math.max(0, d - 260), d) },
    quote, event: a.event, sector: x ? x.sector : null,
  });
}

/**
 * Point-in-time futures market context for historical research scans: the fields the live futures quote supplies
 * (futures change vs the previous close, OI change vs the previous day, daily and intraday OI build-up, fair-value
 * deviation) plus the sector read - each computed from data available at the scan time only. Null fields = unknown.
 */
export interface HistoricalFuturesContext {
  changePct: number | null;
  oiChangePct: number | null;
  oiBuildup: OIClassification;
  intradayBuildup: { classification: OIClassification; persistence: number; confirmed: boolean };
  fairValueDeviationPct: number | null;
  sector: Features["sector"];
}

/** Index of the last element whose close time <= t (bars sorted), or -1. */
export function closedCount(bars: Bar[], closeTimes: number[], t: number, from: number): number {
  let k = from;
  while (k < bars.length && closeTimes[k] <= t) k++;
  return k;
}

export function backtestSymbol(input: SymbolBacktestInput): SymbolBacktestResult {
  const { bars, profile, radar, backtest } = input;
  const tf = PROFILE_TIMEFRAMES[profile];
  const close = (arr: Bar[], frame: Timeframe) => arr.map((b) => barCloseTime(b.time, frame));
  const entryClose = close(bars.entry, tf.entry);
  const confClose = close(bars.confirmation, tf.confirmation);
  const primClose = close(bars.primary, tf.primary);
  const dailyClose = close(bars.daily, "day");
  const slip = backtest.slippageBps / 10_000;
  const trades: BacktestTrade[] = [];
  const openUntil = new Map<string, number>();
  const skipped = { outsideEntryRange: 0, rewardRisk: 0, overnight: 0, tooLargeForCapital: 0 };
  let c = 0;
  let p = 0;
  let d = 0;
  let tested = 0;
  let first: number | null = null;
  let last: number | null = null;

  for (let i = 0; i < bars.entry.length - 1; i++) {
    const t = entryClose[i];
    c = closedCount(bars.confirmation, confClose, t, c);
    p = closedCount(bars.primary, primClose, t, p);
    d = closedCount(bars.daily, dailyClose, t, d);
    if (i + 1 < 60 || c < 60 || p < 60) continue;
    if (input.window && (t < input.window.from || t > input.window.to)) continue;
    const bar = bars.entry[i];
    let features: Features | null;
    if (input.featureCache?.has(i)) {
      features = input.featureCache.get(i)!;
    } else {
      features = spotFeaturesAt({ underlying: input.underlying, segment: input.segment, profile, bars, i, c, p, d, lotSize: input.lotSize, tickSize: input.tickSize, assumedSpreadPercent: backtest.assumedSpreadPercent, event: { available: false, blockingEvent: null } });
      input.featureCache?.set(i, features);
    }
    if (!features || !features.entry.atr) continue;
    tested++;
    first ??= t;
    last = t;
    if (backtest.assumedSpreadPercent > radar.maxSpreadPercent) continue;

    for (const plugin of input.strategies) {
      if (!plugin.profiles.includes(profile) || !radar.enabledStrategies.includes(plugin.id as never)) continue;
      for (const side of plugin.sides as Side[]) {
        const key = `${plugin.id}:${side}`;
        if ((openUntil.get(key) ?? -1) > i) continue;
        const evaluation = plugin.evaluate(features, side);
        if (!evaluation || !isEligible(evaluation.conditions)) continue;
        const plan = buildTradePlan({ side, profile, referencePrice: bar.close, basisOffset: 0, atr: features.entry.atr, structuralStopSpot: evaluation.structuralStop, zonesSpot: features.zones, lotSize: input.lotSize, tickSize: input.tickSize, cfg: radar });
        if (plan.netRewardRisk < radar.minimumNetRewardRisk) { skipped.rewardRisk++; continue; }
        const next = bars.entry[i + 1];
        if (profile === "INTRADAY" && istDay(next.time) !== istDay(bar.time)) { skipped.overnight++; continue; }
        if (next.open < plan.entryRange.minimum || next.open > plan.entryRange.maximum) { skipped.outsideEntryRange++; continue; }
        const dir = side === "BUY" ? 1 : -1;
        // Slippage is applied before exchange tick rounding; entry buys round up and sells round down.
        const fillRaw = next.open * (1 + dir * slip);
        const fill = roundToTick(fillRaw, input.tickSize, dir === 1 ? "up" : "down");
        const stop = plan.stopLoss;
        if (dir * (fill - stop) <= 0) { skipped.outsideEntryRange++; continue; }
        const target = plan.targets[backtest.exitAtTarget - 1].level;
        const riskPts = Math.abs(fill - stop);
        const lots = input.riskBudget == null ? 1 : Math.floor(input.riskBudget / (riskPts * input.lotSize));
        if (lots < 1) { skipped.tooLargeForCapital++; continue; }
        const quantity = input.lotSize * lots;
        let mfe = 0;
        let mae = 0;
        let exit: { price: number; reason: BacktestTrade["exitReason"]; index: number } | null = null;
        for (let j = i + 1; j < bars.entry.length && !exit; j++) {
          const b = bars.entry[j];
          if (j > i + 1 && dir * (b.open - stop) <= 0) { exit = { price: b.open, reason: "STOP", index: j }; break; }
          const stopHit = dir === 1 ? b.low <= stop : b.high >= stop;
          const targetHit = dir === 1 ? b.high >= target : b.low <= target;
          mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - fill)) / riskPts);
          mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - fill)) / riskPts);
          if (stopHit && targetHit) exit = { price: stop, reason: "AMBIGUOUS_STOP", index: j };
          else if (stopHit) exit = { price: stop, reason: "STOP", index: j };
          else if (targetHit) exit = { price: target, reason: "TARGET", index: j };
          else if (profile === "INTRADAY" && (j + 1 >= bars.entry.length || istDay(bars.entry[j + 1].time) !== istDay(b.time))) exit = { price: b.close, reason: "SESSION_END", index: j };
          else if (j - i >= backtest.maxHoldingBars[profile]) exit = { price: b.close, reason: "TIME", index: j };
          else if (j === bars.entry.length - 1) exit = { price: b.close, reason: "END_OF_DATA", index: j };
        }
        if (!exit) continue;
        // Exit buys round up and sells round down. Use those executable prices for both P&L and charges.
        const exitRaw = exit.price * (1 - dir * slip);
        const exitFill = roundToTick(exitRaw, input.tickSize, dir === 1 ? "down" : "up");
        const direction = side === "BUY" ? "LONG" : "SHORT";
        const charges = roundTripCharges(direction, fill, exitFill, quantity, radar.charges);
        const gross = dir * (exitFill - fill) * quantity;
        const net = gross - charges;
        trades.push({
          symbol: input.underlying, strategyId: plugin.id, side, entryTime: next.time, entryPrice: fill,
          exitTime: barCloseTime(bars.entry[exit.index].time, tf.entry), exitPrice: exitFill, exitReason: exit.reason,
          lotSize: input.lotSize, lots, grossPnl: Math.round(gross * 100) / 100, charges, netPnl: Math.round(net * 100) / 100,
          rMultiple: Math.round((net / (riskPts * quantity)) * 1000) / 1000, holdingBars: exit.index - i,
          mfeR: Math.round(mfe * 1000) / 1000, maeR: Math.round(mae * 1000) / 1000,
        });
        openUntil.set(key, exit.index);
      }
    }
  }
  return { trades, barsTested: tested, firstTested: first, lastTested: last, skippedEntries: skipped };
}

function roundToTick(price: number, tick: number, mode: "down" | "up"): number {
  const units = price / tick;
  const rounded = mode === "up" ? Math.ceil(units - 1e-9) : Math.floor(units + 1e-9);
  return Math.round(rounded * tick * 1e8) / 1e8;
}

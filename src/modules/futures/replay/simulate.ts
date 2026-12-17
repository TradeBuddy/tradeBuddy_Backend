import { roundTripCharges } from "../calculations/charges.js";
import type { RadarConfig } from "../configurations/radar.config.js";
import { horizonEnd } from "../services/futuresPrediction.service.js";
import { ema } from "../indicators/series.js";
import { supertrend } from "../indicators/trend.js";
import type { Profile } from "../strategies/types.js";
import type { Bar } from "../types/futures.types.js";
import type { ReplayScan } from "./scanner.js";

/**
 * From replayed scans to recommendations and simulated trades.
 *
 * Recommendations follow the live prediction log's rule exactly: a BUY / SELL becomes a new recommendation only when
 * there is no open one for that underlying + profile (its horizon hasn't ended) or the signal / strategy changed;
 * repeats while one is open are counted as duplicates, never as extra trades.
 *
 * Fills are simulated on later bars only. When a bar touches both the stop and the target, the stop is assumed first.
 * A bar that opens beyond the stop exits at that open (gap). Slippage is applied to the fill prices once; charges are
 * the module's futures charge model on the actual fills.
 */

export type FinalStatus = "EXECUTED" | "NOT_EXECUTED" | "REJECTED_BY_RISK" ;

export interface Recommendation {
  id: string;
  scan: ReplayScan;
  /** Later scans that repeated the same signal while this one was open. */
  duplicates: number;
  /** How many consecutive scans (including this one) kept the same signal. */
  stableScans: number;
  /** What the very next scan said: SAME, FLIP (BUY<->SELL), WATCH/other status, or GONE (NO TRADE). */
  nextScan: "SAME" | "FLIP" | "DOWNGRADED" | "GONE" | "NONE";
  horizonEndsAt: number;
}

export function toRecommendations(scans: ReplayScan[]): { recommendations: Recommendation[]; duplicates: number } {
  const bySeries = new Map<string, ReplayScan[]>();
  for (const s of scans) bySeries.set(`${s.symbol}:${s.profile}`, [...(bySeries.get(`${s.symbol}:${s.profile}`) ?? []), s]);
  const recommendations: Recommendation[] = [];
  let duplicates = 0;
  for (const series of bySeries.values()) {
    series.sort((a, b) => a.t - b.t);
    let open: Recommendation | null = null;
    for (let k = 0; k < series.length; k++) {
      const s = series[k];
      if (s.signal === "NO_TRADE" || s.stop === null || s.targets.length < 3 || s.entryMin === null) continue;
      if (open && s.t < open.horizonEndsAt && open.scan.signal === s.signal && open.scan.strategyId === s.strategyId) {
        open.duplicates++;
        duplicates++;
        continue;
      }
      let stable = 1;
      while (k + stable < series.length && series[k + stable].signal === s.signal) stable++;
      const next = series[k + 1];
      const nextScan: Recommendation["nextScan"] = !next ? "NONE" : next.signal === s.signal ? "SAME" : next.signal === "NO_TRADE" ? (next.status === "WATCH" ? "DOWNGRADED" : "GONE") : "FLIP";
      open = { id: `${s.profile}-${s.symbol}-${s.t}`, scan: s, duplicates: 0, stableScans: stable, nextScan, horizonEndsAt: horizonEnd(s.profile, s.t) };
      recommendations.push(open);
    }
  }
  return { recommendations: recommendations.sort((a, b) => a.scan.t - b.scan.t), duplicates };
}

/**
 * WATCH / AVOID / EMERGING episodes: consecutive scans of one symbol + profile with the same status, direction and
 * candidate strategy are one episode (the first scan is kept). Used for the status-effectiveness table only.
 */
export function statusEpisodes(scans: ReplayScan[], statuses: ReplayScan["classStatus"][]): Recommendation[] {
  const bySeries = new Map<string, ReplayScan[]>();
  for (const s of scans) bySeries.set(`${s.symbol}:${s.profile}`, [...(bySeries.get(`${s.symbol}:${s.profile}`) ?? []), s]);
  const out: Recommendation[] = [];
  for (const series of bySeries.values()) {
    series.sort((a, b) => a.t - b.t);
    let prevKey: string | null = null;
    for (const s of series) {
      const key = statuses.includes(s.classStatus) ? `${s.classStatus}:${s.direction}:${s.candidateStrategyId}` : null;
      if (key && key !== prevKey) out.push({ id: `${s.classStatus}-${s.profile}-${s.symbol}-${s.t}`, scan: s, duplicates: 0, stableScans: 1, nextScan: "NONE", horizonEndsAt: horizonEnd(s.profile, s.t) });
      else if (key && out.length) { out[out.length - 1].duplicates++; out[out.length - 1].stableScans++; }
      prevKey = key;
    }
  }
  return out.sort((a, b) => a.scan.t - b.scan.t);
}

/**
 * Research entries (2026-12-14, late-entry study): PULLBACK_EMA = limit at the entry bar's EMA21 within the next
 * PULLBACK_BARS bars (unfilled if never touched); RETEST = limit half an ATR back toward the signal bar's close;
 * NOT_EXTENDED = the entry zone, skipped when price is already more than MAX_EXTENSION_ATR beyond EMA21 in the trade's
 * direction; BEFORE_1430 = the entry zone, no new intraday entry at or after 14:30 IST.
 */
export type EntryMethod = "ENTRY_ZONE" | "NEXT_OPEN" | "CONFIRM_1" | "CONFIRM_2" | "DELAY_1_BAR" | "PULLBACK_EMA" | "RETEST" | "NOT_EXTENDED" | "BEFORE_1430";
export const PULLBACK_BARS: Record<string, number> = { INTRADAY: 4, SWING: 7, POSITIONAL: 6 };
export const MAX_EXTENSION_ATR = 1.5;
export type StopMethod = { kind: "ORIGINAL" } | { kind: "PERCENT"; value: number } | { kind: "ATR"; value: number };
export type ExitMethod =
  | { kind: "ORIGINAL" }
  | { kind: "RR"; value: number }
  | { kind: "TRAILING" }
  | { kind: "BREAKEVEN" }
  /** After 1R, the stop moves to the price that nets zero after round-trip charges and slippage (not the raw entry). */
  | { kind: "BREAKEVEN_NET" }
  /** After 1R, trail the stop to the lowest low (BUY) / highest high (SELL) of the last `value` closed bars. */
  | { kind: "STRUCTURE_TRAIL"; value: number }
  | { kind: "PARTIAL" }
  | { kind: "OPPOSITE_SIGNAL" }
  | { kind: "EMA" }
  | { kind: "SUPERTREND" }
  | { kind: "END_OF_DAY" }
  | { kind: "HOLD_BARS"; value: number };

export interface Scenario {
  id: string;
  label: string;
  entry: EntryMethod;
  stop: StopMethod;
  exit: ExitMethod;
  slippageBps: number;
  charges: boolean;
}

export interface SimulatedTrade {
  recommendationId: string;
  symbol: string;
  strategyId: string;
  side: "BUY" | "SELL";
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  exitReason: "TARGET" | "STOP" | "AMBIGUOUS_STOP" | "TIME" | "SESSION_END" | "END_OF_DATA" | "TRAIL" | "SIGNAL" | "EMA" | "SUPERTREND";
  lotSize: number;
  lots: number;
  stop: number;
  target: number | null;
  grossPnl: number;
  charges: number;
  netPnl: number;
  rMultiple: number;
  holdingBars: number;
  mfeR: number;
  maeR: number;
  /** Exited at a bar's open beyond the stop (gap through the stop). */
  gapThroughStop: boolean;
  /** Favourable move (in R) from the fill to the best price before exit; used for the reason analysis. */
  priceMovePct: number;
  /** Audit / excursion fields (additive): bars from the fill bar (0) to each event during the trade; null = never. */
  barsToT1?: number | null;
  barsToT2?: number | null;
  barsToT3?: number | null;
  barsToMfe?: number | null;
  barsToMae?: number | null;
  barsToStop?: number | null;
  fillIndex?: number;
  exitIndex?: number;
  /** Filled at the bar's open (true) or at a zone limit inside the bar (false). */
  filledAtOpen?: boolean;
  /** Exited at the target on the fill bar itself, after a mid-bar limit fill - intra-bar order unknown (optimistic). */
  targetOnFillBar?: boolean;
  /** Raw (pre-slippage) fill and exit prices, for the audit's slippage check. */
  rawEntry?: number;
  rawExit?: number;
}

export interface Execution {
  trade: SimulatedTrade | null;
  /** Why it wasn't filled (null when filled). */
  notExecuted: string | null;
}

const istDay = (t: number) => Math.floor((t + 19_800_000) / 86_400_000);

export interface SeriesContext {
  bars: Bar[];
  /** Index of each bar by its open time, for locating a scan's bar. */
  ema21: Array<number | null>;
  supertrendDir: Array<1 | -1 | null>;
}

export function seriesContext(bars: Bar[]): SeriesContext {
  const st = supertrend(bars);
  return { bars, ema21: ema(bars.map((b) => b.close), 21), supertrendDir: st.direction };
}

export function simulate(rec: Recommendation, ctx: SeriesContext, lotSize: number, profile: Profile, sc: Scenario, cfg: { radar: RadarConfig; maxHoldingBars: number; exitAtTarget: 1 | 2 | 3; oppositeSignalAt?: (t: number) => boolean }): Execution {
  const { bars } = ctx;
  const s = rec.scan;
  // READY recommendations trade their signal; WATCH / AVOID episodes (hypothetical only) use the candidate side.
  const side = (s.signal !== "NO_TRADE" ? s.signal : s.direction) as "BUY" | "SELL";
  if (side !== "BUY" && side !== "SELL") return { trade: null, notExecuted: "No direction" };
  if (s.stop === null || s.entryMin === null || s.targets.length < 3) return { trade: null, notExecuted: "No trade plan (entry / stop / targets) for this setup" };
  const dir = side === "BUY" ? 1 : -1;
  const i = s.barIndex;
  if (i + 1 >= bars.length) return { trade: null, notExecuted: "No later bar in the data to fill on" };
  const slip = sc.slippageBps / 10_000;

  // --- entry --------------------------------------------------------------------------------------------------------
  let fillIndex = i + 1;
  let rawFill: number | null = null;
  const next = bars[i + 1];
  if (profile === "INTRADAY" && istDay(next.time) !== istDay(bars[i].time)) return { trade: null, notExecuted: "Intraday signal on the session's last bar - no same-day bar to fill on" };
  const ema = s.indicators.ema21;
  const atrNow = s.indicators.atr ?? 0;
  if (sc.entry === "NOT_EXTENDED" && ema && atrNow > 0 && (dir * (s.price - ema)) / atrNow > MAX_EXTENSION_ATR) return { trade: null, notExecuted: `Skipped: price already ${((dir * (s.price - ema)) / atrNow).toFixed(1)} ATR beyond EMA21 (max ${MAX_EXTENSION_ATR})` };
  if (sc.entry === "BEFORE_1430" && profile === "INTRADAY" && ((s.t + 19_800_000) % 86_400_000) >= 14.5 * 3_600_000) return { trade: null, notExecuted: "Skipped: no new intraday entry at or after 14:30 IST" };
  if (sc.entry === "PULLBACK_EMA" || sc.entry === "RETEST") {
    const limit = sc.entry === "PULLBACK_EMA" ? ema ?? null : bars[i].close - dir * 0.5 * atrNow;
    if (limit === null || !(atrNow > 0)) return { trade: null, notExecuted: "No EMA21 / ATR for a pullback entry" };
    const n = PULLBACK_BARS[profile] ?? 4;
    let hit = -1;
    for (let k = 1; k <= n && i + k < bars.length; k++) {
      const b = bars[i + k];
      if (profile === "INTRADAY" && istDay(b.time) !== istDay(bars[i].time)) break;
      if (dir === 1 ? b.low <= limit : b.high >= limit) { hit = i + k; rawFill = dir === 1 ? Math.min(b.open, limit) : Math.max(b.open, limit); break; }
    }
    if (hit < 0) return { trade: null, notExecuted: `Pullback to ${limit.toFixed(2)} not reached within ${n} bars` };
    fillIndex = hit;
  } else if (sc.entry === "ENTRY_ZONE" || sc.entry === "NOT_EXTENDED" || sc.entry === "BEFORE_1430") {
    const lo = s.entryMin!;
    const hi = s.entryMax!;
    if (next.open >= lo && next.open <= hi) rawFill = next.open;
    else if (next.low <= hi && next.high >= lo) rawFill = dir === 1 ? (next.open > hi ? hi : lo) : next.open < lo ? lo : hi;
    else return { trade: null, notExecuted: `Price left the entry zone ${lo.toFixed(2)}–${hi.toFixed(2)} before it could be filled (next bar ${next.low.toFixed(2)}–${next.high.toFixed(2)})` };
  } else if (sc.entry === "NEXT_OPEN") {
    rawFill = next.open;
  } else if (sc.entry === "DELAY_1_BAR") {
    if (i + 2 >= bars.length) return { trade: null, notExecuted: "No bar after the delay" };
    fillIndex = i + 2;
    rawFill = bars[i + 2].open;
  } else {
    const need = sc.entry === "CONFIRM_1" ? 1 : 2;
    for (let k = 1; k <= need; k++) {
      const b = bars[i + k];
      if (!b) return { trade: null, notExecuted: "No confirmation bars in the data" };
      if (dir * (b.close - bars[i + k - 1].close) <= 0) return { trade: null, notExecuted: `No confirmation: bar ${k} after the signal closed against the ${side}` };
    }
    fillIndex = i + need + 1;
    if (fillIndex >= bars.length) return { trade: null, notExecuted: "No bar after confirmation" };
    rawFill = bars[fillIndex].open;
  }
  if (profile === "INTRADAY" && istDay(bars[fillIndex].time) !== istDay(bars[i].time)) return { trade: null, notExecuted: "Intraday signal at the session close - no same-day fill" };
  const fill = (rawFill as number) * (1 + dir * slip);

  // --- stop and target ----------------------------------------------------------------------------------------------
  const atr = s.indicators.atr ?? 0;
  const stop = sc.stop.kind === "ORIGINAL" ? s.stop! : sc.stop.kind === "PERCENT" ? fill * (1 - (dir * sc.stop.value) / 100) : fill - dir * sc.stop.value * atr;
  if (dir * (fill - stop) <= 0) return { trade: null, notExecuted: `Fill ${fill.toFixed(2)} is already beyond the stop ${stop.toFixed(2)}` };
  const risk = Math.abs(fill - stop);
  const originalTarget = s.targets[cfg.exitAtTarget - 1];
  const target: number | null =
    sc.exit.kind === "ORIGINAL" || sc.exit.kind === "BREAKEVEN" || sc.exit.kind === "BREAKEVEN_NET" ? (sc.stop.kind === "ORIGINAL" ? originalTarget : fill + dir * cfg.exitAtTarget * risk)
    : sc.exit.kind === "RR" ? fill + dir * sc.exit.value * risk
    : sc.exit.kind === "PARTIAL" ? fill + dir * 2 * risk
    : null;
  const lots = sc.exit.kind === "PARTIAL" ? 2 : 1;

  // --- walk forward -------------------------------------------------------------------------------------------------
  let curStop = stop;
  let mfe = 0;
  let mae = 0;
  let best = fill;
  let partialBooked = false;
  let partialPnl = 0;
  let exit: { price: number; reason: SimulatedTrade["exitReason"]; index: number; gap: boolean } | null = null;
  const reach: Array<number | null> = [null, null, null];
  let mfeBar: number | null = null;
  let maeBar: number | null = null;
  const trailMult = cfg.radar.atrStopMultiplier[profile];
  // Net break-even: entry plus (per unit) round-trip charges and exit slippage, so a "break-even" exit really nets ~0.
  const beNet = sc.exit.kind === "BREAKEVEN_NET"
    ? fill + dir * (roundTripCharges(side === "BUY" ? "LONG" : "SHORT", fill, fill, lotSize, cfg.radar.charges) / lotSize + fill * slip)
    : null;
  for (let j = fillIndex; j < bars.length && !exit; j++) {
    const b = bars[j];
    if (j > fillIndex && dir * (b.open - curStop) <= 0) { exit = { price: b.open, reason: curStop === stop ? "STOP" : "TRAIL", index: j, gap: true }; break; }
    const stopHit = dir === 1 ? b.low <= curStop : b.high >= curStop;
    const tgtHit = target !== null && (dir === 1 ? b.high >= target : b.low <= target);
    const fav = (dir * ((dir === 1 ? b.high : b.low) - fill)) / risk;
    const adv = (-dir * ((dir === 1 ? b.low : b.high) - fill)) / risk;
    if (fav > mfe) { mfe = fav; mfeBar = j - fillIndex; }
    if (adv > mae) { mae = adv; maeBar = j - fillIndex; }
    for (let k = 0; k < 3; k++) if (reach[k] === null && s.targets[k] !== undefined && (dir === 1 ? b.high >= s.targets[k] : b.low <= s.targets[k])) reach[k] = j - fillIndex;
    if (stopHit && tgtHit) { exit = { price: curStop, reason: "AMBIGUOUS_STOP", index: j, gap: false }; break; }
    if (stopHit) { exit = { price: curStop, reason: curStop === stop ? "STOP" : "TRAIL", index: j, gap: false }; break; }
    if (sc.exit.kind === "PARTIAL" && !partialBooked && (dir === 1 ? b.high >= fill + dir * risk : b.low <= fill + dir * risk)) {
      partialBooked = true;
      partialPnl = dir * (fill + dir * risk - fill);
      curStop = fill;
    }
    if (tgtHit) { exit = { price: target!, reason: "TARGET", index: j, gap: false }; break; }
    best = dir === 1 ? Math.max(best, b.high) : Math.min(best, b.low);
    if (sc.exit.kind === "TRAILING" && dir * (best - fill) >= risk) curStop = dir === 1 ? Math.max(curStop, best - trailMult * atr) : Math.min(curStop, best + trailMult * atr);
    if (sc.exit.kind === "BREAKEVEN" && dir * (best - fill) >= risk) curStop = dir === 1 ? Math.max(curStop, fill) : Math.min(curStop, fill);
    if (beNet !== null && dir * (best - fill) >= risk) curStop = dir === 1 ? Math.max(curStop, beNet) : Math.min(curStop, beNet);
    if (sc.exit.kind === "STRUCTURE_TRAIL" && dir * (best - fill) >= risk && j - sc.exit.value >= 0) {
      const look = bars.slice(j - sc.exit.value, j);
      const level = dir === 1 ? Math.min(...look.map((x) => x.low)) : Math.max(...look.map((x) => x.high));
      curStop = dir === 1 ? Math.max(curStop, level) : Math.min(curStop, level);
    }
    const lastOfSession = j + 1 >= bars.length || istDay(bars[j + 1].time) !== istDay(b.time);
    if ((profile === "INTRADAY" || sc.exit.kind === "END_OF_DAY") && lastOfSession) { exit = { price: b.close, reason: "SESSION_END", index: j, gap: false }; break; }
    if (sc.exit.kind === "OPPOSITE_SIGNAL" && cfg.oppositeSignalAt?.(b.time)) { exit = { price: b.close, reason: "SIGNAL", index: j, gap: false }; break; }
    if (sc.exit.kind === "EMA" && ctx.ema21[j] !== null && dir * (b.close - ctx.ema21[j]!) < 0) { exit = { price: b.close, reason: "EMA", index: j, gap: false }; break; }
    if (sc.exit.kind === "SUPERTREND" && ctx.supertrendDir[j] !== null && ctx.supertrendDir[j] === -dir) { exit = { price: b.close, reason: "SUPERTREND", index: j, gap: false }; break; }
    const maxBars = sc.exit.kind === "HOLD_BARS" ? sc.exit.value : cfg.maxHoldingBars;
    if (j - fillIndex + 1 >= maxBars) { exit = { price: b.close, reason: "TIME", index: j, gap: false }; break; }
    if (j === bars.length - 1) { exit = { price: b.close, reason: "END_OF_DATA", index: j, gap: false }; break; }
  }
  if (!exit) return { trade: null, notExecuted: "No later bars to exit on" };
  const exitFill = exit.price * (1 - dir * slip);
  const qtyPerLot = lotSize;
  const remainingLots = partialBooked ? lots - 1 : lots;
  const gross = dir * (exitFill - fill) * qtyPerLot * remainingLots + (partialBooked ? partialPnl * qtyPerLot : 0);
  const direction = side === "BUY" ? "LONG" : "SHORT";
  const charges = sc.charges ? roundTripCharges(direction, fill, exitFill, qtyPerLot * lots, cfg.radar.charges) : 0;
  const net = gross - charges;
  return {
    notExecuted: null,
    trade: {
      recommendationId: rec.id, symbol: s.symbol, strategyId: (s.strategyId ?? s.candidateStrategyId)!, side,
      entryTime: bars[fillIndex].time, entryPrice: round2(fill), exitTime: bars[exit.index].time, exitPrice: round2(exitFill), exitReason: exit.reason,
      lotSize, lots, stop: round2(stop), target: target === null ? null : round2(target),
      grossPnl: round2(gross), charges: round2(charges), netPnl: round2(net),
      rMultiple: Math.round((net / (risk * qtyPerLot * lots)) * 1000) / 1000, holdingBars: exit.index - fillIndex + 1,
      mfeR: Math.round(mfe * 1000) / 1000, maeR: Math.round(mae * 1000) / 1000, gapThroughStop: exit.gap,
      priceMovePct: Math.round(((dir * (bars[exit.index].close - fill)) / fill) * 10_000) / 100,
      barsToT1: reach[0], barsToT2: reach[1], barsToT3: reach[2], barsToMfe: mfeBar, barsToMae: maeBar,
      barsToStop: exit.reason === "STOP" || exit.reason === "AMBIGUOUS_STOP" || exit.reason === "TRAIL" ? exit.index - fillIndex : null,
      fillIndex, exitIndex: exit.index, filledAtOpen: rawFill === bars[fillIndex].open,
      targetOnFillBar: exit.reason === "TARGET" && exit.index === fillIndex && rawFill !== bars[fillIndex].open,
      rawEntry: rawFill as number, rawExit: exit.price,
    },
  };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

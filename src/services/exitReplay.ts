import type { StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import type { ExitPlanDto } from "./strategyGates.js";
import { evaluateLockedTrade, type AlertPrefs, type AlertState, type LegQuote, type LockedTradeInput, type MonitorStatus, type RecommendationAction } from "./lockedTradeRules.js";

/**
 * Exit-rule replay (profit-booking rulebook §9) - pure functions, no I/O.
 *
 * Replays a recommendation minute by minute through the SAME monitor the live
 * app runs (evaluateLockedTrade), on recorded quotes, as if it had been
 * entered. Decisions use only quotes up to that minute; an exit fills at the
 * NEXT minute's bid (bought legs) / ask (sold legs), plus slippage as a share
 * of the spread. Baselines replay the same trades with simpler exits, so a
 * rule is judged against "hold to expiry", "fixed target + stop" and "time
 * stop only" - on the same data.
 *
 * Not replayed: the model-driven rules (prediction, regime, radar score),
 * events and the portfolio rules - their inputs are not in the quote archive.
 */

/** One instrument's last quote in one minute, as the snapshot archive stores it. */
export interface ReplayTick {
  at: number;
  bid: number | null;
  ask: number | null;
  ltp: number;
  iv: number | null;
  delta: number | null;
  theta: number | null;
  underlyingPrice: number | null;
}

/** A recommendation replayed as if entered at `enteredAt`; legs carry the executable entry prices of that minute. */
export interface ReplayCandidate {
  id: string;
  underlyingSymbol: string;
  strategy: StrategyType;
  legs: StrategyLegDto[];
  lots: number;
  lotSize: number;
  expiry: string;
  exitPlan: ExitPlanDto;
  /** Per lot. */
  maxLoss: number | null;
  maxProfit: number | null;
  enteredAt: number;
  spotAtEntry: number | null;
  ivMean: number | null;
  expectedMovePercent: number | null;
}

export type ReplayPolicy = "RULEBOOK" | "HOLD_TO_EXPIRY" | "TARGET_AND_STOP" | "TIME_STOP_ONLY";
export const REPLAY_POLICIES: ReplayPolicy[] = ["RULEBOOK", "HOLD_TO_EXPIRY", "TARGET_AND_STOP", "TIME_STOP_ONLY"];

export interface ReplayOptions {
  policy: ReplayPolicy;
  prefs: AlertPrefs;
  /** Extra cost on each exit fill, as a share of that leg's bid/ask spread (0 = exactly at bid/ask). */
  slippage: number;
  /** Round-trip charges (INR) for `lots` of these legs at these prices - the platform's cost model. */
  charges: (legs: StrategyLegDto[], prices: number[], lots: number) => number;
}

export interface ReplayExit {
  at: number;
  lots: number;
  reason: string;
  gross: number;
}

export interface ReplayResult {
  id: string;
  strategy: StrategyType;
  underlyingSymbol: string;
  /** IST month of entry (YYYY-MM) - the walk-forward unit. */
  month: string;
  policy: ReplayPolicy;
  exits: ReplayExit[];
  grossPnl: number;
  charges: number;
  netPnl: number;
  /** Best net P&L the open position showed. */
  peakNetPnl: number;
  /** Peak net minus what was realised (>= 0). */
  givebackFromPeak: number;
  /** The same trade held to its last quote - the reference for "loss avoided" and "missed". */
  holdNetPnl: number;
  /** After the last exit: how much better the full position later got than what was realised (>= 0). */
  missedAfterExit: number;
  closedAt: number;
  /** Minutes inside the trade where some leg had no quote for over 3 minutes - the monitor saw stale data there. */
  gapMinutes: number;
  /** Alert audit, against an independent recomputation of the executable P&L each minute: */
  stopCrossed: boolean;
  /** A STOP_HIT alert came within a minute of the first crossing. */
  stopAlerted: boolean;
  /** STOP_HIT alerts raised while the recomputed P&L was above the stop. */
  falseStopAlerts: number;
  /** First exit-type recommendation (EXIT / BOOK_FULL / PROTECT_PROFIT / INVALIDATED), and its lead over the worst point after it. */
  firstExitSignalAt: number | null;
  leadMinutes: number | null;
}

const round2 = (value: number) => Math.round(value * 100) / 100;
const IST_MS = 330 * 60_000;
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_CLOSE_MIN = 15 * 60 + 30;
const istMinuteOfDay = (ms: number) => {
  const d = new Date(ms + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
export const istMonth = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 7);
const expiryClose = (expiry: string) => Date.parse(`${expiry.slice(0, 10)}T10:00:00.000Z`);
/** Exits act on these recommendations under the rulebook policy. */
const RULEBOOK_EXITS = new Set<RecommendationAction>(["EXIT", "BOOK_FULL", "PROTECT_PROFIT", "INVALIDATED"]);

/** Last tick at or before `at` - `series` sorted by time, `from` a cursor that only moves forward. */
function lastAtOrBefore(series: ReplayTick[], at: number, from: number): number {
  let i = from;
  while (i + 1 < series.length && series[i + 1].at <= at) i++;
  return series[i] && series[i].at <= at ? i : -1;
}

/** Exit price per leg: bought legs sell at the bid, sold legs buy back at the ask - minus slippage. */
function fillPrices(legs: StrategyLegDto[], ticks: Array<ReplayTick | null>, slippage: number): number[] | null {
  const prices: number[] = [];
  for (let i = 0; i < legs.length; i++) {
    const tick = ticks[i];
    if (!tick) return null;
    const spread = tick.bid !== null && tick.ask !== null && tick.ask >= tick.bid ? tick.ask - tick.bid : 0;
    const price = legs[i].action === "BUY" ? (tick.bid ?? tick.ltp) - slippage * spread : (tick.ask ?? tick.ltp) + slippage * spread;
    prices.push(Math.max(0, price));
  }
  return prices;
}

const grossFor = (legs: StrategyLegDto[], entries: number[], exits: number[], lots: number, lotSize: number) =>
  round2(legs.reduce((sum, leg, i) => sum + (leg.action === "BUY" ? exits[i] - entries[i] : entries[i] - exits[i]), 0) * lotSize * lots);

/**
 * Replays one candidate under one policy. Null when the archive has no usable minute after entry.
 * `series` maps instrumentKey -> ticks sorted by time.
 */
export function replayTrade(candidate: ReplayCandidate, series: Map<string, ReplayTick[]>, options: ReplayOptions): ReplayResult | null {
  const legSeries = candidate.legs.map((leg) => series.get(leg.instrumentKey) ?? []);
  if (legSeries.some((s) => s.length === 0)) return null;
  const close = expiryClose(candidate.expiry);
  const minutes = [...new Set(legSeries.flatMap((s) => s.map((tick) => tick.at)))]
    .filter((at) => at > candidate.enteredAt && at < close && istMinuteOfDay(at) >= SESSION_OPEN_MIN && istMinuteOfDay(at) < SESSION_CLOSE_MIN)
    .sort((a, b) => a - b);
  if (minutes.length < 2) return null;

  const entries = candidate.legs.map((leg) => leg.entryPrice ?? leg.ltp);
  const charges = round2(options.charges(candidate.legs, entries, candidate.lots));
  // One-minute bars: a quote from the previous minute is still the latest one, not "stale".
  const prefs: AlertPrefs = { ...options.prefs, staleAfterSeconds: Math.max(options.prefs.staleAfterSeconds, 180) };
  const timeStopAt = Date.parse(candidate.exitPlan.timeStopAt ?? "");

  let alertState: AlertState | null = null;
  let peakPnl = 0;
  let troughPnl: number | null = null;
  let lastPnl: number | null = null;
  let monitorStatus: MonitorStatus = "MONITORING";
  let exitedLots = 0;
  let pending: { lots: number; reason: string } | null = null;
  const exits: ReplayExit[] = [];
  let peakNet = -Infinity;
  let afterExitBestNet = -Infinity;
  let gapMinutes = 0;
  let firstCrossAt: number | null = null;
  let firstStopAlertAt: number | null = null;
  let falseStopAlerts = 0;
  let firstExitSignalAt: number | null = null;
  let troughAfterSignal: { net: number; at: number } | null = null;
  const cursors = legSeries.map(() => 0);
  let lastTicks: Array<ReplayTick | null> = candidate.legs.map(() => null);

  for (const minute of minutes) {
    const ticks = legSeries.map((s, i) => {
      const at = lastAtOrBefore(s, minute, cursors[i]);
      if (at >= 0) cursors[i] = at;
      return at >= 0 ? s[at] : null;
    });
    if (ticks.some((tick) => tick === null)) {
      gapMinutes++;
      continue;
    }
    if (ticks.some((tick) => minute - tick!.at > 3 * 60_000)) gapMinutes++;
    lastTicks = ticks;
    const remaining = candidate.lots - exitedLots;

    // An exit decided last minute fills now.
    if (pending && remaining > 0) {
      const prices = fillPrices(candidate.legs, ticks, options.slippage);
      if (prices) {
        const lots = Math.min(pending.lots, remaining);
        exits.push({ at: minute, lots, reason: pending.reason, gross: grossFor(candidate.legs, entries, prices, lots, candidate.lotSize) });
        // As the live exit does: the open lots' peak / trough / last P&L shrink with them.
        const keep = (remaining - lots) / remaining;
        peakPnl = round2(peakPnl * keep);
        troughPnl = troughPnl === null ? null : round2(troughPnl * keep);
        lastPnl = lastPnl === null ? null : round2(lastPnl * keep);
        exitedLots += lots;
        pending = null;
      }
    }

    // The full position's net, for peak / give-back / "missed after exit".
    const marks = fillPrices(candidate.legs, ticks, 0);
    if (marks) {
      const fullNet = grossFor(candidate.legs, entries, marks, candidate.lots, candidate.lotSize) - charges;
      if (exitedLots < candidate.lots) peakNet = Math.max(peakNet, fullNet);
      else afterExitBestNet = Math.max(afterExitBestNet, fullNet);
      if (firstExitSignalAt !== null && (troughAfterSignal === null || fullNet < troughAfterSignal.net)) troughAfterSignal = { net: fullNet, at: minute };
    }
    if (exitedLots >= candidate.lots) continue;

    const quotes: LegQuote[] = ticks.map((tick) => ({ bid: tick!.bid, ask: tick!.ask, ltp: tick!.ltp, iv: tick!.iv, delta: tick!.delta, theta: tick!.theta, capturedAt: tick!.at }));
    const spotTick = ticks.find((tick) => tick!.underlyingPrice !== null && tick!.underlyingPrice > 0);
    const input: LockedTradeInput = {
      id: candidate.id,
      tradeState: "ENTERED",
      underlyingSymbol: candidate.underlyingSymbol,
      strategy: candidate.strategy,
      expiry: candidate.expiry,
      legs: candidate.legs,
      lots: candidate.lots,
      exitedLots,
      lotSize: candidate.lotSize,
      entryFills: entries.map((price, index) => ({ index, price, source: "MARKET_AT_CONFIRMATION" as const })),
      exitPlan: candidate.exitPlan,
      invalidationLevels: null,
      maxLoss: candidate.maxLoss,
      maxProfit: candidate.maxProfit,
      snapshot: { score: 0, spot: candidate.spotAtEntry, ivMean: candidate.ivMean, eventRisk: null, expectedEdge: null, riskRewardRatio: null, invalidationConditions: [], expectedMovePercent: candidate.expectedMovePercent, lockedAt: new Date(candidate.enteredAt).toISOString() },
      rules: null,
      alertState,
      peakPnl,
      troughPnl,
      lastPnl,
      monitorStatus,
      paused: false,
      archived: false,
      chargesEstimate: charges,
    };
    const result = evaluateLockedTrade(input, {
      now: minute,
      marketOpen: true,
      feedConnected: true,
      quotes,
      spot: spotTick ? { price: spotTick.underlyingPrice!, capturedAt: minute } : null,
      marketState: null,
      radar: null,
      prefs,
      prediction: null,
      events: [],
      portfolio: null,
    });
    // Alert audit: recompute the executable P&L of the open lots independently and compare with the stop alerts.
    const openNow = candidate.lots - exitedLots;
    const independent = marks ? grossFor(candidate.legs, entries, marks, openNow, candidate.lotSize) : null;
    const stopLevel = candidate.exitPlan.stopPnl * openNow;
    const crossed = independent !== null && stopLevel < 0 && independent <= stopLevel;
    if (crossed && firstCrossAt === null) firstCrossAt = minute;
    if (result.alerts.some((a) => a.rule === "STOP_HIT")) {
      if (firstStopAlertAt === null) firstStopAlertAt = minute;
      if (!crossed) falseStopAlerts++;
    }
    if (firstExitSignalAt === null && result.recommendation && RULEBOOK_EXITS.has(result.recommendation.action)) firstExitSignalAt = minute;

    alertState = result.alertState;
    peakPnl = result.peakPnl;
    troughPnl = result.troughPnl;
    lastPnl = result.valuation.pnl ?? lastPnl;
    monitorStatus = result.monitorStatus;

    const rec = result.recommendation;
    const pnl = result.valuation.pnl;
    const net = rec?.risk.netPnl ?? null;
    const left = candidate.lots - exitedLots;
    if (options.policy === "RULEBOOK" && rec) {
      if (RULEBOOK_EXITS.has(rec.action)) pending = { lots: left, reason: `${rec.action}: ${rec.whatChanged[0] ?? rec.headline}` };
      else if (rec.action === "BOOK_PARTIAL" && rec.bookLots) pending = { lots: rec.bookLots, reason: `BOOK_PARTIAL: ${rec.whatChanged[0] ?? rec.headline}` };
    } else if (options.policy === "TARGET_AND_STOP" && pnl !== null && net !== null) {
      const target = candidate.exitPlan.targetPnl * left;
      const stop = candidate.exitPlan.stopPnl * left;
      if (net >= target) pending = { lots: left, reason: "Target 1" };
      else if (pnl <= stop) pending = { lots: left, reason: "Stop" };
    } else if (options.policy === "TIME_STOP_ONLY" && Number.isFinite(timeStopAt) && timeStopAt < close && minute >= timeStopAt) {
      pending = { lots: left, reason: "Time stop" };
    }
  }

  // Whatever is still open is closed at the last quote before expiry.
  const finalPrices = fillPrices(candidate.legs, lastTicks, options.slippage);
  if (!finalPrices) return null;
  const closedAt = minutes[minutes.length - 1];
  const left = candidate.lots - exitedLots;
  if (left > 0) exits.push({ at: closedAt, lots: left, reason: "Held to the last quote before expiry", gross: grossFor(candidate.legs, entries, finalPrices, left, candidate.lotSize) });

  const grossPnl = round2(exits.reduce((sum, exit) => sum + exit.gross, 0));
  const netPnl = round2(grossPnl - charges);
  const holdNetPnl = round2(grossFor(candidate.legs, entries, finalPrices, candidate.lots, candidate.lotSize) - charges);
  const peak = Number.isFinite(peakNet) ? round2(peakNet) : netPnl;
  return {
    id: candidate.id,
    strategy: candidate.strategy,
    underlyingSymbol: candidate.underlyingSymbol,
    month: istMonth(candidate.enteredAt),
    policy: options.policy,
    exits,
    grossPnl,
    charges,
    netPnl,
    peakNetPnl: peak,
    givebackFromPeak: round2(Math.max(0, peak - netPnl)),
    holdNetPnl,
    missedAfterExit: Number.isFinite(afterExitBestNet) ? round2(Math.max(0, afterExitBestNet - netPnl)) : 0,
    closedAt: exits[exits.length - 1]?.at ?? closedAt,
    gapMinutes,
    stopCrossed: firstCrossAt !== null,
    stopAlerted: firstCrossAt !== null && firstStopAlertAt !== null && firstStopAlertAt - firstCrossAt <= 60_000,
    falseStopAlerts,
    firstExitSignalAt,
    leadMinutes: firstExitSignalAt !== null && troughAfterSignal !== null && troughAfterSignal.at > firstExitSignalAt ? Math.round((troughAfterSignal.at - firstExitSignalAt) / 60_000) : null,
  };
}

export interface ReplaySummary {
  trades: number;
  netTotal: number;
  avgNet: number;
  winRate: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  /** Gross wins / gross losses; null with no losses. */
  profitFactor: number | null;
  /** Largest peak-to-trough fall of the cumulative net, trades taken in closing order. */
  maxDrawdown: number;
  avgGivebackFromPeak: number;
  /** Net better than holding the same trade to expiry, summed where it was. */
  lossesAvoidedVsHold: number;
  /** Net worse than holding to expiry, summed where it was - the cost of exiting early. */
  costOfExitingEarly: number;
  missedAfterExitTotal: number;
  /** Data coverage: trades with stale-data minutes, and how many minutes in all. */
  tradesWithGaps: number;
  gapMinutes: number;
  /** Alert audit (section 14): stop crossings without a stop alert within a minute, and stop alerts without a crossing. */
  stopCrossings: number;
  missedCriticalAlerts: number;
  missedCriticalAlertRate: number | null;
  falsePositiveAlerts: number;
  /** Average minutes between the first exit signal and the worst point that followed it. */
  avgLeadMinutes: number | null;
}

export function summarize(results: ReplayResult[]): ReplaySummary {
  const n = results.length;
  const nets = results.map((r) => r.netPnl);
  const wins = nets.filter((x) => x > 0);
  const losses = nets.filter((x) => x <= 0);
  let cumulative = 0;
  let high = 0;
  let maxDrawdown = 0;
  for (const r of [...results].sort((a, b) => a.closedAt - b.closedAt)) {
    cumulative += r.netPnl;
    high = Math.max(high, cumulative);
    maxDrawdown = Math.max(maxDrawdown, high - cumulative);
  }
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  const lossSum = Math.abs(sum(losses));
  return {
    trades: n,
    netTotal: round2(sum(nets)),
    avgNet: n ? round2(sum(nets) / n) : 0,
    winRate: n ? round2((wins.length / n) * 100) : null,
    avgWin: wins.length ? round2(sum(wins) / wins.length) : null,
    avgLoss: losses.length ? round2(sum(losses) / losses.length) : null,
    profitFactor: lossSum > 0 ? round2(sum(wins) / lossSum) : null,
    maxDrawdown: round2(maxDrawdown),
    avgGivebackFromPeak: n ? round2(sum(results.map((r) => r.givebackFromPeak)) / n) : 0,
    lossesAvoidedVsHold: round2(sum(results.map((r) => Math.max(0, r.netPnl - r.holdNetPnl)))),
    costOfExitingEarly: round2(sum(results.map((r) => Math.max(0, r.holdNetPnl - r.netPnl)))),
    missedAfterExitTotal: round2(sum(results.map((r) => r.missedAfterExit))),
    tradesWithGaps: results.filter((r) => r.gapMinutes > 0).length,
    gapMinutes: sum(results.map((r) => r.gapMinutes)),
    stopCrossings: results.filter((r) => r.stopCrossed).length,
    missedCriticalAlerts: results.filter((r) => r.stopCrossed && !r.stopAlerted).length,
    missedCriticalAlertRate: results.some((r) => r.stopCrossed) ? round2((results.filter((r) => r.stopCrossed && !r.stopAlerted).length / results.filter((r) => r.stopCrossed).length) * 100) : null,
    falsePositiveAlerts: sum(results.map((r) => r.falseStopAlerts)),
    avgLeadMinutes: (() => {
      const leads = results.map((r) => r.leadMinutes).filter((x): x is number => x !== null);
      return leads.length ? round2(sum(leads) / leads.length) : null;
    })(),
  };
}

export function summarizeBy(results: ReplayResult[], key: (r: ReplayResult) => string): Record<string, ReplaySummary> {
  const groups = new Map<string, ReplayResult[]>();
  for (const r of results) groups.set(key(r), [...(groups.get(key(r)) ?? []), r]);
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, rs]) => [k, summarize(rs)]));
}

export interface WalkForwardStep {
  testMonth: string;
  trainMonths: string[];
  /** The grid point with the best net over the training months - chosen without seeing the test month. */
  chosen: Partial<AlertPrefs>;
  trainNet: number;
  test: ReplaySummary;
}

/**
 * Walk-forward: for each month after the first `trainMonths`, pick the grid point that did best over the
 * previous `trainMonths` months, then report how it did on that (unseen) month. Only the test months count.
 */
export function walkForward(
  candidates: ReplayCandidate[],
  grid: Array<Partial<AlertPrefs>>,
  trainMonths: number,
  run: (candidates: ReplayCandidate[], prefs: Partial<AlertPrefs>) => ReplayResult[]
): WalkForwardStep[] {
  const months = [...new Set(candidates.map((c) => istMonth(c.enteredAt)))].sort();
  const steps: WalkForwardStep[] = [];
  for (let i = trainMonths; i < months.length; i++) {
    const train = months.slice(i - trainMonths, i);
    const trainSet = candidates.filter((c) => train.includes(istMonth(c.enteredAt)));
    const testSet = candidates.filter((c) => istMonth(c.enteredAt) === months[i]);
    let best: { prefs: Partial<AlertPrefs>; net: number } | null = null;
    for (const point of grid) {
      const net = run(trainSet, point).reduce((sum, r) => sum + r.netPnl, 0);
      if (!best || net > best.net) best = { prefs: point, net };
    }
    if (!best) continue;
    steps.push({ testMonth: months[i], trainMonths: train, chosen: best.prefs, trainNet: round2(best.net), test: summarize(run(testSet, best.prefs)) });
  }
  return steps;
}

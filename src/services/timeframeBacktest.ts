import type { TraderType } from "@prisma/client";
import { analyzeTimeframe, barCloseTime, decideTimeframes, fourHourBlockClose, type TfBar, type TimeframeAnalysis, type TimeframeDecision, type TimeframeRoles, type TradeDirection } from "./timeframeAnalysis.js";
import { DEFAULT_TIMEFRAME_PROFILES, intervalLabel, type Timeframe, type TimeframeProfile } from "./traderProfile.js";

/**
 * Walk-forward backtest of the multi-timeframe engine for one trader type on
 * one underlying, on one side: LONG takes the BUY verdict for a bullish setup,
 * SHORT the BUY verdict for a bearish one (the radar recommends both - a
 * long-only test of a falling market measures the market, not the engine).
 *
 * No look-ahead: at each decision time t (an entry-timeframe bar's close),
 * every timeframe is analysed from the candles that had CLOSED by t - the
 * same analyzeTimeframe/decideTimeframes the live radar uses. Orders fill at
 * the NEXT entry bar's open, with slippage, and every trade pays the
 * round-trip equity costs below.
 *
 * Compared on the same decision points:
 *  - MTF: the new engine (verdict BUY);
 *  - SIGNAL_ONLY: the entry trigger alone - the old single-timeframe signal,
 *    no higher-timeframe filter;
 *  - TREND_ONLY: a simple baseline - long while the primary trend is up;
 *  - buy-and-hold over the same window, for reference.
 *
 * The options engine itself can't be replayed here: historical option chains
 * aren't stored (backtest.service models premiums instead). This measures the
 * directional timing the profiles add, not option P&L.
 */

export interface CostModel {
  label: string;
  /** Brokerage, STT, exchange, SEBI, GST and stamp duty for one buy + one sell, % of notional. */
  roundTripPercent: number;
  /** Adverse fill per side, % of price. */
  slippagePercent: number;
}

/**
 * Discount-broker equity charges (NSE, 2026 rates): intraday - brokerage 0.03% capped at Rs 20/order, STT 0.025%
 * on the sell, exchange 0.00297%/side, SEBI 0.0001%/side, GST 18% on brokerage + exchange + SEBI, stamp 0.003%
 * on the buy; delivery - no brokerage, STT 0.1% each side, stamp 0.015% on the buy. Slippage 0.02%/side assumes a
 * liquid index / large cap.
 */
export const COST_MODELS = {
  intraday: { label: "Equity intraday", roundTripPercent: 0.106, slippagePercent: 0.02 },
  delivery: { label: "Equity delivery", roundTripPercent: 0.222, slippagePercent: 0.02 },
} as const satisfies Record<string, CostModel>;

/** Exits besides a verdict turning AVOID: the longest hold (trading sessions, or minutes for a scalper) and same-day flat for day traders. */
const HOLD_RULES: Record<TraderType, { maxSessions?: number; maxMinutes?: number; flatByClose?: boolean; costs: CostModel }> = {
  SCALPER: { maxMinutes: 30, flatByClose: true, costs: COST_MODELS.intraday },
  INTRADAY_TRADER: { flatByClose: true, costs: COST_MODELS.intraday },
  SHORT_TERM_INVESTOR: { maxSessions: 10, costs: COST_MODELS.delivery },
  OPTIONS_TRADER: { maxSessions: 10, costs: COST_MODELS.delivery },
  SWING_TRADER: { maxSessions: 15, costs: COST_MODELS.delivery },
  POSITIONAL_TRADER: { maxSessions: 40, costs: COST_MODELS.delivery },
  LONG_TERM_INVESTOR: { maxSessions: 120, costs: COST_MODELS.delivery },
  CONSERVATIVE_INVESTOR: { maxSessions: 120, costs: COST_MODELS.delivery },
};

export type Engine = "MTF" | "SIGNAL_ONLY" | "TREND_ONLY";
export type Side = "LONG" | "SHORT";

/**
 * Entry filters on top of the engine's BUY, fixed before any result was seen (so choosing between them on earlier
 * data and scoring the choice on later data is a fair test, not a search for whatever fit):
 *  - V0: the engine as it is;
 *  - V1: no entry on a WEAK primary trend;
 *  - V2: the confirmation timeframe must trend WITH the trade, not merely not against it;
 *  - V3: V1 and V2.
 */
export type EntryFilter = "V0" | "V1" | "V2" | "V3";
export const ENTRY_FILTERS: EntryFilter[] = ["V0", "V1", "V2", "V3"];
export function passesFilter(filter: EntryFilter, roles: TimeframeRoles, want: TradeDirection): boolean {
  const strongEnough = roles.primary.strength !== "WEAK";
  const confirmed = roles.confirmation.trend === want;
  return filter === "V0" ? true : filter === "V1" ? strongEnough : filter === "V2" ? confirmed : strongEnough && confirmed;
}

export interface BacktestTrade {
  engine: Engine;
  side: Side;
  entryAt: string;
  exitAt: string;
  entryPrice: number;
  exitPrice: number;
  grossPercent: number;
  netPercent: number;
  exitReason: string;
  /** MTF only: the decision's alignment score and the primary read when it entered. */
  score?: number;
  primaryStrength?: TimeframeAnalysis["strength"];
  primaryVolatility?: TimeframeAnalysis["volatility"];
}

export interface Metrics {
  trades: number;
  netExpectancyPercent: number | null;
  grossExpectancyPercent: number | null;
  winRatePercent: number | null;
  avgWinPercent: number | null;
  avgLossPercent: number | null;
  profitFactor: number | null;
  /** Peak-to-trough of the compounded trade-by-trade equity curve, %. */
  maxDrawdownPercent: number;
  maxConsecutiveLosses: number;
  /** Compounded net return of all trades in sequence, %. */
  totalNetPercent: number;
  tradesPer100Sessions: number | null;
}

/** One sample bar series per stored source interval ("4hour" is read from "1hour"). */
export type SourceSeries = Partial<Record<Timeframe, TfBar[]>>;

export interface BacktestOptions {
  traderType: TraderType;
  profile?: TimeframeProfile;
  /** Decision points before this are skipped (indicator warm-up stays). */
  from?: number;
  to?: number;
  /** Sequential out-of-sample folds for the walk-forward. */
  folds?: number;
  side?: Side;
  filter?: EntryFilter;
}

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
const source = (tf: Timeframe): Timeframe => (tf === "4hour" ? "1hour" : tf);
const istDate = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);

export function metricsOf(trades: BacktestTrade[], sessions: number): Metrics {
  const net = trades.map((t) => t.netPercent);
  const wins = net.filter((r) => r > 0);
  const losses = net.filter((r) => r <= 0);
  const mean = (list: number[]) => (list.length ? round(list.reduce((a, b) => a + b, 0) / list.length) : null);
  let equity = 1;
  let peak = 1;
  let maxDrawdown = 0;
  let streak = 0;
  let maxStreak = 0;
  for (const r of net) {
    equity *= 1 + r / 100;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
    streak = r <= 0 ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
  }
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);
  return {
    trades: trades.length,
    netExpectancyPercent: mean(net),
    grossExpectancyPercent: mean(trades.map((t) => t.grossPercent)),
    winRatePercent: trades.length ? round((wins.length / trades.length) * 100, 1) : null,
    avgWinPercent: mean(wins),
    avgLossPercent: mean(losses),
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
    maxDrawdownPercent: round(maxDrawdown * 100, 2),
    maxConsecutiveLosses: maxStreak,
    totalNetPercent: round((equity - 1) * 100, 2),
    tradesPer100Sessions: sessions > 0 ? round((trades.length / sessions) * 100, 1) : null,
  };
}

/** A decision point: everything the engines knew at t, read from closed candles only. */
export interface DecisionPoint {
  /** Entry-bar index in the entry series. */
  index: number;
  at: number;
  roles: TimeframeRoles;
}

/**
 * The analyses at every entry-bar close, each from the candles closed by then. `bars` per timeframe are cut with a
 * moving pointer on close time, so a bar still open at t - or any later bar - is never seen.
 */
export function decisionPoints(series: SourceSeries, profile: TimeframeProfile, from = -Infinity, to = Infinity): { points: DecisionPoint[]; entryBars: TfBar[] } {
  const entryBars = series[source(profile.entry)] ?? [];
  const entryIsFourHour = profile.entry === "4hour";
  // A 4h entry decides at each 4h block's close - the hourly bars that end one.
  const entryCloses = entryBars.map((bar) => barCloseTime(entryIsFourHour ? "1hour" : profile.entry, bar.timestamp.getTime()));
  const roles: Array<[keyof TimeframeRoles, Timeframe]> = [["primary", profile.primary], ["confirmation", profile.confirmation], ["entry", profile.entry]];
  const pointers = new Map<Timeframe, number>();
  const points: DecisionPoint[] = [];
  for (let i = 0; i < entryBars.length - 1; i++) {
    const at = entryCloses[i];
    if (entryIsFourHour && fourHourBlockClose(entryBars[i].timestamp.getTime()) !== at) continue;
    if (at < from || at > to) continue;
    const read: Partial<TimeframeRoles> = {};
    for (const [role, tf] of roles) {
      const bars = series[source(tf)] ?? [];
      let p = pointers.get(source(tf)) ?? 0;
      while (p < bars.length && barCloseTime(source(tf), bars[p].timestamp.getTime()) <= at) p++;
      pointers.set(source(tf), p);
      const window = bars.slice(Math.max(0, p - (tf === "4hour" ? 1800 : 450)), p);
      read[role] = analyzeTimeframe(tf, window, { now: at, signalStrategy: role === "entry" ? profile.entryStrategy : undefined });
    }
    points.push({ index: i, at, roles: read as TimeframeRoles });
  }
  return { points, entryBars };
}

interface Position {
  engine: Engine;
  entryIndex: number;
  entryAt: number;
  entryPrice: number;
  stop: number | null;
  score?: number;
  primary?: TimeframeAnalysis;
}

/**
 * Runs the three engines over precomputed decision points. Signals at a bar's close fill at the next entry bar's
 * open; exits: the engine's own exit (AVOID / signal SELL / trend not up), a close under the stop set at entry
 * (the primary support then), the profile's longest hold, and the session close for day traders.
 */
export function simulate(
  points: DecisionPoint[],
  entryBars: TfBar[],
  traderType: TraderType,
  profile: TimeframeProfile,
  options: { side?: Side; filter?: EntryFilter } = {}
): { trades: BacktestTrade[]; decisions: TimeframeDecision[] } {
  const rules = HOLD_RULES[traderType];
  const trades: BacktestTrade[] = [];
  const decisions: TimeframeDecision[] = [];
  const open = new Map<Engine, Position>();
  const slip = rules.costs.slippagePercent / 100;
  const side = options.side ?? "LONG";
  const filter = options.filter ?? "V0";
  const want: TradeDirection = side === "LONG" ? "UP" : "DOWN";
  // +1 long, -1 short: a short gains as the price falls, and every fill is adverse in its own direction.
  const dir = side === "LONG" ? 1 : -1;

  const close = (position: Position, exitIndex: number, reason: string, atClose = false) => {
    const bar = entryBars[exitIndex];
    const raw = atClose ? bar.close : bar.open;
    const exitPrice = raw * (1 - dir * slip);
    const gross = dir * (raw / (position.entryPrice / (1 + dir * slip)) - 1) * 100;
    const net = dir * (exitPrice / position.entryPrice - 1) * 100 - rules.costs.roundTripPercent;
    trades.push({
      engine: position.engine,
      side,
      entryAt: new Date(position.entryAt).toISOString(),
      exitAt: bar.timestamp.toISOString(),
      entryPrice: round(position.entryPrice, 2),
      exitPrice: round(exitPrice, 2),
      grossPercent: round(gross),
      netPercent: round(net),
      exitReason: reason,
      score: position.score,
      primaryStrength: position.primary?.strength,
      primaryVolatility: position.primary?.volatility,
    });
    open.delete(position.engine);
  };

  for (const point of points) {
    const decision = decideTimeframes(profile, point.roles, want);
    decisions.push(decision);
    const next = point.index + 1;
    const bar = entryBars[point.index];
    const [withSignal, againstSignal] = side === "LONG" ? (["BUY", "SELL"] as const) : (["SELL", "BUY"] as const);
    const wants: Record<Engine, { enter: boolean; exit: boolean; reason: string }> = {
      MTF: { enter: decision.verdict === "BUY" && passesFilter(filter, point.roles, want), exit: decision.verdict === "AVOID", reason: `verdict AVOID (${decision.gate})` },
      SIGNAL_ONLY: { enter: point.roles.entry.signal?.side === withSignal, exit: point.roles.entry.signal?.side === againstSignal, reason: `entry signal ${againstSignal}` },
      TREND_ONLY: { enter: point.roles.primary.trend === want, exit: point.roles.primary.trend !== want, reason: `primary trend not ${want.toLowerCase()}` },
    };
    for (const engine of Object.keys(wants) as Engine[]) {
      const position = open.get(engine);
      const want = wants[engine];
      if (position) {
        const sessionsHeld = new Set(entryBars.slice(position.entryIndex, point.index + 1).map((b) => istDate(b.timestamp.getTime()))).size;
        const minutesHeld = (point.at - position.entryAt) / 60_000;
        const sameDayEnd = rules.flatByClose && (next >= entryBars.length || istDate(entryBars[next].timestamp.getTime()) !== istDate(bar.timestamp.getTime()));
        // Exits decided at this close fill at the next bar's open - at this close when there is no next bar.
        const exit = (reason: string) => (next < entryBars.length ? close(position, next, reason) : close(position, point.index, reason, true));
        if (sameDayEnd) close(position, point.index, "session close", true);
        else if (want.exit) exit(want.reason);
        else if (position.stop !== null && dir * (bar.close - position.stop) < 0) exit(side === "LONG" ? "closed below the stop" : "closed above the stop");
        else if (rules.maxMinutes !== undefined && minutesHeld >= rules.maxMinutes) exit("max hold");
        else if (rules.maxSessions !== undefined && sessionsHeld > rules.maxSessions) exit("max hold");
        continue;
      }
      const lastOfDay = rules.flatByClose && (next >= entryBars.length || istDate(entryBars[next].timestamp.getTime()) !== istDate(bar.timestamp.getTime()));
      if (want.enter && next < entryBars.length && !lastOfDay) {
        open.set(engine, {
          engine,
          entryIndex: next,
          entryAt: entryBars[next].timestamp.getTime(),
          entryPrice: entryBars[next].open * (1 + dir * slip),
          stop: side === "LONG" ? point.roles.primary.support : point.roles.primary.resistance,
          score: engine === "MTF" ? decision.score : undefined,
          primary: engine === "MTF" ? point.roles.primary : undefined,
        });
      }
    }
  }
  const last = entryBars.length - 1;
  for (const position of [...open.values()]) close(position, last, "end of data", true);
  return { trades, decisions };
}

export interface ProfileBacktest {
  traderType: TraderType;
  profile: { primary: string; confirmation: string; entry: string; entryStrategy: string };
  costs: CostModel;
  window: { from: string | null; to: string | null; decisionPoints: number; sessions: number };
  engines: Record<Engine, Metrics>;
  buyAndHoldNetPercent: number | null;
  /** MTF trades by the alignment score they entered with - does a higher score go with better results? */
  byScore: Array<{ bucket: string; metrics: Metrics }>;
  byRegime: Array<{ regime: string; metrics: Metrics }>;
  transitions: { buyToWatch: number; buyToAvoid: number; watchEpisodes: number; watchToBuy: number; watchToBuyPercent: number | null };
  /** Expanding-window walk-forward: params picked on earlier folds, scored on the next one only. */
  walkForward: { folds: Array<{ fold: number; from: string; to: string; chosen: string; oos: Metrics; defaultParams: Metrics }>; outOfSample: Metrics; defaultOutOfSample: Metrics } | null;
  limitations: string[];
}

const PARAM_GRID: Array<Pick<TimeframeProfile, "entryConfirmBars" | "confirmationConflict">> = [1, 2, 3].flatMap((entryConfirmBars) =>
  (["BLOCK", "REDUCE"] as const).map((confirmationConflict) => ({ entryConfirmBars, confirmationConflict }))
);
const paramLabel = (p: Pick<TimeframeProfile, "entryConfirmBars" | "confirmationConflict">) => `confirm ${p.entryConfirmBars} bar${p.entryConfirmBars === 1 ? "" : "s"}, ${p.confirmationConflict}`;
/** Folds with fewer trades than this keep the default params - too little evidence to choose. */
const MIN_TRAIN_TRADES = 5;

export function backtestProfile(series: SourceSeries, options: BacktestOptions): ProfileBacktest {
  const profile = options.profile ?? DEFAULT_TIMEFRAME_PROFILES[options.traderType];
  const rules = HOLD_RULES[options.traderType];
  const all = decisionPoints(series, profile, options.from, options.to);
  // Start once every timeframe has enough closed history to read - earlier points are indicator warm-up, not decisions.
  const warm = all.points.findIndex((p) => p.roles.primary.quality.usable && p.roles.confirmation.quality.usable && p.roles.entry.quality.usable);
  const points = warm < 0 ? [] : all.points.slice(warm);
  const entryBars = all.entryBars;
  const sessions = new Set(points.map((p) => istDate(p.at))).size;
  const sim = { side: options.side, filter: options.filter };
  const { trades, decisions } = simulate(points, entryBars, options.traderType, profile, sim);
  const byEngine = (engine: Engine) => trades.filter((t) => t.engine === engine);
  const mtf = byEngine("MTF");

  const first = points[0];
  const lastPoint = points.at(-1);
  const buyAndHoldNetPercent =
    first && lastPoint && entryBars[first.index + 1] ? round((entryBars[lastPoint.index].close / entryBars[first.index + 1].open - 1) * 100 - rules.costs.roundTripPercent, 2) : null;

  const buckets: Array<[string, (s: number) => boolean]> = [["score < 60", (s) => s < 60], ["score 60-79", (s) => s >= 60 && s < 80], ["score 80+", (s) => s >= 80]];
  const regimes = [
    ...(["STRONG", "MODERATE", "WEAK"] as const).map((s) => [`primary trend ${s.toLowerCase()}`, (t: BacktestTrade) => t.primaryStrength === s] as const),
    ...(["LOW", "NORMAL", "HIGH"] as const).map((v) => [`primary volatility ${v.toLowerCase()}`, (t: BacktestTrade) => t.primaryVolatility === v] as const),
  ];

  let buyToWatch = 0;
  let buyToAvoid = 0;
  let watchEpisodes = 0;
  let watchToBuy = 0;
  let inWatch = false;
  for (let i = 0; i < decisions.length; i++) {
    const [prev, cur] = [decisions[i - 1]?.verdict, decisions[i].verdict];
    if (prev === "BUY" && cur === "WATCH") buyToWatch++;
    if (prev === "BUY" && cur === "AVOID") buyToAvoid++;
    // A WATCH episode with the trend view intact (timing / confirmation pending) - does it become an entry?
    const pending = cur === "WATCH" && (decisions[i].gate === "ENTRY" || decisions[i].gate === "CONFIRMATION");
    if (pending && !inWatch) watchEpisodes++;
    if (inWatch && cur === "BUY") watchToBuy++;
    inWatch = pending || (inWatch && cur === "WATCH");
  }

  let walkForward: ProfileBacktest["walkForward"] = null;
  const foldCount = options.folds ?? 4;
  if (points.length >= foldCount * 20) {
    const size = Math.ceil(points.length / foldCount);
    const slices = Array.from({ length: foldCount }, (_, k) => points.slice(k * size, (k + 1) * size)).filter((s) => s.length);
    const runMtf = (pts: DecisionPoint[], params: (typeof PARAM_GRID)[number]) => simulate(pts, entryBars, options.traderType, { ...profile, ...params }, sim).trades.filter((t) => t.engine === "MTF");
    const folds: NonNullable<ProfileBacktest["walkForward"]>["folds"] = [];
    const oosTrades: BacktestTrade[] = [];
    const defaultOosTrades: BacktestTrade[] = [];
    const defaults = { entryConfirmBars: profile.entryConfirmBars, confirmationConflict: profile.confirmationConflict };
    for (let k = 1; k < slices.length; k++) {
      const train = slices.slice(0, k).flat();
      const scored = PARAM_GRID.map((params) => ({ params, metrics: metricsOf(runMtf(train, params), 0) }));
      const eligible = scored.filter((s) => s.metrics.trades >= MIN_TRAIN_TRADES && s.metrics.netExpectancyPercent !== null);
      const chosen = eligible.length ? eligible.sort((a, b) => (b.metrics.netExpectancyPercent as number) - (a.metrics.netExpectancyPercent as number))[0].params : defaults;
      const test = slices[k];
      const oos = runMtf(test, chosen);
      const base = runMtf(test, defaults);
      const testSessions = new Set(test.map((p) => istDate(p.at))).size;
      oosTrades.push(...oos);
      defaultOosTrades.push(...base);
      folds.push({ fold: k, from: new Date(test[0].at).toISOString(), to: new Date(test[test.length - 1].at).toISOString(), chosen: eligible.length ? paramLabel(chosen) : `${paramLabel(chosen)} (default - too few training trades)`, oos: metricsOf(oos, testSessions), defaultParams: metricsOf(base, testSessions) });
    }
    const oosSessions = new Set(slices.slice(1).flat().map((p) => istDate(p.at))).size;
    walkForward = { folds, outOfSample: metricsOf(oosTrades, oosSessions), defaultOutOfSample: metricsOf(defaultOosTrades, oosSessions) };
  }

  const limitations: string[] = [];
  const insufficient = new Set(points.flatMap((p) => Object.values(p.roles).filter((a: TimeframeAnalysis) => !a.quality.usable).map((a: TimeframeAnalysis) => `${a.label} ${a.quality.status.toLowerCase()}`)));
  if (insufficient.size) limitations.push(`Some decision points had unusable data (${[...insufficient].join(", ")}) - those decide AVOID, never a guessed BUY`);
  if (mtf.length < 30) limitations.push(`Only ${mtf.length} MTF trades - too few to separate skill from noise`);
  if (!points.length) limitations.push("No decision points - not enough history for this profile's timeframes");

  return {
    traderType: options.traderType,
    profile: { primary: intervalLabel(profile.primary), confirmation: intervalLabel(profile.confirmation), entry: intervalLabel(profile.entry), entryStrategy: profile.entryStrategy },
    costs: rules.costs,
    window: { from: first ? new Date(first.at).toISOString() : null, to: lastPoint ? new Date(lastPoint.at).toISOString() : null, decisionPoints: points.length, sessions },
    engines: { MTF: metricsOf(mtf, sessions), SIGNAL_ONLY: metricsOf(byEngine("SIGNAL_ONLY"), sessions), TREND_ONLY: metricsOf(byEngine("TREND_ONLY"), sessions) },
    buyAndHoldNetPercent,
    byScore: buckets.map(([bucket, test]) => ({ bucket, metrics: metricsOf(mtf.filter((t) => t.score !== undefined && test(t.score)), sessions) })),
    byRegime: regimes.map(([regime, test]) => ({ regime, metrics: metricsOf(mtf.filter(test), sessions) })),
    transitions: { buyToWatch, buyToAvoid, watchEpisodes, watchToBuy, watchToBuyPercent: watchEpisodes ? round((watchToBuy / watchEpisodes) * 100, 1) : null },
    walkForward,
    limitations,
  };
}

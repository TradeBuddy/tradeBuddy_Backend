import { barCloseTime, type Timeframe } from "../calculations/candles.js";
import type { RadarConfig } from "../configurations/radar.config.js";
import { evaluateFutures, MODEL_VERSION } from "../strategies/engine.js";
import { closedCount, spotFeaturesAt, type HistoricalFuturesContext } from "../strategies/backtest.js";
import { PROFILE_TIMEFRAMES, type Features, type Profile } from "../strategies/types.js";
import type { FuturesPrediction } from "../types/radar.types.js";
import type { Bar } from "../types/futures.types.js";
import { marketTrendSeries } from "../calculations/regime.js";
import { vixChange5d } from "../calculations/contextFilters.js";

/**
 * Historical signal replay: every closed entry-timeframe bar of the past is fed through the PRODUCTION Futures engine
 * (`evaluateFutures` - the same strategies, §17 scoring, §18 direction selection and mandatory checks the live radar
 * runs), using only bars that had closed by that moment. Each scan's output is captured as-is - BUY / SELL / WATCH /
 * NO TRADE with its levels, indicators, the checks that passed or failed and the reasons. Nothing is re-scored later.
 *
 * What the past can't supply is left out rather than invented: no OI history (OI factors score as missing), no
 * historical futures book (spot price stands in, basis 0, an assumed spread), no historical sector reads, and no
 * historical expiry calendar (the expiry check is reported as "unknown", which the engine treats as not failed).
 *
 * Scores follow the radar's versioned scoring policy (default RENORMALIZE: awarded / measurable points), so the replay
 * judges setups exactly as the live radar does. Strategy sets let one pass evaluate the production set together AND
 * every strategy on its own (features are built once per bar and shared).
 */

export type ReplayMode = "PRODUCTION";

export interface ReplayScan {
  /** Scan time = the entry bar's close (epoch ms). */
  t: number;
  barIndex: number;
  symbol: string;
  segment: "INDEX" | "STOCK";
  profile: Profile;
  signal: "BUY" | "SELL" | "NO_TRADE";
  status: "READY" | "WATCH" | "EMERGING" | "REJECTED";
  strategyId: string | null;
  strategyName: string | null;
  buyScore: number;
  sellScore: number;
  /** Raw score points measurable with the data available at this scan (missing factors can't score). */
  scoreMax: number;
  /** The ready score this scan was judged against (production 75, or scaled in DATA_ADJUSTED mode). */
  readyThreshold: number;
  mode: ReplayMode;
  /** Spec §9 classification. */
  direction: "BUY" | "SELL" | "NEUTRAL";
  classStatus: "READY" | "WATCH" | "EMERGING" | "AVOID" | "NO_TRADE" | "DATA_UNAVAILABLE";
  reasonCodes: string[];
  candidateStrategyId: string | null;
  /** Which strategy set produced this scan ("COMBINED" or a strategy id). */
  set: string;
  /** The engine's score for the side it chose (or the stronger side for NO TRADE), as a % of the best possible score
   *  with the data available - a ranking, not a probability. */
  confidence: number;
  /** The raw score behind `confidence`. */
  confidenceRaw: number;
  price: number;
  entryMin: number | null;
  entryMax: number | null;
  stop: number | null;
  targets: number[];
  netRewardRisk: number | null;
  plannedRiskPerLot: number | null;
  regime: string;
  volatilityRegime: string;
  indicators: { rsi: number | null; adx: number | null; atr: number | null; ema21: number | null; ema50: number | null; macdHistogram: number | null; vwap: number | null; rvol: number | null; volume: number | null; oi: null };
  higherTimeframe: { confirmation: number; primary: number };
  checksPassed: string[];
  checksFailed: string[];
  checksUnknown: string[];
  eligibleStrategies: string[];
  rejectionReasons: string[];
  supporting: string[];
  validUntil: number;
  modelVersion: string;
  configVersion: number | null;
}

export interface ScanInput {
  underlying: string;
  segment: "INDEX" | "STOCK";
  profile: Profile;
  bars: { entry: Bar[]; confirmation: Bar[]; primary: Bar[]; daily: Bar[] };
  lotSize: number;
  tickSize: number;
  radar: RadarConfig;
  configVersion: number | null;
  assumedSpreadPercent: number;
  /** High-impact events known at time t (from the stored event calendar). */
  eventAt: (t: number, underlying: string) => { available: boolean; blockingEvent: string | null };
  window?: { from: number; to: number };
  /** Strategy sets to evaluate on every bar; default = the radar's enabled strategies as one set. */
  sets?: Array<{ key: string; enabled: string[]; keep?: (s: ReplayScan) => boolean; /** Research only: radar settings this set changes (e.g. a filter switched off for a comparison study). */ override?: Partial<RadarConfig> }>;
  /** The market-trend benchmark's daily bars (radar `marketTrendFilter`); absent = the check is skipped, as before. */
  marketDaily?: Bar[];
  /** Context filters: high / medium-impact events (sorted) and India VIX daily bars; absent = checks skipped. */
  calendar?: import("../calculations/contextFilters.js").CalendarEvent[];
  vixDaily?: Bar[];
  /** Research only: point-in-time futures context at scan time t (historical OI, futures change, fair value, sector). Absent = spot-only as before. */
  contextAt?: (t: number) => HistoricalFuturesContext | null;
  /** Research only: sees every evaluated scan (features + the engine's full prediction) - e.g. for rejection analysis. */
  onScan?: (x: { t: number; set: string; features: Features; prediction: FuturesPrediction }) => void;
}

const round = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

export function scanSymbol(input: ScanInput): ReplayScan[] {
  return scanSymbolSets({ ...input, sets: [{ key: "COMBINED", enabled: input.radar.enabledStrategies }] }).COMBINED;
}

export function scanSymbolSets(input: ScanInput): Record<string, ReplayScan[]> {
  const { bars, profile, radar } = input;
  const mode: ReplayMode = "PRODUCTION";
  const sets = input.sets ?? [{ key: "COMBINED", enabled: radar.enabledStrategies }];
  const out: Record<string, ReplayScan[]> = Object.fromEntries(sets.map((x) => [x.key, []]));
  const cfgs = sets.map((x) => ({ ...x, cfg: { ...radar, ...(x.override ?? {}), enabledStrategies: x.enabled as RadarConfig["enabledStrategies"] } }));
  const tf = PROFILE_TIMEFRAMES[profile];
  const closes = (arr: Bar[], frame: Timeframe) => arr.map((b) => barCloseTime(b.time, frame));
  const entryClose = closes(bars.entry, tf.entry);
  const confClose = closes(bars.confirmation, tf.confirmation);
  const primClose = closes(bars.primary, tf.primary);
  const dailyClose = closes(bars.daily, "day");
  let c = 0;
  let p = 0;
  let d = 0;
  // Market trend known at t = the trend after the benchmark's last CLOSED daily bar (precomputed, no look-ahead).
  const market = input.marketDaily ? marketTrendSeries(input.marketDaily, radar.marketTrendFilter.benchmark) : null;
  const marketClose = input.marketDaily ? closes(input.marketDaily, "day") : [];
  let m = 0;
  const vixClose = input.vixDaily ? closes(input.vixDaily, "day") : [];
  let v = 0;
  for (let i = 0; i < bars.entry.length; i++) {
    const t = entryClose[i];
    c = closedCount(bars.confirmation, confClose, t, c);
    p = closedCount(bars.primary, primClose, t, p);
    d = closedCount(bars.daily, dailyClose, t, d);
    if (market) m = closedCount(input.marketDaily!, marketClose, t, m);
    if (input.vixDaily) v = closedCount(input.vixDaily, vixClose, t, v);
    // Same warm-up as the engine's "enough closed-bar history" check: 60 closed bars on every timeframe.
    if (i + 1 < 60 || c < 60 || p < 60) continue;
    if (input.window && (t < input.window.from || t > input.window.to)) continue;
    const features = spotFeaturesAt({
      underlying: input.underlying, segment: input.segment, profile, bars, i, c, p, d, lotSize: input.lotSize, tickSize: input.tickSize,
      assumedSpreadPercent: input.assumedSpreadPercent, event: input.eventAt(t, input.underlying),
      context: input.contextAt ? input.contextAt(t) : null,
    });
    if (!features) continue;
    for (const set of cfgs) {
    const pr = evaluateFutures(features, set.cfg, { now: t, tradingDaysToExpiry: null, researchReplay: true, ...(market ? { marketTrend: m > 0 ? market[m - 1] : null } : {}), ...(input.calendar ? { calendar: input.calendar } : {}), ...(input.vixDaily ? { vixChange5d: vixChange5d(input.vixDaily.slice(Math.max(0, v - 6), v)) } : {}) });
    if (input.onScan) input.onScan({ t, set: set.key, features, prediction: pr });
    const scoreMax = pr.technicalScore.coverage ?? Math.max(pr.technicalScore.buyMax, pr.technicalScore.sellMax);
    const readyThreshold = radar.readyScore;
    const chosen = pr.classification.setupScore;
    const scan: ReplayScan = {
      t, barIndex: i, symbol: input.underlying, segment: input.segment, profile,
      signal: pr.signal as ReplayScan["signal"], status: pr.status as ReplayScan["status"],
      strategyId: pr.strategyId, strategyName: pr.strategyName,
      buyScore: pr.technicalScore.buy, sellScore: pr.technicalScore.sell, scoreMax, readyThreshold, mode,
      confidence: chosen, confidenceRaw: chosen,
      direction: pr.classification.direction, classStatus: pr.classification.status, reasonCodes: pr.classification.reasonCodes,
      candidateStrategyId: pr.classification.candidateStrategyId, set: set.key,
      price: bars.entry[i].close,
      entryMin: pr.entryRange.minimum, entryMax: pr.entryRange.maximum, stop: pr.stopLoss, targets: pr.targets.map((x) => x.level),
      netRewardRisk: pr.netRewardRisk, plannedRiskPerLot: pr.plannedRisk,
      regime: pr.marketRegime.directional, volatilityRegime: pr.marketRegime.volatility,
      indicators: {
        rsi: round(features.entry.rsi), adx: round(features.trend.entry.adx), atr: round(features.entry.atr), ema21: round(features.entry.ema21), ema50: round(features.entry.ema50),
        macdHistogram: round(features.entry.macdHistogram, 4), vwap: round(features.entry.vwap), rvol: round(features.entry.rvol), volume: bars.entry[i].volume ?? null, oi: null,
      },
      higherTimeframe: { confirmation: features.trend.confirmation.direction, primary: features.trend.primary.direction },
      checksPassed: pr.riskChecks.filter((x) => x.passed === true).map((x) => x.check),
      checksFailed: pr.riskChecks.filter((x) => x.passed === false).map((x) => `${x.check}: ${x.detail}`),
      checksUnknown: pr.riskChecks.filter((x) => x.passed === null).map((x) => x.check),
      eligibleStrategies: pr.strategies.filter((x) => x.eligible).map((x) => `${x.id}:${x.side}`),
      rejectionReasons: pr.rejectionReasons,
      supporting: pr.supportingFactors.slice(0, 6),
      validUntil: Date.parse(pr.validUntil),
      modelVersion: MODEL_VERSION,
      configVersion: input.configVersion,
    };
    if (!set.keep || set.keep(scan)) out[set.key].push(scan);
    }
  }
  return out;
}

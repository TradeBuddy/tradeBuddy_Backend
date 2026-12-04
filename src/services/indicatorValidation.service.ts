import { logger } from "../utils/logger.js";
import * as candleRepository from "../repositories/candle.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import { DEFAULT_PREDICTION_PARAMS, predict } from "./predictionEngine.service.js";
import { featuresAt, loadCompletedDailyBars, type DailyBar } from "./backtest.service.js";
import { indicatorRead, MIN_INDICATOR_BARS } from "./indicatorRead.js";
import { recordValidation } from "./featureWeights.service.js";

/**
 * Out-of-sample validation of the TradingView indicator read (TA_INDICATORS) - the gate between "shown in the
 * prediction's evidence" and "moves the prediction".
 *
 * Question answered: does adding the indicator read to the engine's OWN prediction call next-days direction better,
 * on data it was not tuned on - not merely "do indicators correlate with price" (they overlap the engine's trend and
 * momentum evidence, so only the increment counts).
 *
 * Method (mirrors oiValidation.service.ts):
 * - For every symbol and completed day t: baseline = the live engine's prediction from bars <= t only
 *   (probabilityUp mapped to -1..1); feature = indicatorRead(bars <= t); label = close[t+h] / close[t] - 1.
 * - Model: baseline + w x feature. w (sign and size) is chosen on TRAIN dates, reset to 0 unless it also helps on
 *   VALIDATION dates, and measured only on the following TEST dates. Folds walk forward by date, pooled across
 *   symbols. Train / validation windows stop `horizon` days before the next window so no label overlaps it.
 * - Verdict: KEEP only with >= 200 test calls, lift >= 2 pts, z >= 2, positive lift in >= 60% of folds and the
 *   learned weight positive (the trend-following reading the live engine uses). KEEP still has to be applied by an
 *   admin before it carries weight.
 */

export interface IndicatorObservation {
  symbol: string;
  date: string;
  /** The engine's own call, -1..1 (probabilityUp x 2 - 1). */
  base: number;
  /** indicatorRead score, -1..1; null without enough history. */
  indicator: number | null;
  /** % return over the horizon; null when the horizon runs past the data. */
  forward: number | null;
}

export interface FoldSplit {
  train: number;
  validation: number;
  test: number;
}

export const DEFAULT_SPLIT: FoldSplit = { train: 120, validation: 40, test: 20 };
export const DEFAULT_HORIZON_DAYS = 5;
const WEIGHT_GRID = [-1, -0.5, -0.25, 0, 0.25, 0.5, 1];
/** |combined signal| below this is no call. */
const CALL_BAND = 0.05;
/** Bars handed to the engine and the indicators per decision - plenty for EMA 50 / ADX warm-up, keeps the replay linear. */
const WINDOW_BARS = 260;
const MIN_TEST_CALLS = 200;

const round = (value: number, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Pure replay of one symbol: point-in-time baseline + indicator read with forward labels. */
export function buildIndicatorObservations(symbol: string, bars: DailyBar[], horizonDays: number): IndicatorObservation[] {
  const out: IndicatorObservation[] = [];
  for (let t = MIN_INDICATOR_BARS - 1; t < bars.length; t++) {
    const window = bars.slice(Math.max(0, t + 1 - WINDOW_BARS), t + 1);
    const prediction = predict(featuresAt(window, horizonDays), DEFAULT_PREDICTION_PARAMS);
    const read = indicatorRead(window.map((bar) => ({ high: bar.high, low: bar.low, close: bar.close })));
    const later = bars[t + horizonDays];
    out.push({
      symbol,
      date: bars[t].date,
      base: prediction.probabilityUp * 2 - 1,
      indicator: read?.score ?? null,
      forward: later ? ((later.close - bars[t].close) / bars[t].close) * 100 : null,
    });
  }
  return out;
}

/** -1 / 0 / 1: the model's call for one observation. */
export function callOf(observation: IndicatorObservation, weight: number): number {
  const combined = observation.base + weight * (observation.indicator ?? 0);
  return Math.abs(combined) < CALL_BAND ? 0 : Math.sign(combined);
}

function hits(observations: IndicatorObservation[], weight: number) {
  let calls = 0;
  let correct = 0;
  for (const o of observations) {
    if (o.forward === null || o.forward === 0) continue;
    const call = callOf(o, weight);
    if (call === 0) continue;
    calls++;
    if (call === Math.sign(o.forward)) correct++;
  }
  return { calls, hits: correct, hitRate: calls ? correct / calls : null };
}

export interface IndicatorFold {
  trainFrom: string;
  testFrom: string;
  testTo: string;
  weight: number;
  baseHitRate: number | null;
  withIndicatorHitRate: number | null;
  testCalls: number;
}

export interface IndicatorVerdict {
  verdict: "KEEP" | "DROP" | "INSUFFICIENT";
  recommendedWeight: number;
  learnedWeight: number;
  baselineTestHitRate: number | null;
  withFeatureTestHitRate: number | null;
  /** Indicators on their own (no engine), for context - not what the verdict is on. */
  indicatorOnlyTestHitRate: number | null;
  lift: number | null;
  zScore: number | null;
  testCalls: number;
  positiveFoldShare: number | null;
  reason: string;
}

/** Pure: walk-forward folds over the pooled observations and the verdict. */
export function evaluateIndicatorObservations(observations: IndicatorObservation[], horizonDays: number, split: FoldSplit = DEFAULT_SPLIT): { folds: IndicatorFold[]; verdict: IndicatorVerdict } {
  const labelled = observations.filter((o) => o.forward !== null);
  const dates = [...new Set(labelled.map((o) => o.date))].sort();
  const byDate = new Map<string, IndicatorObservation[]>();
  for (const o of labelled) byDate.set(o.date, [...(byDate.get(o.date) ?? []), o]);
  const on = (from: number, to: number) => dates.slice(Math.max(0, from), Math.max(0, to)).flatMap((date) => byDate.get(date) ?? []);

  const folds: IndicatorFold[] = [];
  const pooled = { base: { calls: 0, hits: 0 }, feat: { calls: 0, hits: 0 }, alone: { calls: 0, hits: 0 } };
  const weights: number[] = [];
  let positive = 0;
  for (let start = 0; start + split.train + split.validation + split.test <= dates.length; start += split.test) {
    const valStart = start + split.train;
    const testStart = valStart + split.validation;
    // Embargo: a label h days ahead must not reach into the next window.
    const train = on(start, valStart - horizonDays);
    const validation = on(valStart, testStart - horizonDays);
    const test = on(testStart, testStart + split.test);

    let weight = 0;
    let best = hits(train, 0).hitRate ?? 0;
    for (const w of WEIGHT_GRID) {
      const rate = hits(train, w).hitRate ?? 0;
      if (rate > best + 1e-9 || (Math.abs(rate - best) <= 1e-9 && Math.abs(w) < Math.abs(weight))) {
        best = rate;
        weight = w;
      }
    }
    if (weight !== 0 && (hits(validation, weight).hitRate ?? 0) <= (hits(validation, 0).hitRate ?? 0)) weight = 0;

    const base = hits(test, 0);
    const feat = hits(test, weight);
    const alone = hits(test.map((o) => ({ ...o, base: 0 })), 1);
    pooled.base.calls += base.calls;
    pooled.base.hits += base.hits;
    pooled.feat.calls += feat.calls;
    pooled.feat.hits += feat.hits;
    pooled.alone.calls += alone.calls;
    pooled.alone.hits += alone.hits;
    weights.push(weight);
    if (feat.hitRate !== null && base.hitRate !== null && feat.hitRate > base.hitRate) positive++;
    folds.push({
      trainFrom: dates[start],
      testFrom: dates[testStart],
      testTo: dates[Math.min(dates.length - 1, testStart + split.test - 1)],
      weight,
      baseHitRate: base.hitRate === null ? null : round(base.hitRate),
      withIndicatorHitRate: feat.hitRate === null ? null : round(feat.hitRate),
      testCalls: feat.calls,
    });
  }

  const p1 = pooled.base.calls ? pooled.base.hits / pooled.base.calls : null;
  const p2 = pooled.feat.calls ? pooled.feat.hits / pooled.feat.calls : null;
  const alone = pooled.alone.calls ? round(pooled.alone.hits / pooled.alone.calls) : null;
  const learned = median(weights) ?? 0;
  const positiveShare = folds.length ? positive / folds.length : null;
  if (p1 === null || p2 === null) {
    return {
      folds,
      verdict: { verdict: "INSUFFICIENT", recommendedWeight: 0, learnedWeight: learned, baselineTestHitRate: p1, withFeatureTestHitRate: p2, indicatorOnlyTestHitRate: alone, lift: null, zScore: null, testCalls: pooled.feat.calls, positiveFoldShare: positiveShare, reason: folds.length ? "No out-of-sample calls" : `Need at least ${split.train + split.validation + split.test} trading days of history for one fold; have ${dates.length}` },
    };
  }
  const pooledP = (pooled.base.hits + pooled.feat.hits) / (pooled.base.calls + pooled.feat.calls);
  const se = Math.sqrt(pooledP * (1 - pooledP) * (1 / pooled.base.calls + 1 / pooled.feat.calls));
  const z = se > 0 ? (p2 - p1) / se : null;
  const lift = p2 - p1;
  const share = positiveShare ?? 0;

  let verdict: IndicatorVerdict["verdict"];
  let reason: string;
  if (pooled.feat.calls < MIN_TEST_CALLS) {
    verdict = "INSUFFICIENT";
    reason = `Only ${pooled.feat.calls} out-of-sample calls (need ${MIN_TEST_CALLS})`;
  } else if (learned < 0) {
    verdict = "DROP";
    reason = "The indicators worked OPPOSITE to the trend-following reading the live engine uses";
  } else if (lift >= 0.02 && z !== null && z >= 2 && share >= 0.6) {
    verdict = "KEEP";
    reason = `+${round(lift * 100, 2)} pts out-of-sample hit rate over the engine alone (z=${round(z, 2)}, ${Math.round(share * 100)}% of folds)`;
  } else if (lift <= 0) {
    verdict = "DROP";
    reason = "No out-of-sample improvement over the engine's own prediction";
  } else {
    verdict = "INSUFFICIENT";
    reason = `Lift ${round(lift * 100, 2)} pts not significant or not consistent across folds (z=${round(z ?? 0, 2)}, ${Math.round(share * 100)}% of folds)`;
  }
  return {
    folds,
    verdict: {
      verdict,
      recommendedWeight: verdict === "KEEP" ? Math.min(1, Math.abs(learned)) : 0,
      learnedWeight: learned,
      baselineTestHitRate: round(p1),
      withFeatureTestHitRate: round(p2),
      indicatorOnlyTestHitRate: alone,
      lift: round(lift),
      zScore: z === null ? null : round(z, 2),
      testCalls: pooled.feat.calls,
      positiveFoldShare: positiveShare === null ? null : round(positiveShare, 2),
      reason,
    },
  };
}

export interface IndicatorValidationReport {
  symbols: string[];
  periodFrom: string | null;
  periodTo: string | null;
  observations: number;
  horizonDays: number;
  folds: IndicatorFold[];
  verdict: IndicatorVerdict;
  persisted: boolean;
  methodology: string[];
}

/**
 * Loads stored daily candles for every tradable symbol (or the given ones), replays them and evaluates. With
 * `persist`, the verdict is stored as the latest TA_INDICATORS validation - it still has to be applied by an admin
 * (POST /admin/feature-weights) before the INDICATORS group carries weight.
 */
export async function runIndicatorValidation(input: { symbols?: string[]; from?: Date; to?: Date; horizonDays?: number; persist?: boolean } = {}): Promise<IndicatorValidationReport> {
  const horizonDays = input.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const to = input.to ?? new Date();
  const from = input.from ?? new Date(to.getTime() - 2 * 365 * 86_400_000);
  let symbols = input.symbols?.length ? input.symbols : [];
  if (!symbols.length) {
    const withHistory = await candleRepository.findSymbolsWithDailyCandles().catch(() => []);
    const tracked = (await instrumentRepository.findTrackedUnderlyings()).map((instrument) => instrument.underlyingSymbol ?? instrument.symbol);
    const all = [...new Set([...tracked, ...withHistory.map((row) => row.symbol)])];
    symbols = [];
    for (const symbol of all) if (await instrumentRepository.hasDerivatives(symbol).catch(() => true)) symbols.push(symbol);
  }

  const observations: IndicatorObservation[] = [];
  const used: string[] = [];
  for (const symbol of symbols) {
    try {
      const { bars } = await loadCompletedDailyBars(symbol, from, to);
      const rows = buildIndicatorObservations(symbol, bars, horizonDays);
      if (rows.length) {
        observations.push(...rows);
        used.push(symbol);
      }
    } catch {
      // A symbol without an instrument/candles is simply not part of the sample.
    }
  }

  const { folds, verdict } = evaluateIndicatorObservations(observations, horizonDays);
  const dates = observations.map((o) => o.date).sort();
  const report: IndicatorValidationReport = {
    symbols: used,
    periodFrom: dates[0] ?? null,
    periodTo: dates.at(-1) ?? null,
    observations: observations.length,
    horizonDays,
    folds,
    verdict,
    persisted: false,
    methodology: [
      `Walk-forward by date, pooled across ${used.length} symbols: ${DEFAULT_SPLIT.train} train / ${DEFAULT_SPLIT.validation} validation / ${DEFAULT_SPLIT.test} test trading days per fold, ${horizonDays}-day embargo before each next window.`,
      "Baseline = the live prediction engine fed only bars up to the decision close; 'lift' is the out-of-sample hit-rate gain from adding the indicator read to it.",
      "Indicators: EMA 20/50, RSI 14, MACD 12/26/9, ADX/DMI 14, Supertrend 10/3, Bollinger 20/2 on daily bars (TradingView defaults).",
      "Direction accuracy only - option P&L after costs is evaluated by the strategy backtest.",
    ],
  };
  if (input.persist && dates.length) {
    try {
      await recordValidation({
        feature: "TA_INDICATORS",
        verdict: verdict.verdict,
        recommendedWeight: verdict.recommendedWeight,
        metrics: { ...verdict, horizonDays, symbols: used.length, observations: observations.length, folds: folds.length } as unknown as Record<string, unknown>,
        underlyingSymbol: used.length === 1 ? used[0] : `${used.length} symbols`,
        periodFrom: new Date(`${dates[0]}T00:00:00+05:30`),
        periodTo: new Date(`${dates.at(-1)}T00:00:00+05:30`),
      });
      report.persisted = true;
    } catch (error) {
      logger.warn({ error }, "Failed to persist TA_INDICATORS validation verdict");
    }
  }
  return report;
}

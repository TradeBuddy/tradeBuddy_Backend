import { logger } from "../utils/logger.js";
import { NotFoundError } from "../utils/errors.js";
import { istDateKey } from "../utils/marketHours.js";
import { prisma } from "../config/database.js";
import type { OptionChainResponseDto, OptionChainRowDto } from "../models/optionChain.model.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import { OiStateStore } from "./oiState.service.js";
// Past sessions may already be archived to JSON files - read both tiers.
import { getMinuteSeries } from "./snapshotArchive.service.js";
import { recordValidation, type OiFeature } from "./featureWeights.service.js";

/** This replay validates the OI features only; TA_INDICATORS has its own (indicatorValidation.service.ts). */
type GatedFeature = OiFeature;

/**
 * Historical OI validation (audit §§29-33, 49; absolute requirements 3, 4,
 * 11, 12, 26, 27, 29).
 *
 * Question answered: does each OI feature add out-of-sample directional
 * information AFTER price momentum and time of day - not merely "does OI
 * correlate with price"?
 *
 * Method:
 * - Replays stored per-minute snapshots through a fresh OiStateStore in
 *   time order: every feature at minute t uses samples <= t only.
 * - Label: underlying return over each horizon, same session only.
 * - Model per feature: baseline momentum signal + w x feature. The sign AND
 *   size of w are chosen on TRAINING days only (the conventional
 *   interpretation is not assumed), confirmed on VALIDATION days (reset to
 *   0 if it doesn't help there), and measured only on unseen TEST days.
 *   Folds walk forward day by day.
 * - Verdict per feature: KEEP only with positive pooled test lift, z >= 2,
 *   >= 200 test calls and positive lift in >= 60% of folds, with the learned
 *   sign matching the direction the live engine would use it in.
 */

export interface ContractMinute {
  instrumentKey: string;
  strike: number;
  optionType: "CE" | "PE";
  oi: number;
  ltp: number;
  volume: number | null;
}

export interface MinuteFrame {
  t: number;
  session: string;
  spot: number;
  expiry: string;
  contracts: ContractMinute[];
}

export const VALIDATED_FEATURES: GatedFeature[] = ["OI_STATE", "OI_FLOW", "PCR", "OI_MIGRATION"];

export interface Observation {
  t: number;
  session: string;
  minuteOfSession: number;
  expiryDay: boolean;
  momentum: number | null;
  features: Record<GatedFeature, number | null>;
  dominantState: string | null;
  forward: Record<number, number | null>;
}

const MOMENTUM_LOOKBACK_MIN = 15;
const FLOW_LOOKBACK_MIN = 15;
const WEIGHT_GRID = [-1, -0.5, -0.25, 0, 0.25, 0.5, 1];
const round = (value: number, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

function chainFrom(frame: MinuteFrame): OptionChainResponseDto {
  const rows = new Map<number, OptionChainRowDto>();
  for (const contract of frame.contracts) {
    const row = rows.get(contract.strike) ?? { strike: contract.strike, call: null, put: null };
    const leg = {
      instrumentKey: contract.instrumentKey, symbol: "", ltp: contract.ltp, bid: null, ask: null, bidQty: null, askQty: null,
      volume: contract.volume, oi: contract.oi, changeInOi: null, iv: null, delta: null, gamma: null, theta: null, vega: null, rho: null,
      dayOpen: null, dayHigh: null, dayLow: null, dayClose: null, prevClose: null, change: null, changePercent: null, timestamp: new Date(frame.t).toISOString(),
    };
    if (contract.optionType === "CE") row.call = leg;
    else row.put = leg;
    rows.set(contract.strike, row);
  }
  return { underlyingSymbol: "", expiry: frame.expiry, underlyingPrice: frame.spot, rows: [...rows.values()].sort((a, b) => a.strike - b.strike), asOf: new Date(frame.t).toISOString(), stale: false };
}

/** Pure replay: frames (time-ordered) -> observations with point-in-time features and forward labels. */
export function buildObservations(frames: MinuteFrame[], horizons: number[]): Observation[] {
  const store = new OiStateStore();
  const ordered = [...frames].sort((a, b) => a.t - b.t);
  const observations: Observation[] = [];
  // Per-session time-ordered frames, searched by binary search.
  const sessions = new Map<string, MinuteFrame[]>();
  for (const frame of ordered) {
    const list = sessions.get(frame.session) ?? [];
    list.push(frame);
    sessions.set(frame.session, list);
  }
  /** Index of the last frame at or before t (-1 if none). */
  const lastAtOrBefore = (list: MinuteFrame[], t: number) => {
    let lo = 0;
    let hi = list.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t <= t) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
  // latest spot at or before t in the same session - point-in-time only
  const spotAt = (session: string, t: number) => {
    const list = sessions.get(session) as MinuteFrame[];
    const index = lastAtOrBefore(list, t);
    return index >= 0 ? list[index].spot : null;
  };

  for (const frame of ordered) {
    for (const contract of frame.contracts) {
      store.record(contract.instrumentKey, { t: frame.t, oi: contract.oi, ltp: contract.ltp, volume: contract.volume });
    }

    const sessionStart = new Date(`${frame.session}T09:15:00+05:30`).getTime();
    const minuteOfSession = (frame.t - sessionStart) / 60_000;
    const earlierSpot = spotAt(frame.session, frame.t - MOMENTUM_LOOKBACK_MIN * 60_000);
    const momentum = earlierSpot && minuteOfSession >= MOMENTUM_LOOKBACK_MIN ? ((frame.spot - earlierSpot) / earlierSpot) * 100 : null;
    const expiryClose = new Date(`${frame.expiry}T10:00:00.000Z`).getTime();
    const daysToExpiry = (expiryClose - frame.t) / 86_400_000;

    const analysis = store.analyzeChain(chainFrom(frame), frame.spot, null, daysToExpiry, frame.t);
    const band = frame.contracts.filter((contract) => Math.abs(contract.strike - frame.spot) / frame.spot <= 0.02);
    const callOi = band.filter((c) => c.optionType === "CE").reduce((sum, c) => sum + c.oi, 0);
    const putOi = band.filter((c) => c.optionType === "PE").reduce((sum, c) => sum + c.oi, 0);
    let callAdded = 0;
    let putAdded = 0;
    for (const contract of band) {
      const past = store.at(contract.instrumentKey, frame.t - FLOW_LOOKBACK_MIN * 60_000);
      if (!past) continue;
      if (contract.optionType === "CE") callAdded += contract.oi - past.oi;
      else putAdded += contract.oi - past.oi;
    }
    const flowDenominator = Math.abs(callAdded) + Math.abs(putAdded);
    const migration = analysis.migration.reduce((sum, item) => sum + (item.label.endsWith("_UP") ? 1 : -1), 0);

    const forward: Record<number, number | null> = {};
    for (const horizon of horizons) {
      const target = frame.t + horizon * 60_000;
      const list = sessions.get(frame.session) as MinuteFrame[];
      const before = lastAtOrBefore(list, target - 1);
      const future = list[before + 1] && list[before + 1].t >= target ? list[before + 1] : undefined;
      forward[horizon] = future ? ((future.spot - frame.spot) / frame.spot) * 100 : null;
    }

    observations.push({
      t: frame.t,
      session: frame.session,
      minuteOfSession,
      expiryDay: daysToExpiry < 1,
      momentum,
      features: {
        OI_STATE: analysis.directionalRead?.score ?? null,
        OI_FLOW: flowDenominator > 0 ? (putAdded - callAdded) / flowDenominator : null,
        // Deviation from balance; the sign that matters is learned, not assumed.
        PCR: callOi > 0 ? Math.max(-1, Math.min(1, putOi / callOi - 1)) : null,
        OI_MIGRATION: analysis.migration.length ? Math.max(-1, Math.min(1, migration)) : null,
      },
      dominantState: analysis.dominantState,
      forward,
    });
  }
  return observations;
}

interface Signalled {
  call: number; // -1, 0, +1
  forward: number;
}

function signal(observation: Observation, feature: GatedFeature | null, weight: number): number {
  const base = observation.momentum !== null ? Math.tanh(observation.momentum / 0.3) : 0;
  const extra = feature && observation.features[feature] !== null ? weight * (observation.features[feature] as number) : 0;
  const combined = base + extra;
  return Math.abs(combined) < 0.15 ? 0 : Math.sign(combined);
}

function hitStats(observations: Observation[], horizon: number, feature: GatedFeature | null, weight: number) {
  const calls: Signalled[] = [];
  for (const observation of observations) {
    const forward = observation.forward[horizon];
    if (forward === null || forward === undefined) continue;
    const call = signal(observation, feature, weight);
    if (call !== 0) calls.push({ call, forward });
  }
  const hits = calls.filter((item) => Math.sign(item.forward) === item.call).length;
  return { calls: calls.length, hits, hitRate: calls.length ? hits / calls.length : null };
}

export interface FeatureVerdict {
  feature: GatedFeature;
  verdict: "KEEP" | "DROP" | "INSUFFICIENT";
  recommendedWeight: number;
  /** Median weight the folds learned - its sign says which way the relationship actually runs. */
  learnedWeight: number;
  baselineTestHitRate: number | null;
  withFeatureTestHitRate: number | null;
  lift: number | null;
  zScore: number | null;
  testCalls: number;
  positiveFoldShare: number | null;
  reason: string;
}

export interface WalkForwardFold {
  trainDays: string[];
  validationDays: string[];
  testDays: string[];
  chosenWeights: Record<string, number>;
}

export interface OiValidationReport {
  underlyingSymbol: string;
  periodFrom: string | null;
  periodTo: string | null;
  sessions: number;
  observations: number;
  horizonMinutes: number;
  folds: WalkForwardFold[];
  verdicts: FeatureVerdict[];
  /** Out-of-sample hit rate with ALL features vs each one removed, and without momentum (Part 31). */
  ablation: Array<{ model: string; testHitRate: number | null; testCalls: number }>;
  /** What actually followed each dominant OI state (Part 29), by horizon. */
  stateOutcomes: Array<{ state: string; horizon: number; count: number; avgMovePct: number | null; medianMovePct: number | null; upShare: number | null; expiryDayShare: number }>;
  byTimeOfDay: Array<{ bucket: string; testHitRate: number | null; calls: number }>;
  warnings: string[];
  methodology: string[];
}

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Pure: walk-forward evaluation of every gated feature over precomputed observations. */
export function evaluateObservations(
  underlyingSymbol: string,
  observations: Observation[],
  horizon = 15,
  split = { train: 5, validation: 2, test: 2 }
): OiValidationReport {
  const sessions = [...new Set(observations.map((observation) => observation.session))].sort();
  const bySession = (days: string[]) => observations.filter((observation) => days.includes(observation.session));
  const folds: WalkForwardFold[] = [];
  const pooled: Record<string, { base: { calls: number; hits: number }; feat: { calls: number; hits: number }; positive: number; folds: number; weights: number[] }> = {};
  const ablationPool: Record<string, { calls: number; hits: number }> = {};
  const timePool: Record<string, { calls: number; hits: number }> = {};
  const warnings: string[] = [];

  for (let start = 0; start + split.train + split.validation + split.test <= sessions.length; start += split.test) {
    const trainDays = sessions.slice(start, start + split.train);
    const validationDays = sessions.slice(start + split.train, start + split.train + split.validation);
    const testDays = sessions.slice(start + split.train + split.validation, start + split.train + split.validation + split.test);
    const train = bySession(trainDays);
    const validation = bySession(validationDays);
    const test = bySession(testDays);
    const chosen: Record<string, number> = {};

    for (const feature of VALIDATED_FEATURES) {
      // TRAIN: learn sign and size.
      let bestWeight = 0;
      let bestRate = hitStats(train, horizon, null, 0).hitRate ?? 0;
      for (const weight of WEIGHT_GRID) {
        const stats = hitStats(train, horizon, feature, weight);
        if (stats.calls >= 30 && (stats.hitRate ?? 0) > bestRate + 0.005) {
          bestRate = stats.hitRate ?? 0;
          bestWeight = weight;
        }
      }
      // VALIDATION: keep it only if it still helps on unseen days.
      const validationBase = hitStats(validation, horizon, null, 0).hitRate ?? 0;
      const validationWith = hitStats(validation, horizon, feature, bestWeight).hitRate ?? 0;
      if (validationWith <= validationBase) bestWeight = 0;
      chosen[feature] = bestWeight;

      // TEST: measured only here.
      const base = hitStats(test, horizon, null, 0);
      const withFeature = hitStats(test, horizon, feature, bestWeight);
      const entry = (pooled[feature] ??= { base: { calls: 0, hits: 0 }, feat: { calls: 0, hits: 0 }, positive: 0, folds: 0, weights: [] });
      entry.base.calls += base.calls;
      entry.base.hits += base.hits;
      entry.feat.calls += withFeature.calls;
      entry.feat.hits += withFeature.hits;
      entry.folds++;
      entry.weights.push(bestWeight);
      if ((withFeature.hitRate ?? 0) > (base.hitRate ?? 0)) entry.positive++;
    }

    // Ablation on the test days with each fold's chosen weights.
    const models: Record<string, (o: Observation) => number> = {
      ALL: (o) => combinedSignal(o, chosen, null, false),
      WITHOUT_MOMENTUM: (o) => combinedSignal(o, chosen, null, true),
      MOMENTUM_ONLY: (o) => combinedSignal(o, {}, null, false),
      ...Object.fromEntries(VALIDATED_FEATURES.map((feature) => [`WITHOUT_${feature}`, (o: Observation) => combinedSignal(o, chosen, feature, false)])),
    };
    for (const [name, model] of Object.entries(models)) {
      const pool = (ablationPool[name] ??= { calls: 0, hits: 0 });
      for (const observation of test) {
        const forward = observation.forward[horizon];
        if (forward === null || forward === undefined) continue;
        const call = model(observation);
        if (call === 0) continue;
        pool.calls++;
        if (Math.sign(forward) === call) pool.hits++;
        if (name === "ALL") {
          const bucket = observation.minuteOfSession < 60 ? "09:15-10:15" : observation.minuteOfSession < 255 ? "10:15-13:30" : "13:30-15:30";
          const time = (timePool[bucket] ??= { calls: 0, hits: 0 });
          time.calls++;
          if (Math.sign(forward) === call) time.hits++;
        }
      }
    }
    folds.push({ trainDays, validationDays, testDays, chosenWeights: chosen });
  }

  if (folds.length === 0) {
    warnings.push(`Need at least ${split.train + split.validation + split.test} sessions of stored snapshots for one walk-forward fold; have ${sessions.length}.`);
  }

  const verdicts: FeatureVerdict[] = VALIDATED_FEATURES.map((feature) => {
    const entry = pooled[feature];
    if (!entry || entry.feat.calls === 0) {
      return { feature, verdict: "INSUFFICIENT", recommendedWeight: 0, learnedWeight: 0, baselineTestHitRate: null, withFeatureTestHitRate: null, lift: null, zScore: null, testCalls: 0, positiveFoldShare: null, reason: "No out-of-sample calls" };
    }
    const p1 = entry.base.calls ? entry.base.hits / entry.base.calls : 0;
    const p2 = entry.feat.hits / entry.feat.calls;
    const pooledP = (entry.base.hits + entry.feat.hits) / Math.max(1, entry.base.calls + entry.feat.calls);
    const se = Math.sqrt(pooledP * (1 - pooledP) * (1 / Math.max(1, entry.base.calls) + 1 / entry.feat.calls));
    const z = se > 0 ? (p2 - p1) / se : null;
    const learned = median(entry.weights) ?? 0;
    const positiveShare = entry.positive / entry.folds;
    const lift = p2 - p1;

    let verdict: FeatureVerdict["verdict"];
    let reason: string;
    if (entry.feat.calls < 200) {
      verdict = "INSUFFICIENT";
      reason = `Only ${entry.feat.calls} out-of-sample calls (need 200)`;
    } else if (learned < 0) {
      verdict = "DROP";
      reason = "The relationship ran OPPOSITE to the conventional interpretation the live engine uses";
    } else if (lift >= 0.02 && z !== null && z >= 2 && positiveShare >= 0.6) {
      verdict = "KEEP";
      reason = `+${round(lift * 100, 2)} pts out-of-sample hit rate over momentum alone (z=${round(z ?? 0, 2)}, ${Math.round(positiveShare * 100)}% of folds)`;
    } else if (lift <= 0) {
      verdict = "DROP";
      reason = "No out-of-sample improvement over momentum alone";
    } else {
      verdict = "INSUFFICIENT";
      reason = `Lift ${round(lift * 100, 2)} pts not significant or not consistent across folds (z=${round(z ?? 0, 2)}, ${Math.round(positiveShare * 100)}% of folds)`;
    }
    return {
      feature,
      verdict,
      recommendedWeight: verdict === "KEEP" ? Math.min(1, Math.abs(learned)) : 0,
      learnedWeight: learned,
      baselineTestHitRate: round(p1),
      withFeatureTestHitRate: round(p2),
      lift: round(lift),
      zScore: z === null ? null : round(z, 2),
      testCalls: entry.feat.calls,
      positiveFoldShare: round(positiveShare, 2),
      reason,
    };
  });

  const stateOutcomes: OiValidationReport["stateOutcomes"] = [];
  const states = [...new Set(observations.map((observation) => observation.dominantState).filter((state): state is string => state !== null))];
  for (const state of states) {
    const moves = observations.filter((o) => o.dominantState === state && o.forward[horizon] !== null && o.forward[horizon] !== undefined);
    const values = moves.map((o) => o.forward[horizon] as number);
    stateOutcomes.push({
      state,
      horizon,
      count: values.length,
      avgMovePct: values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null,
      medianMovePct: median(values) === null ? null : round(median(values) as number),
      upShare: values.length ? round(values.filter((value) => value > 0).length / values.length) : null,
      expiryDayShare: moves.length ? round(moves.filter((o) => o.expiryDay).length / moves.length) : 0,
    });
  }

  return {
    underlyingSymbol,
    periodFrom: sessions[0] ?? null,
    periodTo: sessions[sessions.length - 1] ?? null,
    sessions: sessions.length,
    observations: observations.length,
    horizonMinutes: horizon,
    folds,
    verdicts,
    ablation: Object.entries(ablationPool).map(([model, pool]) => ({ model, testHitRate: pool.calls ? round(pool.hits / pool.calls) : null, testCalls: pool.calls })),
    stateOutcomes: stateOutcomes.sort((a, b) => b.count - a.count),
    byTimeOfDay: Object.entries(timePool).map(([bucket, pool]) => ({ bucket, testHitRate: pool.calls ? round(pool.hits / pool.calls) : null, calls: pool.calls })),
    warnings,
    methodology: [
      `Walk-forward over sessions: ${split.train} train / ${split.validation} validation / ${split.test} test days per fold, rolling by ${split.test}.`,
      "Features use only snapshots at or before each minute (fresh replay store); labels are same-session forward underlying returns.",
      "Feature weight sign and size learned on train only, reset to 0 unless it also helps on validation, measured only on test.",
      "Baseline = 15-minute momentum; 'lift' is the out-of-sample hit-rate gain from adding the feature to it (incremental value after price).",
      "Direction accuracy only - option P&L after costs is evaluated separately by the strategy backtest.",
    ],
  };
}

function combinedSignal(observation: Observation, weights: Record<string, number>, exclude: GatedFeature | null, noMomentum: boolean): number {
  let combined = !noMomentum && observation.momentum !== null ? Math.tanh(observation.momentum / 0.3) : 0;
  for (const feature of VALIDATED_FEATURES) {
    if (feature === exclude) continue;
    const value = observation.features[feature];
    if (value !== null) combined += (weights[feature] ?? 0) * value;
  }
  return Math.abs(combined) < 0.15 ? 0 : Math.sign(combined);
}

/**
 * Loads stored snapshots for an underlying over the last `days` sessions,
 * per session using the nearest unexpired expiry's strikes near that day's
 * price range, replays them and evaluates. Optionally persists the verdicts
 * (never applies them - that's an explicit admin action).
 */
export async function runOiValidation(input: { symbol: string; days?: number; horizonMinutes?: number; persist?: boolean }): Promise<OiValidationReport> {
  const days = input.days ?? 20;
  const horizon = input.horizonMinutes ?? 15;
  const underlying = await instrumentRepository.findBySymbol(input.symbol);
  if (!underlying) throw new NotFoundError(`Instrument '${input.symbol}' not found`);

  const to = new Date();
  const from = new Date(to.getTime() - days * 1.5 * 86_400_000);
  const spotSeries = await getMinuteSeries([underlying.id], from, to);
  const spotBySession = new Map<string, typeof spotSeries>();
  for (const point of spotSeries) {
    const session = istDateKey(point.minute);
    const list = spotBySession.get(session) ?? [];
    list.push(point);
    spotBySession.set(session, list);
  }

  const frames: MinuteFrame[] = [];
  const warnings: string[] = [];
  for (const [session, points] of [...spotBySession.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-days)) {
    const low = Math.min(...points.map((point) => point.ltp));
    const high = Math.max(...points.map((point) => point.ltp));
    // Historical contracts as listed then - expired instruments included (isActive not required).
    const options = await prisma.instrument.findMany({
      where: { underlyingSymbol: input.symbol, instrumentType: "OPTION", expiry: { gte: new Date(`${session}T00:00:00+05:30`) }, strike: { gte: low * 0.97, lte: high * 1.03 } },
      orderBy: { expiry: "asc" },
    });
    const nearest = options[0]?.expiry;
    if (!nearest) {
      warnings.push(`${session}: no option contracts recorded for the nearest expiry (instrument master may not keep expired contracts)`);
      continue;
    }
    const contracts = options.filter((option) => option.expiry?.getTime() === nearest.getTime());
    const byId = new Map(contracts.map((contract) => [contract.id, contract]));
    const series = await getMinuteSeries([...byId.keys()], new Date(`${session}T09:15:00+05:30`), new Date(`${session}T15:30:00+05:30`));
    const byMinute = new Map<number, ContractMinute[]>();
    for (const point of series) {
      const contract = byId.get(point.instrumentId);
      if (!contract || !point.oi || !contract.strike || !contract.optionType) continue;
      const list = byMinute.get(point.minute.getTime()) ?? [];
      list.push({ instrumentKey: contract.instrumentKey, strike: Number(contract.strike), optionType: contract.optionType, oi: point.oi, ltp: point.ltp, volume: point.volume });
      byMinute.set(point.minute.getTime(), list);
    }
    for (const point of points) {
      const minute = point.minute.getTime();
      frames.push({ t: minute, session, spot: point.ltp, expiry: istDateKey(nearest), contracts: byMinute.get(minute) ?? [] });
    }
  }

  const report = evaluateObservations(input.symbol, buildObservations(frames, [5, 15, 30, 60]), horizon);
  report.warnings.unshift(...warnings);

  if (input.persist && report.periodFrom && report.periodTo) {
    for (const verdict of report.verdicts) {
      await recordValidation({
        feature: verdict.feature,
        verdict: verdict.verdict,
        recommendedWeight: verdict.recommendedWeight,
        metrics: verdict as unknown as Record<string, unknown>,
        underlyingSymbol: input.symbol,
        periodFrom: new Date(`${report.periodFrom}T00:00:00+05:30`),
        periodTo: new Date(`${report.periodTo}T23:59:59+05:30`),
      }).catch((error) => logger.warn({ error, feature: verdict.feature }, "Failed to persist validation verdict"));
    }
  }
  return report;
}

import { issueSignals } from "./futuresSignal.service.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import * as repo from "../repositories/futuresPrediction.repository.js";
import * as instruments from "../repositories/futuresInstrument.repository.js";
import { toBars } from "../calculations/candles.js";
import { evaluateOutcome, type OutcomeResult } from "../calculations/outcome.js";
import { listContracts } from "./futuresContracts.service.js";
import type { FuturesPrediction } from "../types/radar.types.js";
import type { Profile } from "../strategies/types.js";

/**
 * Prediction history (spec §50, Part I) behind FUTURES_PREDICTION_ENABLED.
 * - Every BUY/SELL the radar issues is stored once per episode, immutably (DB trigger): a new row only when there is
 *   no open prediction for that underlying + profile, or the signal / strategy changes.
 * - After it, the outcome is evaluated on prices that came later (15-minute spot candles; levels moved by the basis
 *   recorded at issue) and written once. Nothing is re-scored after the fact.
 */

const SAMPLE_WARNING = 30;

/** When the prediction's evaluation window ends: intraday = that session's close; swing 14 days; positional 42 days. */
export function horizonEnd(profile: Profile, predictedAt: number): number {
  if (profile === "INTRADAY") {
    const close = Math.floor(predictedAt / 86_400_000) * 86_400_000 + 10 * 3_600_000; // 15:30 IST
    return close > predictedAt ? close : predictedAt;
  }
  return predictedAt + (profile === "SWING" ? 14 : 42) * 86_400_000;
}

/**
 * Called by the radar after each cycle. Issuance moved to the v2 signal lifecycle (futuresSignal.service): session-
 * aware, de-duplicated by active setup + cooldown, with the entry rule / exit policy / execution model stored.
 */
export async function recordPredictions(predictions: FuturesPrediction[], now = Date.now()): Promise<number> {
  return issueSignals(predictions, now);
}

/** @deprecated v1 outcome writer - kept for backward compatibility; the worker now runs evaluateSignals (v2). */
/** Evaluates predictions that have no outcome yet; writes an outcome once it is decided (or the horizon ends). */
export async function evaluatePending(now = Date.now(), limit = 200): Promise<number> {
  if (!(await isEnabled("FUTURES_PREDICTION_ENABLED"))) return 0;
  const pending = await repo.findAwaitingOutcome(limit);
  if (pending.length === 0) return 0;
  const spotKeyFor = new Map((await listContracts(now)).map((c) => [c.underlying, c.spotInstrumentKey]));
  const keys = [...new Set(pending.map((p) => spotKeyFor.get(p.underlying)).filter((k): k is string => !!k))];
  const ids = new Map((await instruments.findIdsByKeys(keys)).map((r) => [r.instrumentKey, r.id]));
  let written = 0;
  for (const p of pending) {
    const spotKey = spotKeyFor.get(p.underlying);
    const spotId = spotKey ? ids.get(spotKey) : undefined;
    const horizon = p.horizonEndsAt.getTime();
    const horizonEnded = now >= horizon;
    if (!spotId) {
      if (horizonEnded) {
        await repo.createOutcome({ predictionId: p.id, result: "NO_DATA", dataInterval: "15minute", barsUsed: 0 });
        written++;
      }
      continue;
    }
    // Bars that STARTED after the prediction (the bar it was issued in is excluded), up to now / the horizon.
    const rows = await instruments.findCandles(spotId, "15minute", new Date(p.predictedAt.getTime() + 1), new Date(Math.min(now, horizon)));
    const outcome = evaluateOutcome({
      side: p.signal as "BUY" | "SELL",
      entry: Number(p.referencePrice),
      stop: Number(p.stopLoss),
      targets: [Number(p.target1), Number(p.target2), Number(p.target3)],
      basisOffset: p.basisOffset === null || p.basisOffset === undefined ? null : Number(p.basisOffset),
      bars: toBars(rows, false),
      horizonEnded,
    });
    if (!outcome) continue;
    await repo.createOutcome({
      predictionId: p.id, result: outcome.result, firstHitAt: outcome.firstHitAt === null ? null : new Date(outcome.firstHitAt),
      maxTargetReached: outcome.maxTargetReached, exitPrice: outcome.exitPrice, realizedR: outcome.realizedR,
      mfeR: outcome.mfeR, maeR: outcome.maeR, dataInterval: "15minute", barsUsed: outcome.barsUsed,
    });
    written++;
  }
  return written;
}

export interface PredictionQuery {
  underlying?: string;
  profile?: string;
  strategy?: string;
  result?: OutcomeResult | "PENDING";
  limit?: number;
}

interface Bucket { issued: number; evaluated: number; target: number; stop: number; ambiguous: number; timeout: number; noData: number; pending: number; sumR: number; countR: number }
const emptyBucket = (): Bucket => ({ issued: 0, evaluated: 0, target: 0, stop: 0, ambiguous: 0, timeout: 0, noData: 0, pending: 0, sumR: 0, countR: 0 });

function finish(b: Bucket) {
  const decided = b.target + b.stop + b.ambiguous + b.timeout;
  return {
    ...b,
    /** Target-first share of decided predictions; AMBIGUOUS counts as a loss. Null below 1 decided. */
    hitRate: decided > 0 ? b.target / decided : null,
    /** Mean gross R of evaluated predictions (before charges). */
    averageR: b.countR > 0 ? b.sumR / b.countR : null,
    sampleWarning: b.evaluated < SAMPLE_WARNING ? `Only ${b.evaluated} evaluated - too few to judge (needs ${SAMPLE_WARNING}+)` : null,
  };
}

export async function getPredictions(q: PredictionQuery = {}) {
  const where = {
    ...(q.underlying ? { underlying: q.underlying } : {}),
    ...(q.profile ? { profile: q.profile } : {}),
    ...(q.strategy ? { strategyId: q.strategy } : {}),
    ...(q.result === "PENDING" ? { outcome: null } : q.result ? { outcome: { result: q.result } } : {}),
  };
  const rows = await repo.list(where, Math.min(q.limit ?? 100, 500));
  const all = await repo.listForSummary(where);
  const overall = emptyBucket();
  const byStrategy = new Map<string, Bucket>();
  for (const r of all) {
    for (const b of [overall, byStrategy.get(r.strategyId) ?? (byStrategy.set(r.strategyId, emptyBucket()), byStrategy.get(r.strategyId)!)]) {
      b.issued++;
      if (!r.outcome) { b.pending++; continue; }
      b.evaluated++;
      const key = ({ TARGET: "target", STOP: "stop", AMBIGUOUS: "ambiguous", TIMEOUT: "timeout", NO_DATA: "noData" } as const)[r.outcome.result as OutcomeResult];
      if (key) b[key]++;
      if (r.outcome.realizedR !== null) { b.sumR += r.outcome.realizedR; b.countR++; }
    }
  }
  return {
    summary: { overall: finish(overall), byStrategy: Object.fromEntries([...byStrategy].map(([k, v]) => [k, finish(v)])) },
    items: rows.map((r) => ({
      id: r.id, underlying: r.underlying, profile: r.profile, signal: r.signal, strategyId: r.strategyId, strategyVersion: r.strategyVersion,
      modelVersion: r.modelVersion, tradingSymbol: r.tradingSymbol, predictedAt: r.predictedAt.toISOString(), horizonEndsAt: r.horizonEndsAt.toISOString(),
      referencePrice: Number(r.referencePrice), stopLoss: Number(r.stopLoss), targets: [Number(r.target1), Number(r.target2), Number(r.target3)],
      buyScore: r.buyScore, sellScore: r.sellScore,
      outcome: r.outcome ? { result: r.outcome.result, realizedR: r.outcome.realizedR, maxTargetReached: r.outcome.maxTargetReached, mfeR: r.outcome.mfeR, maeR: r.outcome.maeR, firstHitAt: r.outcome.firstHitAt?.toISOString() ?? null, evaluatedAt: r.outcome.evaluatedAt.toISOString() } : null,
    })),
  };
}

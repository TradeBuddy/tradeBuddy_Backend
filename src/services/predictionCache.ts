import type { PredictionDto } from "../models/prediction.model.js";

/**
 * The prediction engine's latest read per underlying, as produced by
 * findOpportunity (every radar scan computes it). Lets the locked-trade
 * monitor compare a lock against the newest prediction without running the
 * engine again or keeping a copy of large market data.
 */

export interface PredictionReading {
  direction: PredictionDto["direction"];
  probabilityUp: number;
  directionConfidence: number;
  summary: string;
  /** Epoch ms the engine produced it. */
  at: number;
}

const latest = new Map<string, PredictionReading>();

export function rememberPrediction(symbol: string, prediction: PredictionDto, at: number): void {
  const key = symbol.toUpperCase();
  const previous = latest.get(key);
  if (previous && previous.at > at) return;
  latest.set(key, { direction: prediction.direction, probabilityUp: prediction.probabilityUp, directionConfidence: prediction.directionConfidence, summary: prediction.summary, at });
}

/** Null when there is no reading or it is older than `maxAgeMs` - an old view is never presented as current. */
export function getLatestPrediction(symbol: string, maxAgeMs: number, now = Date.now()): PredictionReading | null {
  const reading = latest.get(symbol.toUpperCase());
  return reading && now - reading.at <= maxAgeMs ? reading : null;
}

/** Test hook. */
export function resetPredictionCache(): void {
  latest.clear();
}

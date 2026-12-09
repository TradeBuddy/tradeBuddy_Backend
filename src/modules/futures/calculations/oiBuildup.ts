import { OIClassification } from "../types/futures.types.js";
import { isNum, oiChangePct, priceChangePct } from "./core.js";

/**
 * Price / OI buildup classification (spec §13) - static thresholds, persistence and stale-observation handling.
 * Dynamic thresholds (ATR %, OI distribution, time of day, expiry, regime) and rollover-distortion filtering need
 * contract history and come with the market-data phase.
 *
 * OI describes how open positions changed. It is NOT proof that institutions bought or sold, and a classification
 * is evidence for a scorer, never a signal on its own.
 */

export interface OIBuildupThresholds {
  minimumPriceChangePct: number;
  minimumOIChangePct: number;
  strongOIChangePct: number;
  veryStrongOIChangePct: number;
  minimumPersistencePeriods: number;
  minimumRelativeVolume: number;
  strongRelativeVolume: number;
  exceptionalRelativeVolume: number;
}

/** Initial research parameters from the spec - hypotheses to validate, not tuned values. */
export const DEFAULT_OI_THRESHOLDS: Readonly<OIBuildupThresholds> = Object.freeze({
  minimumPriceChangePct: 0.15,
  minimumOIChangePct: 0.5,
  strongOIChangePct: 2,
  veryStrongOIChangePct: 5,
  minimumPersistencePeriods: 3,
  minimumRelativeVolume: 1.2,
  strongRelativeVolume: 1.5,
  exceptionalRelativeVolume: 2,
});

/**
 * INV-01 (Rulebook V2 audit, 2026-12-09): DEFAULT_OI_THRESHOLDS are DAILY-change values (0.15% price, 0.5% OI) but the
 * live intraday read and the replay apply them to 1-minute steps, where a 0.5% OI change in one minute is rare - the
 * intraday buildup is then almost always NEUTRAL / UNAVAILABLE. These per-timeframe values are RESEARCH CANDIDATES
 * from the V2 spec, not validated; they are used only when a caller asks for them (thresholdsForStep), and the live
 * defaults are unchanged until a comparison on real 1-minute futures OI history supports a switch.
 */
export const OI_THRESHOLD_CANDIDATES: Readonly<Record<"1m" | "5m" | "15m" | "1d", { price: number; oi: number }>> = Object.freeze({
  "1m": { price: 0.03, oi: 0.1 },
  "5m": { price: 0.05, oi: 0.2 },
  "15m": { price: 0.1, oi: 0.3 },
  "1d": { price: 0.15, oi: 0.5 },
});

/** The candidate thresholds for observations `stepMinutes` apart (nearest timeframe at or above the step). Pure. */
export function thresholdsForStep(stepMinutes: number, base: OIBuildupThresholds = DEFAULT_OI_THRESHOLDS): OIBuildupThresholds {
  const tf = stepMinutes <= 1 ? "1m" : stepMinutes <= 5 ? "5m" : stepMinutes <= 15 ? "15m" : "1d";
  const c = OI_THRESHOLD_CANDIDATES[tf];
  return { ...base, minimumPriceChangePct: c.price, minimumOIChangePct: c.oi };
}

/**
 * Rolling-percentile alternative: the threshold is the `pct` percentile of the instrument's own recent ABSOLUTE step
 * changes (same timeframe), so it adapts to the instrument and the session. Null with fewer than `minSamples`
 * observations - never a guessed value. Pure.
 */
export function percentileThreshold(absChanges: number[], pct = 0.7, minSamples = 50): number | null {
  const xs = absChanges.filter((x) => Number.isFinite(x)).map(Math.abs).sort((a, b) => a - b);
  if (xs.length < minSamples) return null;
  const pos = (xs.length - 1) * Math.min(1, Math.max(0, pct));
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

/** Volatility-adjusted price threshold: k x the instrument's ATR% scaled to the step (sqrt-time). Pure. */
export function volatilityAdjustedPriceThreshold(dailyAtrPct: number, stepMinutes: number, k = 0.25, sessionMinutes = 375): number | null {
  if (!(dailyAtrPct > 0) || !(stepMinutes > 0)) return null;
  return k * dailyAtrPct * Math.sqrt(Math.min(1, stepMinutes / sessionMinutes));
}

/** True when the two observations belong to different contracts (rollover) - their OI must never be compared. Pure. */
export function crossesContract(a: { instrumentKey?: string | null }, b: { instrumentKey?: string | null }): boolean {
  return Boolean(a.instrumentKey && b.instrumentKey && a.instrumentKey !== b.instrumentKey);
}

type Move = "UP" | "DOWN" | "FLAT";
const moveOf = (changePct: number, minimum: number): Move => (changePct >= minimum ? "UP" : changePct <= -minimum ? "DOWN" : "FLAT");

/**
 * Classification table:
 *   price UP   + OI UP   -> LONG_BUILDUP          price DOWN + OI UP   -> SHORT_BUILDUP
 *   price UP   + OI DOWN -> SHORT_COVERING        price DOWN + OI DOWN -> LONG_UNWINDING
 *   price FLAT + OI UP   -> ACCUMULATION_UNCERTAIN
 *   price FLAT + OI DOWN -> POSITION_REDUCTION
 *   price FLAT + OI FLAT -> NEUTRAL
 *   price moved + OI FLAT -> NEUTRAL (the spec table leaves this case open; no OI confirmation either way)
 *   any input missing    -> UNAVAILABLE
 */
export function classifyOI(priceChangePercent: number | null, oiChangePercent: number | null, thresholds: OIBuildupThresholds = DEFAULT_OI_THRESHOLDS): OIClassification {
  if (!isNum(priceChangePercent) || !isNum(oiChangePercent)) return OIClassification.UNAVAILABLE;
  const price = moveOf(priceChangePercent, thresholds.minimumPriceChangePct);
  const oi = moveOf(oiChangePercent, thresholds.minimumOIChangePct);
  if (oi === "FLAT") return OIClassification.NEUTRAL;
  if (price === "FLAT") return oi === "UP" ? OIClassification.ACCUMULATION_UNCERTAIN : OIClassification.POSITION_REDUCTION;
  if (price === "UP") return oi === "UP" ? OIClassification.LONG_BUILDUP : OIClassification.SHORT_COVERING;
  return oi === "UP" ? OIClassification.SHORT_BUILDUP : OIClassification.LONG_UNWINDING;
}

export type OIStrength = "VERY_STRONG" | "STRONG" | "MODERATE" | "WEAK";
export function oiStrength(oiChangePercent: number | null, thresholds: OIBuildupThresholds = DEFAULT_OI_THRESHOLDS): OIStrength | null {
  if (!isNum(oiChangePercent)) return null;
  const size = Math.abs(oiChangePercent);
  if (size >= thresholds.veryStrongOIChangePct) return "VERY_STRONG";
  if (size >= thresholds.strongOIChangePct) return "STRONG";
  if (size >= thresholds.minimumOIChangePct) return "MODERATE";
  return "WEAK";
}

export type VolumeStrength = "EXCEPTIONAL" | "STRONG" | "CONFIRMING" | "LOW";
export function volumeStrength(rvol: number | null, thresholds: OIBuildupThresholds = DEFAULT_OI_THRESHOLDS): VolumeStrength | null {
  if (!isNum(rvol)) return null;
  if (rvol >= thresholds.exceptionalRelativeVolume) return "EXCEPTIONAL";
  if (rvol >= thresholds.strongRelativeVolume) return "STRONG";
  if (rvol >= thresholds.minimumRelativeVolume) return "CONFIRMING";
  return "LOW";
}

export interface OIObservation {
  /** When this observation was taken (epoch ms). */
  time: number;
  price: number | null;
  oi: number | null;
  /** Exchange timestamp of the OI value, when the feed provides it. */
  oiTimestamp?: number | null;
  /** Contract identifier so rollover switches never compare unrelated contracts. */
  instrumentKey?: string | null;
}

export interface OIStep {
  from: number;
  to: number;
  priceChangePct: number | null;
  oiChangePct: number | null;
  classification: OIClassification;
}

export interface OIBuildupRead {
  /** Classification of the latest distinct step. */
  classification: OIClassification;
  /** Consecutive latest distinct steps with that same classification. */
  persistence: number;
  /** persistence >= minimumPersistencePeriods and the classification is a directional buildup. */
  confirmed: boolean;
  steps: OIStep[];
  /** Observations dropped as repeats of an already-counted OI value (stale feed / no update). */
  staleDropped: number;
}

const DIRECTIONAL = new Set([OIClassification.LONG_BUILDUP, OIClassification.SHORT_BUILDUP, OIClassification.SHORT_COVERING, OIClassification.LONG_UNWINDING]);

/**
 * Reads buildup over a sequence of observations (any window: 1m, 5m, 15m ... - the caller samples).
 * Stale observations are collapsed first so a feed repeating the same OI can't manufacture persistence:
 * an observation is a repeat when its OI equals the previous kept one AND (it has no OI timestamp, or the same one).
 * When the exchange re-stamps an unchanged OI it is kept - a genuinely flat OI step.
 */
export function readOIBuildup(observations: OIObservation[], thresholds: OIBuildupThresholds = DEFAULT_OI_THRESHOLDS): OIBuildupRead {
  const ordered = [...observations].sort((a, b) => a.time - b.time);
  const kept: OIObservation[] = [];
  let staleDropped = 0;
  for (const obs of ordered) {
    const last = kept[kept.length - 1];
    const repeat = last !== undefined && isNum(obs.oi) && obs.oi === last.oi && (!isNum(obs.oiTimestamp) || obs.oiTimestamp === last.oiTimestamp);
    if (repeat) staleDropped++;
    else kept.push(obs);
  }
  const steps: OIStep[] = [];
  for (let i = 1; i < kept.length; i++) {
    if (crossesContract(kept[i - 1], kept[i])) {
      steps.push({ from: kept[i - 1].time, to: kept[i].time, priceChangePct: null, oiChangePct: null, classification: OIClassification.UNAVAILABLE });
      continue;
    }
    const p = priceChangePct(kept[i].price, kept[i - 1].price);
    const o = oiChangePct(kept[i].oi, kept[i - 1].oi);
    steps.push({ from: kept[i - 1].time, to: kept[i].time, priceChangePct: p, oiChangePct: o, classification: classifyOI(p, o, thresholds) });
  }
  const latest = steps[steps.length - 1]?.classification ?? OIClassification.UNAVAILABLE;
  let persistence = 0;
  for (let i = steps.length - 1; i >= 0 && steps[i].classification === latest; i--) persistence++;
  if (latest === OIClassification.UNAVAILABLE) persistence = 0;
  return {
    classification: latest,
    persistence,
    confirmed: DIRECTIONAL.has(latest) && persistence >= thresholds.minimumPersistencePeriods,
    steps,
    staleDropped,
  };
}

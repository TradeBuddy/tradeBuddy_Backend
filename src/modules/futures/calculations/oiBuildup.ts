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

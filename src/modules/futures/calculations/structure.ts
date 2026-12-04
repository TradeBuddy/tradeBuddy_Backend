import type { Bar } from "../types/futures.types.js";

/**
 * Market structure (spec §16). Look-ahead rule: a swing needs `right` bars after it, so it only EXISTS from the bar
 * on which its last right-hand bar closed - `swings()` never reports a pivot whose confirmation bars aren't in the
 * input.
 */

export interface StructureParams {
  swingLeftBars: number;
  swingRightBars: number;
  supportResistanceLookback: number;
  minimumZoneTouches: number;
  zoneToleranceATR: number;
  breakoutBufferATR: number;
  minimumConsolidationBars: number;
}

export const DEFAULT_STRUCTURE: Readonly<StructureParams> = Object.freeze({
  swingLeftBars: 3,
  swingRightBars: 3,
  supportResistanceLookback: 100,
  minimumZoneTouches: 2,
  zoneToleranceATR: 0.25,
  breakoutBufferATR: 0.2,
  minimumConsolidationBars: 10,
});

export interface Swing {
  index: number;
  price: number;
  kind: "HIGH" | "LOW";
  /** Index of the bar whose close confirmed it (index + right). */
  confirmedAt: number;
}

/** Strict pivots: a high above every high `left` bars before and `right` bars after (lows mirrored). */
export function swings(bars: Bar[], left = 3, right = 3): Swing[] {
  const out: Swing[] = [];
  for (let i = left; i + right < bars.length; i++) {
    const window = bars.slice(i - left, i + right + 1);
    const others = window.filter((_, j) => j !== left);
    if (others.every((b) => b.high < bars[i].high)) out.push({ index: i, price: bars[i].high, kind: "HIGH", confirmedAt: i + right });
    if (others.every((b) => b.low > bars[i].low)) out.push({ index: i, price: bars[i].low, kind: "LOW", confirmedAt: i + right });
  }
  return out;
}

export type StructureTrend = "UP" | "DOWN" | "MIXED" | "UNKNOWN";

/** Higher highs AND higher lows = UP; lower highs AND lower lows = DOWN; from the last two swings of each kind. */
export function structureTrend(list: Swing[]): StructureTrend {
  const highs = list.filter((s) => s.kind === "HIGH").slice(-2);
  const lows = list.filter((s) => s.kind === "LOW").slice(-2);
  if (highs.length < 2 || lows.length < 2) return "UNKNOWN";
  const hh = highs[1].price > highs[0].price;
  const hl = lows[1].price > lows[0].price;
  if (hh && hl) return "UP";
  if (!hh && !hl) return "DOWN";
  return "MIXED";
}

export interface Zone {
  price: number;
  touches: number;
  kind: "SUPPORT" | "RESISTANCE";
}

/**
 * Support/resistance zones: confirmed swings in the lookback clustered within zoneToleranceATR * ATR; a zone needs
 * minimumZoneTouches swings. Zones above `reference` are resistance, below are support.
 */
export function zones(bars: Bar[], atr: number, reference: number, p: StructureParams = DEFAULT_STRUCTURE): Zone[] {
  if (!(atr > 0)) return [];
  const recent = bars.slice(-p.supportResistanceLookback);
  const points = swings(recent, p.swingLeftBars, p.swingRightBars).map((s) => s.price).sort((a, b) => a - b);
  const tolerance = p.zoneToleranceATR * atr;
  const clusters: number[][] = [];
  for (const price of points) {
    const last = clusters[clusters.length - 1];
    if (last && price - last[last.length - 1] <= tolerance) last.push(price);
    else clusters.push([price]);
  }
  return clusters
    .filter((c) => c.length >= p.minimumZoneTouches)
    .map((c) => {
      const price = c.reduce((s, v) => s + v, 0) / c.length;
      return { price, touches: c.length, kind: price > reference ? "RESISTANCE" as const : "SUPPORT" as const };
    });
}

export function nearestAbove(list: Zone[], price: number): Zone | null {
  return list.filter((z) => z.price > price).sort((a, b) => a.price - b.price)[0] ?? null;
}
export function nearestBelow(list: Zone[], price: number): Zone | null {
  return list.filter((z) => z.price < price).sort((a, b) => b.price - a.price)[0] ?? null;
}

export interface Consolidation {
  bars: number;
  high: number;
  low: number;
  /** Times price came within the zone tolerance of the range high / low (for "confirmed" boundaries). */
  highTouches: number;
  lowTouches: number;
}

/**
 * The consolidation that ENDED at the bar before the last one: the longest run of bars (at least
 * minimumConsolidationBars) whose total range stays within maxRangeATR * ATR. The last (signal) bar is excluded so a
 * breakout bar can't widen its own range.
 */
export function consolidationBeforeLast(bars: Bar[], atr: number, maxRangeATR = 3, p: StructureParams = DEFAULT_STRUCTURE): Consolidation | null {
  if (!(atr > 0) || bars.length < p.minimumConsolidationBars + 1) return null;
  const prior = bars.slice(0, -1);
  let best: Consolidation | null = null;
  for (let n = p.minimumConsolidationBars; n <= Math.min(prior.length, p.supportResistanceLookback); n++) {
    const window = prior.slice(-n);
    const high = Math.max(...window.map((b) => b.high));
    const low = Math.min(...window.map((b) => b.low));
    if (high - low > maxRangeATR * atr) break;
    const tol = p.zoneToleranceATR * atr;
    best = { bars: n, high, low, highTouches: window.filter((b) => high - b.high <= tol).length, lowTouches: window.filter((b) => b.low - low <= tol).length };
  }
  return best;
}

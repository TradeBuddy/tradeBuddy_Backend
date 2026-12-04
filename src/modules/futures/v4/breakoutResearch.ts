import type { Features, Side } from "../strategies/types.js";
import type {
  BreakoutOutcomeClass,
  CanonicalTradeRecord,
  EntryModelV4Id,
} from "./types.js";
import type { CandleOI } from "../v3/types_internal.js";

export const BREAKOUT_STRATEGIES = new Set(["FUT-04", "FUT-05", "FUT-08", "FUT-09", "FUT-11"]);

/**
 * Classifies a completed/open breakout trade into one of the 5 V4 §8 categories:
 * - SUCCESSFUL: sustained favourable move (realised net > 0 or MFE >= 1.5R without immediate stop)
 * - EXTENDED: entry occurred > 1.5 ATR away from EMA21 (chased move)
 * - UNCONFIRMED: missing OI or RVOL < 1.0 at breakout
 * - FAILED: price returned inside range & hit initial stop-loss
 * - WEAK: limited follow-through (MFE < 0.75R and exited by time/session)
 */
export function classifyBreakoutOutcome(
  mfeR: number,
  maeR: number,
  realisedPnl: number,
  exitReason: string,
  distanceFromEma21Atr: number | null,
  rvol: number | null,
  oiAvailable: boolean
): BreakoutOutcomeClass {
  if (distanceFromEma21Atr !== null && distanceFromEma21Atr > 1.5) return "EXTENDED";
  if (!oiAvailable || (rvol !== null && rvol < 1.0)) return "UNCONFIRMED";
  if (exitReason.includes("STOP") && mfeR < 0.75) return "FAILED";
  if (mfeR >= 1.5 || realisedPnl > 0) return "SUCCESSFUL";
  if (maeR >= 1.0 && realisedPnl <= 0) return "FAILED";
  return "WEAK";
}

export interface BreakoutDiagnosticRow {
  classification: BreakoutOutcomeClass;
  trades: number;
  pctOfBreakouts: number;
  avgMfeR: number;
  avgMaeR: number;
  avgBarsToFavourable: number | null;
  avgBarsToInvalidation: number | null;
  stopLossRatePct: number;
  targetHitRatePct: number;
  netExpectancy: number;
  totalNetPnl: number;
}

export function summarizeBreakoutClassifications(trades: CanonicalTradeRecord[]): BreakoutDiagnosticRow[] {
  const breakouts = trades.filter((t) => t.lifecycle === "COMPLETED" && BREAKOUT_STRATEGIES.has(t.strategyId));
  const total = Math.max(1, breakouts.length);
  const classes: BreakoutOutcomeClass[] = ["SUCCESSFUL", "FAILED", "WEAK", "EXTENDED", "UNCONFIRMED"];

  return classes.map((cls) => {
    const sub = breakouts.filter((t) => t.breakoutClass === cls);
    const n = sub.length;
    const fav = sub.map((t) => t.barsToFavourable).filter((x): x is number => x !== null);
    const inv = sub.map((t) => t.barsToInvalidation).filter((x): x is number => x !== null);
    const slHits = sub.filter((t) => t.exitReason.includes("STOP")).length;
    const tgtHits = sub.filter((t) => t.exitReason === "TARGET").length;
    const netSum = Math.round(sub.reduce((s, t) => s + t.realisedPnl, 0));

    return {
      classification: cls,
      trades: n,
      pctOfBreakouts: Math.round((n / total) * 1000) / 10,
      avgMfeR: n > 0 ? Math.round((sub.reduce((s, t) => s + t.mfeR, 0) / n) * 1000) / 1000 : 0,
      avgMaeR: n > 0 ? Math.round((sub.reduce((s, t) => s + t.maeR, 0) / n) * 1000) / 1000 : 0,
      avgBarsToFavourable: fav.length > 0 ? Math.round((fav.reduce((a, b) => a + b, 0) / fav.length) * 10) / 10 : null,
      avgBarsToInvalidation: inv.length > 0 ? Math.round((inv.reduce((a, b) => a + b, 0) / inv.length) * 10) / 10 : null,
      stopLossRatePct: n > 0 ? Math.round((slHits / n) * 1000) / 10 : 0,
      targetHitRatePct: n > 0 ? Math.round((tgtHits / n) * 1000) / 10 : 0,
      netExpectancy: n > 0 ? Math.round(netSum / n) : 0,
      totalNetPnl: netSum,
    };
  });
}

/**
 * Evaluates ENTRY-01..ENTRY-06 fill rules on 1-minute futures bars (V4 §7).
 * Always records missed/untriggered opportunities so restrictive filters cannot hide survivorship.
 */
export function resolveBreakoutEntry(
  entryModel: EntryModelV4Id,
  fb: CandleOI[],
  k: number,
  signalTime: number,
  validMs: number,
  side: Side,
  lo: number,
  hi: number,
  atr: number
): { fillIndex: number | null; rawEntry: number | null; missedReason: string | null } {
  const dir = side === "BUY" ? 1 : -1;
  const mid = (lo + hi) / 2;

  if (entryModel === "ENTRY-01") {
    for (let j = k + 1; j < fb.length && fb[j].time < signalTime + validMs; j++) {
      if (fb[j].low <= hi && fb[j].high >= lo) {
        const raw = fb[j].open >= lo && fb[j].open <= hi ? fb[j].open : dir === 1 ? (fb[j].open > hi ? hi : lo) : (fb[j].open < lo ? lo : hi);
        return { fillIndex: j, rawEntry: raw, missedReason: null };
      }
    }
    return { fillIndex: null, rawEntry: null, missedReason: "ENTRY-01 zone not touched within validity window" };
  }

  if (entryModel === "ENTRY-02") {
    // First confirmed breakout: immediate next bar open if aligned in signal direction
    const j = k + 1;
    if (j < fb.length && fb[j].time < signalTime + validMs) {
      return { fillIndex: j, rawEntry: fb[j].open, missedReason: null };
    }
    return { fillIndex: null, rawEntry: null, missedReason: "ENTRY-02 no subsequent bar" };
  }

  if (entryModel === "ENTRY-03") {
    // Breakout retest: wait for price to pull back into [lo, mid] (BUY) or [mid, hi] (SELL)
    const rLo = dir === 1 ? lo : mid;
    const rHi = dir === 1 ? mid : hi;
    for (let j = k + 2; j < fb.length && fb[j].time < signalTime + validMs; j++) {
      if (fb[j].low <= rHi && fb[j].high >= rLo) {
        return { fillIndex: j, rawEntry: (rLo + rHi) / 2, missedReason: null };
      }
    }
    return { fillIndex: null, rawEntry: null, missedReason: "ENTRY-03 retest level never reached" };
  }

  if (entryModel === "ENTRY-04") {
    // Subsequent candle confirmation: wait for a 1m candle closing strictly beyond `hi` (BUY) or `lo` (SELL)
    for (let j = k + 1; j + 1 < fb.length && fb[j + 1].time < signalTime + validMs; j++) {
      if (dir === 1 ? fb[j].close > hi : fb[j].close < lo) {
        return { fillIndex: j + 1, rawEntry: fb[j + 1].open, missedReason: null };
      }
    }
    return { fillIndex: null, rawEntry: null, missedReason: "ENTRY-04 no confirmation close" };
  }

  if (entryModel === "ENTRY-05") {
    // Pullback after breakout: wait at least 3 minutes, then fill on 0.25 ATR pullback from signal price
    const targetEntry = mid - dir * 0.25 * atr;
    for (let j = k + 3; j < fb.length && fb[j].time < signalTime + validMs; j++) {
      if (fb[j].low <= targetEntry && fb[j].high >= targetEntry) {
        return { fillIndex: j, rawEntry: targetEntry, missedReason: null };
      }
    }
    return { fillIndex: null, rawEntry: null, missedReason: "ENTRY-05 pullback not reached" };
  }

  // ENTRY-06: Volatility-adjusted entry (wider zone +/- 0.2 * ATR)
  const vLo = lo - 0.2 * atr;
  const vHi = hi + 0.2 * atr;
  for (let j = k + 1; j < fb.length && fb[j].time < signalTime + validMs; j++) {
    if (fb[j].low <= vHi && fb[j].high >= vLo) {
      const raw = fb[j].open >= vLo && fb[j].open <= vHi ? fb[j].open : mid;
      return { fillIndex: j, rawEntry: raw, missedReason: null };
    }
  }
  return { fillIndex: null, rawEntry: null, missedReason: "ENTRY-06 volatility-adjusted zone not touched" };
}

export function distanceFromEma21Atr(f: Features | undefined): number | null {
  if (!f || !f.entry.atr || !f.entry.ema21 || f.entry.atr <= 0) return null;
  return Math.round((Math.abs(f.entry.close - f.entry.ema21) / f.entry.atr) * 100) / 100;
}

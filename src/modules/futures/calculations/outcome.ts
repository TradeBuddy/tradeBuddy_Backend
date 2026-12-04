import type { Bar } from "../types/futures.types.js";

/**
 * Outcome of an issued prediction (spec §38 triple barrier, §50), from bars that came AFTER it. Pure.
 *
 * Levels are futures prices; bars are the SPOT chart, so levels are moved to spot terms with the basis recorded at
 * issue (futures - spot). First touch decides: stop -> STOP, target 1 -> TARGET. If one bar touches both and the order
 * inside it is unknown, the result is AMBIGUOUS and counted as a loss - the profitable barrier is never assumed first.
 * A bar that OPENS beyond the stop exits at that open (gap), not at the stop. No touch by the horizon -> TIMEOUT at the
 * last close. R multiples are gross (before charges).
 */

export type OutcomeResult = "TARGET" | "STOP" | "AMBIGUOUS" | "TIMEOUT" | "NO_DATA";

export interface OutcomeInput {
  side: "BUY" | "SELL";
  entry: number;
  stop: number;
  targets: [number, number, number];
  basisOffset: number | null | undefined;
  /** Spot bars strictly after the prediction, up to now / the horizon, oldest first. */
  bars: Bar[];
  horizonEnded: boolean;
}

export interface Outcome {
  result: OutcomeResult;
  firstHitAt: number | null;
  /** Highest target reached before the stop (or the horizon), 0-3. */
  maxTargetReached: number;
  exitPrice: number | null;
  realizedR: number | null;
  mfeR: number | null;
  maeR: number | null;
  barsUsed: number;
}

export function evaluateOutcome(input: OutcomeInput): Outcome | null {
  const { side, entry, stop, targets, basisOffset, bars } = input;
  // Without the issue-time futures/spot basis, spot bars cannot be translated into contract prices.
  // Treat missing or corrupt values as unavailable instead of allowing NaN/undefined to poison comparisons.
  if (typeof basisOffset !== "number" || !Number.isFinite(basisOffset)) return null;
  const d = side === "BUY" ? 1 : -1;
  const r = Math.abs(entry - stop);
  if (!(r > 0)) return null;
  const toSpot = (futures: number) => futures - basisOffset;
  const toFut = (spot: number) => spot + basisOffset;
  const stopS = toSpot(stop);
  const targetsS = targets.map(toSpot);
  const rOf = (futuresPrice: number) => (d * (futuresPrice - entry)) / r;
  const touchesStop = (b: Bar) => (d === 1 ? b.low <= stopS : b.high >= stopS);
  const touches = (b: Bar, level: number) => (d === 1 ? b.high >= level : b.low <= level);

  let mfe = 0;
  let mae = 0;
  let maxTarget = 0;
  let resolved: { result: OutcomeResult; at: number; exit: number } | null = null;
  let used = 0;
  for (const b of bars) {
    used++;
    const fav = toFut(d === 1 ? b.high : b.low);
    const adv = toFut(d === 1 ? b.low : b.high);
    const stopHit = touchesStop(b);
    const t1Hit = touches(b, targetsS[0]);
    if (!resolved) {
      if (stopHit && t1Hit) {
        resolved = { result: "AMBIGUOUS", at: b.time, exit: stop };
        mae = Math.max(mae, -rOf(adv));
        break;
      }
      if (stopHit) {
        const gapped = d === 1 ? b.open < stopS : b.open > stopS;
        resolved = { result: "STOP", at: b.time, exit: gapped ? toFut(b.open) : stop };
        mae = Math.max(mae, -rOf(adv));
        mfe = Math.max(mfe, rOf(fav));
        break;
      }
      if (t1Hit) resolved = { result: "TARGET", at: b.time, exit: targets[0] };
    } else if (stopHit) {
      break; // after target 1, follow only until the stop to see how far it ran
    }
    mfe = Math.max(mfe, rOf(fav));
    mae = Math.max(mae, -rOf(adv));
    for (let k = 3; k >= 1; k--) if (touches(b, targetsS[k - 1])) { maxTarget = Math.max(maxTarget, k); break; }
  }

  const round = (x: number) => Math.round(x * 1000) / 1000;
  if (resolved) {
    return {
      result: resolved.result,
      firstHitAt: resolved.at,
      maxTargetReached: resolved.result === "TARGET" ? Math.max(1, maxTarget) : 0,
      exitPrice: resolved.exit,
      realizedR: round(resolved.result === "TARGET" ? 1 : rOf(resolved.exit)),
      mfeR: round(mfe),
      maeR: round(Math.max(0, mae)),
      barsUsed: used,
    };
  }
  if (!input.horizonEnded) return null;
  if (bars.length === 0) return { result: "NO_DATA", firstHitAt: null, maxTargetReached: 0, exitPrice: null, realizedR: null, mfeR: null, maeR: null, barsUsed: 0 };
  const exit = toFut(bars[bars.length - 1].close);
  return { result: "TIMEOUT", firstHitAt: null, maxTargetReached: 0, exitPrice: exit, realizedR: round(rOf(exit)), mfeR: round(mfe), maeR: round(Math.max(0, mae)), barsUsed: used };
}

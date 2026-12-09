import { isNum } from "../calculations/core.js";
import { nearestAbove, nearestBelow } from "../calculations/structure.js";
import type { TrendRead } from "../calculations/regime.js";
import { OIClassification } from "../types/futures.types.js";
import type { RadarConfig } from "../configurations/radar.config.js";
import type { Features, Side, StrategyFamily } from "./types.js";

/**
 * Technical scoring (spec §17). Independent BUY and SELL scores; each factor scores 0-100 and contributes
 * score x weight / 100. A factor whose inputs don't exist is reported MISSING and contributes 0 - never a made-up
 * score - so `maxAchievable` shows how high the total could have gone with the data available.
 * A technical score is NOT a probability of profit.
 */

export type FactorKey = keyof RadarConfig["weights"];

export interface FactorScore {
  factor: FactorKey;
  /** 0-100, or null when the inputs don't exist. */
  score: number | null;
  weight: number;
  contribution: number;
  detail: string;
}

export interface DirectionScore {
  side: Side;
  /** Raw points awarded (sum of contributions). */
  total: number;
  /** Points that could be awarded with the data available (weights of the factors that exist). */
  maxAchievable: number;
  /** The score thresholds are judged on, per the scoring policy (0-100). */
  score: number;
  factors: FactorScore[];
  supporting: string[];
  contradictory: string[];
  missing: string[];
}

const sign = (side: Side) => (side === "BUY" ? 1 : -1);

/** One timeframe's trend sub-score: EMA alignment 25, price position + slope 20, DMI 20, ADX 15, structure 20. */
export function timeframeTrendScore(t: TrendRead, side: Side): number | null {
  if (!t.available || !isNum(t.ema21) || !isNum(t.ema50) || !isNum(t.close)) return null;
  const d = sign(side);
  let s = 0;
  if (d * (t.ema21 - t.ema50) > 0) s += 25;
  const above = d * (t.close - t.ema21) > 0;
  const sloped = isNum(t.ema21Slope) && d * t.ema21Slope > 0;
  s += above && sloped ? 20 : above || sloped ? 10 : 0;
  const dmiAgrees = isNum(t.plusDi) && isNum(t.minusDi) && d * (t.plusDi - t.minusDi) > 0;
  if (dmiAgrees) s += 20;
  if (dmiAgrees && isNum(t.adx)) s += t.adx >= 25 ? 15 : t.adx >= 20 ? 8 : 0;
  const want = side === "BUY" ? "UP" : "DOWN";
  s += t.structure === want ? 20 : t.structure === "MIXED" ? 10 : 0;
  return s;
}

const OI_SCORE: Record<Side, Partial<Record<OIClassification, number>>> = {
  BUY: { LONG_BUILDUP: 90, SHORT_COVERING: 65, NEUTRAL: 40, ACCUMULATION_UNCERTAIN: 40, POSITION_REDUCTION: 40, LONG_UNWINDING: 15, SHORT_BUILDUP: 5 },
  SELL: { SHORT_BUILDUP: 90, LONG_UNWINDING: 65, NEUTRAL: 40, ACCUMULATION_UNCERTAIN: 40, POSITION_REDUCTION: 40, SHORT_COVERING: 15, LONG_BUILDUP: 5 },
};

function regimeScore(f: Features, side: Side, family: StrategyFamily): number | null {
  const r = f.directionalRegime;
  const strong = side === "BUY" ? "STRONG_BULLISH" : "STRONG_BEARISH";
  const weak = side === "BUY" ? "WEAK_BULLISH" : "WEAK_BEARISH";
  const against = side === "BUY" ? ["STRONG_BEARISH", "WEAK_BEARISH"] : ["STRONG_BULLISH", "WEAK_BULLISH"];
  if (family === "BREAKOUT") {
    // A breakout comes out of a range or compression; a strong opposing trend is the bad case.
    if (r === "RANGE_BOUND" || f.volatilityRegime === "VOLATILITY_COMPRESSION") return 85;
    if (r === strong || r === weak) return 70;
    if (against.includes(r)) return 15;
    return 45;
  }
  if (family === "MEAN_REVERSION" || family === "REVERSAL") {
    // Fading a move works in ranges; a strong trend against the fade is the bad case.
    if (r === "RANGE_BOUND") return 90;
    if (r === "UNCERTAIN") return 60;
    if (r === weak || r === (side === "BUY" ? "WEAK_BEARISH" : "WEAK_BULLISH")) return 50;
    return r === strong ? 40 : 15;
  }
  if (r === strong) return 100;
  if (r === weak) return 70;
  if (r === "RANGE_BOUND") return 30;
  if (against.includes(r)) return 0;
  return 40; // UNCERTAIN
}

export function scoreDirection(f: Features, side: Side, family: StrategyFamily, cfg: RadarConfig): DirectionScore {
  const w = cfg.weights;
  const d = sign(side);
  const e = f.entry;
  const out: FactorScore[] = [];
  const add = (factor: FactorKey, score: number | null, detail: string) => {
    const s = score === null ? null : Math.max(0, Math.min(100, score));
    out.push({ factor, score: s, weight: w[factor], contribution: s === null ? 0 : (s * w[factor]) / 100, detail });
  };

  // Trend: primary 40% / confirmation 35% / entry 25% (configurable). A missing timeframe contributes 0.
  const tw = cfg.timeframeWeights;
  const parts = [
    { s: timeframeTrendScore(f.trend.primary, side), w: tw.primary, name: "primary" },
    { s: timeframeTrendScore(f.trend.confirmation, side), w: tw.confirmation, name: "confirmation" },
    { s: timeframeTrendScore(f.trend.entry, side), w: tw.entry, name: "entry" },
  ];
  const trendAvailable = parts.some((p) => p.s !== null);
  add("trend", trendAvailable ? parts.reduce((sum, p) => sum + (p.s ?? 0) * p.w, 0) : null, parts.map((p) => `${p.name} ${p.s ?? "n/a"}`).join(", "));

  const oiBase = f.oi.daily === OIClassification.UNAVAILABLE ? null : OI_SCORE[side][f.oi.daily] ?? 40;
  const oiBonus = f.oi.intradayConfirmed && f.oi.intraday === (side === "BUY" ? OIClassification.LONG_BUILDUP : OIClassification.SHORT_BUILDUP) ? 10 : 0;
  add("oiBuildup", oiBase === null ? null : oiBase + oiBonus, `daily ${f.oi.daily}, intraday ${f.oi.intraday}${f.oi.intradayConfirmed ? " (persisting)" : ""}`);

  if (!isNum(e.rsi) && !isNum(e.macdHistogram) && !isNum(e.roc)) add("momentum", null, "no momentum inputs");
  else {
    let m = 0;
    if (isNum(e.rsi)) {
      const r = side === "BUY" ? e.rsi : 100 - e.rsi;
      m += r >= 55 && r <= 75 ? 40 : r >= 50 && r < 55 ? 20 : r > 75 ? 10 : 0;
    }
    if (isNum(e.macdHistogram) && d * e.macdHistogram > 0) m += 30;
    if (isNum(e.roc) && d * e.roc > 0) m += 30;
    add("momentum", m, `RSI ${e.rsi?.toFixed(1) ?? "n/a"}, MACD hist ${e.macdHistogram?.toFixed(3) ?? "n/a"}, ROC ${e.roc?.toFixed(2) ?? "n/a"}`);
  }

  add("volume", isNum(e.rvol) ? (e.rvol >= 2 ? 100 : e.rvol >= 1.5 ? 80 : e.rvol >= 1.2 ? 60 : e.rvol >= 1 ? 40 : 20) : null, isNum(e.rvol) ? `RVOL ${e.rvol.toFixed(2)}` : "no volume data (index spot)");

  if (!isNum(e.atr) || e.atr <= 0) add("structure", null, "no ATR");
  else if (f.zones.length === 0 && f.entryBars.length < 60) add("structure", null, "insufficient historical bars for price structure");
  else {
    const z = side === "BUY" ? nearestAbove(f.zones, e.close) : nearestBelow(f.zones, e.close);
    const room = z ? Math.abs(z.price - e.close) / e.atr : null;
    add("structure", room === null ? 70 : room >= 3 ? 100 : room >= 2 ? 75 : room >= 1.5 ? 55 : room >= 1 ? 35 : 10, room === null ? "no opposing zone in the lookback" : `${room.toFixed(1)} ATR to ${side === "BUY" ? "resistance" : "support"} ${z!.price.toFixed(2)}`);
  }

  add("regime", regimeScore(f, side, family), `${f.directionalRegime} / ${f.volatilityRegime} for ${family}`);

  const fv = f.quote.fairValueDeviationPct;
  add("basis", isNum(fv) ? (Math.abs(fv) <= 0.5 ? 70 : Math.abs(fv) <= 1 ? 50 : 30) : null, isNum(fv) ? `fair-value deviation ${fv.toFixed(2)}% (direction-neutral sanity check)` : "no basis");

  const sp = f.quote.spreadPct;
  add("liquidity", isNum(sp) ? (sp <= 0.02 ? 100 : sp <= 0.05 ? 70 : sp <= 0.1 ? 30 : 0) : null, isNum(sp) ? `spread ${sp.toFixed(3)}%` : "no two-sided book");

  const sec = f.sector;
  if (!sec) add("sector", null, "no live sector read for this underlying");
  else {
    const agrees = (side === "BUY" && sec.direction === "UP") || (side === "SELL" && sec.direction === "DOWN");
    const against = (side === "BUY" && sec.direction === "DOWN") || (side === "SELL" && sec.direction === "UP");
    add("sector", agrees ? 90 : against ? 10 : 50, `${sec.name} ${sec.direction}: median ${sec.medianChangePercent}% today, ${(sec.breadth * 100).toFixed(0)}% of peers up`);
  }

  add("event", f.event.available ? (f.event.blockingEvent ? 0 : 100) : null, f.event.available ? (f.event.blockingEvent ?? "no high-impact event in the window") : "event calendar unavailable");

  const total = out.reduce((sum, x) => sum + x.contribution, 0);
  const maxAchievable = out.reduce((sum, x) => sum + (x.score === null ? 0 : x.weight), 0);
  const renormalize = cfg.scoringPolicy.missingComponents === "RENORMALIZE";
  return {
    side,
    total,
    maxAchievable,
    score: renormalize ? (maxAchievable > 0 ? (100 * total) / maxAchievable : 0) : total,
    factors: out,
    supporting: out.filter((x) => x.score !== null && x.score >= 60).map((x) => `${x.factor}: ${x.detail}`),
    contradictory: out.filter((x) => x.score !== null && x.score <= 40).map((x) => `${x.factor}: ${x.detail}`),
    missing: out.filter((x) => x.score === null).map((x) => `${x.factor}: ${x.detail}`),
  };
}

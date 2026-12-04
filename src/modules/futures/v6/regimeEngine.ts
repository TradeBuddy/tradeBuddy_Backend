import type { Bar } from "../types/futures.types.js";
import { ema, slope } from "../indicators/series.js";
import { dmi } from "../indicators/trend.js";
import { atr, bollinger, percentileRank } from "../indicators/volatility.js";

/**
 * Futures Radar V6 regime engine (pure). Classifies one level - the overall index, a sector, or an instrument - from
 * DAILY bars that closed before the signal (the caller passes only those: no look-ahead). Every label carries its
 * reasons and the metrics behind it.
 *
 * Order (first match wins):
 *   UNKNOWN                 fewer than 60 daily bars
 *   EVENT_DRIVEN            a high-impact event affecting this market on the signal day (caller supplies the flag)
 *   STRONG_BULLISH          close > EMA20 > EMA50 (> EMA200 when available), EMA20 rising, +DI > -DI, ADX >= 25
 *   STRONG_BEARISH          the mirror
 *   MODERATE_BULLISH        close > EMA50, EMA20 rising, +DI > -DI, ADX >= 18
 *   MODERATE_BEARISH        the mirror
 *   VOLATILITY_EXPANSION    no trend; ATR percentile >= 80 and Bollinger width percentile >= 70 (or India VIX percentile >= 90 for the index)
 *   VOLATILITY_COMPRESSION  no trend; Bollinger width percentile <= 20 and ATR percentile <= 35
 *   CHOPPY                  no trend; ADX < 18 and price crossed EMA20 4+ times in the last 20 bars
 *   SIDEWAYS                anything else
 * Breadth (index) and relative strength (instrument) never create a trend on their own; a STRONG trend that breadth or
 * relative strength contradicts is reported as MODERATE, with the reason.
 */

export type V6Regime =
  | "STRONG_BULLISH" | "MODERATE_BULLISH" | "STRONG_BEARISH" | "MODERATE_BEARISH" | "SIDEWAYS" | "CHOPPY"
  | "VOLATILITY_EXPANSION" | "VOLATILITY_COMPRESSION" | "EVENT_DRIVEN" | "UNKNOWN";

export interface RegimeContext {
  /** High-impact event on the signal day for this market. */
  event?: string | null;
  /** % of the stock universe closing above its EMA50 at the previous close (index level). */
  breadthPct?: number | null;
  /** Instrument 20-day return minus the index 20-day return (%), at the previous close. */
  relativeStrengthPct?: number | null;
  /** India VIX at the previous close and its 1-year percentile (index level). */
  vix?: { value: number; percentile: number | null } | null;
}

export interface RegimeMetrics {
  close: number | null; ema20: number | null; ema50: number | null; ema200: number | null; ema20SlopePct: number | null;
  adx: number | null; plusDi: number | null; minusDi: number | null; atrPercentile: number | null; bbWidthPercentile: number | null;
  ema20Crosses20: number | null; structure: "HIGHER_HIGHS_LOWS" | "LOWER_HIGHS_LOWS" | "MIXED" | null; relativeVolume: number | null;
  breadthPct: number | null; relativeStrengthPct: number | null; vix: number | null; vixPercentile: number | null;
}

export interface RegimeRead { regime: V6Regime; reasons: string[]; metrics: RegimeMetrics }

const last = <T>(a: T[]): T | null => (a.length ? a[a.length - 1] : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const r2 = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);

function structureOf(bars: Bar[]): RegimeMetrics["structure"] {
  if (bars.length < 20) return null;
  const a = bars.slice(-20, -10), b = bars.slice(-10);
  const hiA = Math.max(...a.map((x) => x.high)), hiB = Math.max(...b.map((x) => x.high));
  const loA = Math.min(...a.map((x) => x.low)), loB = Math.min(...b.map((x) => x.low));
  if (hiB > hiA && loB > loA) return "HIGHER_HIGHS_LOWS";
  if (hiB < hiA && loB < loA) return "LOWER_HIGHS_LOWS";
  return "MIXED";
}

export function classifyRegime(bars: Bar[], ctx: RegimeContext = {}): RegimeRead {
  const closes = bars.map((b) => b.close);
  const e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
  const d = bars.length >= 30 ? dmi(bars, 14) : null;
  const atrS = bars.length >= 30 ? atr(bars, 14) : [];
  const bb = bars.length >= 30 ? bollinger(closes, 20, 2) : null;
  const n = bars.length;
  let crosses: number | null = null;
  if (n >= 21) {
    crosses = 0;
    for (let i = n - 20; i < n; i++) {
      const p = e20[i - 1], c = e20[i];
      if (num(p) === null || num(c) === null) continue;
      if (Math.sign(closes[i - 1] - (p as number)) !== Math.sign(closes[i] - (c as number))) crosses++;
    }
  }
  const vols = bars.map((b) => b.volume ?? 0);
  const avgVol = n >= 21 ? vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20 : 0;
  const close = last(closes), ema20v = num(last(e20)), ema50v = num(last(e50)), ema200v = n >= 200 ? num(last(e200)) : null;
  const slopeV = num(last(slope(e20, 5)));
  const m: RegimeMetrics = {
    close, ema20: r2(ema20v), ema50: r2(ema50v), ema200: r2(ema200v), ema20SlopePct: slopeV !== null && ema20v ? r2((100 * slopeV) / ema20v) : null,
    adx: r2(d ? num(last(d.adx)) : null), plusDi: r2(d ? num(last(d.plusDi)) : null), minusDi: r2(d ? num(last(d.minusDi)) : null),
    atrPercentile: r2(atrS.length ? num(last(percentileRank(atrS, Math.min(250, Math.max(20, n - 15))))) : null),
    bbWidthPercentile: r2(bb ? num(last(percentileRank(bb.bandwidth, Math.min(120, Math.max(20, n - 21))))) : null),
    ema20Crosses20: crosses, structure: structureOf(bars), relativeVolume: avgVol > 0 ? r2((vols[n - 1] ?? 0) / avgVol) : null,
    breadthPct: r2(ctx.breadthPct ?? null), relativeStrengthPct: r2(ctx.relativeStrengthPct ?? null), vix: r2(ctx.vix?.value ?? null), vixPercentile: r2(ctx.vix?.percentile ?? null),
  };
  const reasons: string[] = [];
  if (n < 60 || close === null || ema20v === null || ema50v === null || m.adx === null) return { regime: "UNKNOWN", reasons: [`only ${n} daily bars (needs 60)`], metrics: m };
  if (ctx.event) return { regime: "EVENT_DRIVEN", reasons: [`high-impact event: ${ctx.event}`], metrics: m };

  const up = (m.plusDi ?? 0) > (m.minusDi ?? 0), rising = (slopeV ?? 0) > 0, falling = (slopeV ?? 0) < 0, adx = m.adx;
  const bullAligned = close > ema20v && ema20v > ema50v && (ema200v === null || ema50v > ema200v);
  const bearAligned = close < ema20v && ema20v < ema50v && (ema200v === null || ema50v < ema200v);
  const contradicts = (bull: boolean) =>
    (m.breadthPct !== null && (bull ? m.breadthPct < 40 : m.breadthPct > 60)) || (m.relativeStrengthPct !== null && (bull ? m.relativeStrengthPct < -3 : m.relativeStrengthPct > 3));
  const trendReason = `close ${close.toFixed(2)}, EMA20 ${ema20v.toFixed(2)}, EMA50 ${ema50v.toFixed(2)}${ema200v !== null ? `, EMA200 ${ema200v.toFixed(2)}` : ""}; EMA20 slope ${m.ema20SlopePct}%/bar; ADX ${adx}; +DI ${m.plusDi} / -DI ${m.minusDi}`;

  if (bullAligned && rising && up && adx >= 25) {
    if (contradicts(true)) return { regime: "MODERATE_BULLISH", reasons: [trendReason, `strong trend, but ${m.breadthPct !== null && m.breadthPct < 40 ? `breadth only ${m.breadthPct}%` : `relative strength ${m.relativeStrengthPct}%`} - reported as moderate`], metrics: m };
    return { regime: "STRONG_BULLISH", reasons: [trendReason, `structure ${m.structure}`], metrics: m };
  }
  if (bearAligned && falling && !up && adx >= 25) {
    if (contradicts(false)) return { regime: "MODERATE_BEARISH", reasons: [trendReason, "strong downtrend contradicted by breadth / relative strength - reported as moderate"], metrics: m };
    return { regime: "STRONG_BEARISH", reasons: [trendReason, `structure ${m.structure}`], metrics: m };
  }
  if (close > ema50v && rising && up && adx >= 18) return { regime: "MODERATE_BULLISH", reasons: [trendReason], metrics: m };
  if (close < ema50v && falling && !up && adx >= 18) return { regime: "MODERATE_BEARISH", reasons: [trendReason], metrics: m };

  reasons.push(`no trend: ${trendReason}`);
  const vixHigh = m.vixPercentile !== null && m.vixPercentile >= 90;
  if (((m.atrPercentile ?? 0) >= 80 && (m.bbWidthPercentile ?? 0) >= 70) || vixHigh)
    return { regime: "VOLATILITY_EXPANSION", reasons: [...reasons, `ATR percentile ${m.atrPercentile}, Bollinger width percentile ${m.bbWidthPercentile}${vixHigh ? `, India VIX percentile ${m.vixPercentile}` : ""}`], metrics: m };
  if (m.bbWidthPercentile !== null && m.bbWidthPercentile <= 20 && (m.atrPercentile ?? 100) <= 35)
    return { regime: "VOLATILITY_COMPRESSION", reasons: [...reasons, `Bollinger width percentile ${m.bbWidthPercentile}, ATR percentile ${m.atrPercentile}`], metrics: m };
  if (adx < 18 && (crosses ?? 0) >= 4) return { regime: "CHOPPY", reasons: [...reasons, `price crossed EMA20 ${crosses} times in 20 bars`], metrics: m };
  return { regime: "SIDEWAYS", reasons, metrics: m };
}

/** Sector regime = the most common member regime (UNKNOWN ignored); ties and no majority -> SIDEWAYS. */
export function sectorRegime(members: Array<{ symbol: string; regime: V6Regime }>): { regime: V6Regime; reasons: string[] } {
  const known = members.filter((m) => m.regime !== "UNKNOWN");
  if (known.length < 2) return { regime: "UNKNOWN", reasons: [`only ${known.length} member(s) with a regime`] };
  const bull = known.filter((m) => m.regime === "STRONG_BULLISH" || m.regime === "MODERATE_BULLISH").length;
  const bear = known.filter((m) => m.regime === "STRONG_BEARISH" || m.regime === "MODERATE_BEARISH").length;
  const counts = new Map<V6Regime, number>();
  for (const m of known) counts.set(m.regime, (counts.get(m.regime) ?? 0) + 1);
  const [top, topN] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const reasons = [`${known.length} members: ${[...counts.entries()].map(([k, v]) => `${k} ${v}`).join(", ")}`];
  if (bull > known.length / 2) return { regime: bull === known.filter((m) => m.regime === "STRONG_BULLISH").length ? "STRONG_BULLISH" : "MODERATE_BULLISH", reasons: [...reasons, `${bull}/${known.length} bullish`] };
  if (bear > known.length / 2) return { regime: bear === known.filter((m) => m.regime === "STRONG_BEARISH").length ? "STRONG_BEARISH" : "MODERATE_BEARISH", reasons: [...reasons, `${bear}/${known.length} bearish`] };
  if (topN > known.length / 2) return { regime: top, reasons };
  return { regime: "SIDEWAYS", reasons: [...reasons, "no majority"] };
}

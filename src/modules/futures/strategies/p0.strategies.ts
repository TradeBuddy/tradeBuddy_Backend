import { isNum } from "../calculations/core.js";
import { nearestAbove, nearestBelow } from "../calculations/structure.js";
import { OIClassification } from "../types/futures.types.js";
import type { Condition, Features, Side, StrategyPlugin } from "./types.js";

/**
 * Part C P0 strategies FUT-01 ... FUT-06 (version 1). Thresholds are the spec's initial research hypotheses.
 * Strategies read spot-chart structure; levels they return are in SPOT terms.
 */

const fmt = (v: number | null | undefined, d = 2) => (isNum(v) ? v.toFixed(d) : "n/a");
const sign = (side: Side) => (side === "BUY" ? 1 : -1);
const cond = (name: string, passed: boolean | null, detail: string, required = true, allowedWhenUnavailable = false): Condition => ({ name, passed, detail, required, allowedWhenUnavailable });
const bool = (value: boolean | null | undefined): boolean | null => (value === null || value === undefined ? null : value);

const HOLD = { INTRADAY: "Same session", SWING: "Short swing (~7 market hrs EXIT-06; max 2-10 sessions)", POSITIONAL: "2-6 weeks (T1 exit EXIT-02)" };

function rvolCondition(f: Features, minimum: number, required = true): Condition {
  const r = f.entry.rvol;
  return cond(`Relative volume >= ${minimum}`, r === null ? null : r >= minimum, r === null ? "No volume data for this instrument (index spot)" : `RVOL ${fmt(r)}`, required, true);
}

/** Room to the nearest opposing zone, in ATR. Null zone = nothing in the lookback (open room). */
function roomAtr(f: Features, side: Side): { atr: number | null; level: number | null } {
  const close = f.entry.close;
  const z = side === "BUY" ? nearestAbove(f.zones, close) : nearestBelow(f.zones, close);
  if (!z || !isNum(f.entry.atr) || f.entry.atr <= 0) return { atr: null, level: z?.price ?? null };
  return { atr: Math.abs(z.price - close) / f.entry.atr, level: z.price };
}

function trendsAgree(f: Features, side: Side): Condition {
  const d = sign(side);
  const p = f.trend.primary;
  const c = f.trend.confirmation;
  const ok = p.available && c.available ? p.direction === d && c.direction === d : null;
  return cond("Primary and confirmation trends agree", ok, `primary ${p.available ? p.direction : "n/a"}, confirmation ${c.available ? c.direction : "n/a"}`);
}

function swingStop(f: Features, side: Side): number | null {
  return side === "BUY" ? f.entry.lastSwingLow : f.entry.lastSwingHigh;
}

const wantedBuildup = (side: Side) => (side === "BUY" ? OIClassification.LONG_BUILDUP : OIClassification.SHORT_BUILDUP);
const opposingBuildup = (side: Side) => (side === "BUY" ? OIClassification.SHORT_BUILDUP : OIClassification.LONG_BUILDUP);

export const FUT01: StrategyPlugin = {
  id: "FUT-01", version: 1, name: "Trend Following", family: "TREND", priority: "P0",
  profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  evaluate(f, side) {
    const d = sign(side);
    const e = f.entry;
    const t = f.trend.entry;
    const rsiOk = isNum(e.rsi) ? (side === "BUY" ? e.rsi >= 55 && e.rsi <= 75 : e.rsi >= 25 && e.rsi <= 45) : null;
    const room = roomAtr(f, side);
    return {
      structuralStop: swingStop(f, side),
      conditions: [
        trendsAgree(f, side),
        cond("EMA21 vs EMA50", isNum(t.ema21) && isNum(t.ema50) ? d * (t.ema21 - t.ema50) > 0 : null, `EMA21 ${fmt(t.ema21)} / EMA50 ${fmt(t.ema50)}`),
        cond("Price vs EMA21", isNum(t.ema21) ? d * (e.close - t.ema21) > 0 : null, `close ${fmt(e.close)}`),
        cond("EMA21 slope", isNum(t.ema21Slope) ? d * t.ema21Slope > 0 : null, `slope ${fmt(t.ema21Slope, 3)}/bar`),
        cond("ADX >= 20", isNum(t.adx) ? t.adx >= 20 : null, `ADX ${fmt(t.adx, 1)}`),
        cond("DMI direction", isNum(t.plusDi) && isNum(t.minusDi) ? d * (t.plusDi - t.minusDi) > 0 : null, `+DI ${fmt(t.plusDi, 1)} / -DI ${fmt(t.minusDi, 1)}`),
        cond(side === "BUY" ? "RSI 55-75" : "RSI 25-45", rsiOk, `RSI ${fmt(e.rsi, 1)}`),
        cond("MACD histogram", isNum(e.macdHistogram) ? d * e.macdHistogram > 0 : null, `hist ${fmt(e.macdHistogram, 3)}`),
        rvolCondition(f, 1.0, false),
        cond(`${side === "BUY" ? "Long" : "Short"} buildup`, f.oi.daily === OIClassification.UNAVAILABLE ? null : f.oi.daily === wantedBuildup(side), `daily ${f.oi.daily}`, false),
        cond(`Room to ${side === "BUY" ? "resistance" : "support"} >= 1.5 ATR`, room.atr === null ? true : room.atr >= 1.5, room.atr === null ? "No zone within the lookback" : `${fmt(room.atr, 1)} ATR to ${fmt(room.level)}`),
      ],
    };
  },
};

export const FUT02: StrategyPlugin = {
  id: "FUT-02", version: 1, name: "OI Buildup", family: "OI", priority: "P0",
  profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  evaluate(f, side) {
    const d = sign(side);
    const o = f.oi;
    const conditions: Condition[] = [
      cond("Meaningful price move today (>= 0.15%)", isNum(o.futuresChangePct) ? d * o.futuresChangePct >= 0.15 : null, `futures ${fmt(o.futuresChangePct)}%`),
      cond("OI up >= 0.5% vs previous day", isNum(o.oiChangePct) ? o.oiChangePct >= 0.5 : null, `OI ${fmt(o.oiChangePct)}%`),
      cond(`Daily ${side === "BUY" ? "long" : "short"} buildup`, o.daily === OIClassification.UNAVAILABLE ? null : o.daily === wantedBuildup(side), `daily ${o.daily}`),
      cond("Buildup persisted (3+ distinct OI observations)", o.intraday === OIClassification.UNAVAILABLE ? null : o.intradayConfirmed && o.intraday === wantedBuildup(side), `intraday ${o.intraday}${o.intradayConfirmed ? " (confirmed)" : ""}`, false),
      rvolCondition(f, 1.0),
      cond("Trend not against it", f.trend.confirmation.available ? f.trend.confirmation.direction !== -d : null, `confirmation ${f.trend.confirmation.direction}`),
    ];
    if (f.profile === "INTRADAY" && isNum(f.entry.vwap)) conditions.push(cond(`Price ${side === "BUY" ? "above" : "below"} VWAP`, d * (f.entry.close - f.entry.vwap) > 0, `VWAP ${fmt(f.entry.vwap)}`));
    return { structuralStop: swingStop(f, side), conditions };
  },
};

export const FUT03: StrategyPlugin = {
  id: "FUT-03", version: 1, name: "Trend Pullback", family: "PULLBACK", priority: "P0",
  profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  evaluate(f, side) {
    const e = f.entry;
    const atr = e.atr;
    const recent = f.entryBars.slice(-3);
    const touch = side === "BUY" ? Math.min(...recent.map((b) => b.low)) : Math.max(...recent.map((b) => b.high));
    const dist = isNum(atr) && atr > 0 ? Math.min(...[e.ema21, e.ema50].filter(isNum).map((m) => Math.abs(touch - m) / atr)) : null;
    const rsiOk = isNum(e.rsi) ? (side === "BUY" ? e.rsi >= 40 && e.rsi <= 58 : e.rsi >= 42 && e.rsi <= 60) : null;
    const recovered = side === "BUY" ? (isNum(e.prevHigh) ? e.close > e.prevHigh : null) : (isNum(e.prevLow) ? e.close < e.prevLow : null);
    const pullbackLow = side === "BUY" ? Math.min(...f.entryBars.slice(-5).map((b) => b.low)) : Math.max(...f.entryBars.slice(-5).map((b) => b.high));
    return {
      structuralStop: Number.isFinite(pullbackLow) ? pullbackLow : null,
      conditions: [
        trendsAgree(f, side),
        cond("Pulled back to EMA21/EMA50 (within 0.5 ATR)", dist === null || !Number.isFinite(dist) ? null : dist <= 0.5, `${fmt(dist)} ATR from the nearer EMA`),
        cond(side === "BUY" ? "RSI 40-58" : "RSI 42-60", rsiOk, `RSI ${fmt(e.rsi, 1)}`),
        cond(side === "BUY" ? "Recovery: close above previous high" : "Rejection: close below previous low", recovered, `close ${fmt(e.close)}`),
        cond("Lighter volume on the pullback", e.recentVolumeRatio === null ? null : e.recentVolumeRatio < 1, e.recentVolumeRatio === null ? "No volume data for this instrument" : `last-3 / 20-bar volume ${fmt(e.recentVolumeRatio)}`, true, true),
        cond(`No ${side === "BUY" ? "short" : "long"} buildup against it`, f.oi.daily === OIClassification.UNAVAILABLE ? null : f.oi.daily !== opposingBuildup(side), `daily ${f.oi.daily}`, true, true),
      ],
    };
  },
};

function breakout(f: Features, side: Side) {
  const e = f.entry;
  const atr = e.atr;
  const c = f.consolidation;
  const level = c ? (side === "BUY" ? c.high : c.low) : null;
  const touches = c ? (side === "BUY" ? c.highTouches : c.lowTouches) : 0;
  const d = sign(side);
  const broke = isNum(level) && isNum(atr) ? d * (e.close - (level + d * 0.2 * atr)) > 0 : null;
  const room = roomAtr(f, side);
  const momentum = isNum(e.macdHistogram) || isNum(e.roc) ? d * (e.macdHistogram ?? 0) > 0 || d * (e.roc ?? 0) > 0 : null;
  return {
    structuralStop: isNum(level) && isNum(atr) ? level - d * 0.5 * atr : null,
    conditions: [
      cond("Consolidation of 10+ completed bars", c !== null, c ? `${c.bars} bars, range ${fmt(c.low)}-${fmt(c.high)}` : "No consolidation before the last bar"),
      cond(`Confirmed ${side === "BUY" ? "resistance" : "support"} (2+ touches)`, c ? touches >= 2 : null, `${touches} touches`),
      cond(`Close ${side === "BUY" ? "above resistance + 0.2 ATR" : "below support - 0.2 ATR"}`, broke, `close ${fmt(e.close)} vs ${fmt(level)}`),
      rvolCondition(f, 1.2),
      cond(`${side === "BUY" ? "Positive" : "Negative"} momentum`, momentum, `MACD hist ${fmt(e.macdHistogram, 3)}, ROC ${fmt(e.roc)}`),
      cond("Higher timeframe not against it", f.trend.primary.available ? f.trend.primary.direction !== -d : null, `primary ${f.trend.primary.direction}`),
      cond("Target distance >= 1 ATR", room.atr === null ? true : room.atr >= 1, room.atr === null ? "No zone beyond" : `${fmt(room.atr, 1)} ATR`),
      cond(`OI supports (${side === "BUY" ? "long" : "short"} buildup)`, f.oi.daily === OIClassification.UNAVAILABLE ? null : f.oi.daily === wantedBuildup(side), `daily ${f.oi.daily}`, false),
    ],
  };
}

export const FUT04: StrategyPlugin = {
  id: "FUT-04", version: 1, name: "Resistance Breakout", family: "BREAKOUT", priority: "P0",
  profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY"], holdingPeriod: HOLD,
  evaluate: (f, side) => (side === "BUY" ? breakout(f, side) : null),
};

export const FUT05: StrategyPlugin = {
  id: "FUT-05", version: 1, name: "Support Breakdown", family: "BREAKOUT", priority: "P0",
  profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["SELL"], holdingPeriod: HOLD,
  evaluate: (f, side) => (side === "SELL" ? breakout(f, side) : null),
};

export const FUT06: StrategyPlugin = {
  id: "FUT-06", version: 1, name: "VWAP Continuation", family: "VWAP", priority: "P0",
  profiles: ["INTRADAY"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  evaluate(f, side) {
    const e = f.entry;
    if (f.profile !== "INTRADAY" || !isNum(e.vwap)) return null; // needs session VWAP (no volume on index spot)
    const d = sign(side);
    const atr = e.atr ?? 0;
    const recent = f.entryBars.slice(-3);
    const touched = side === "BUY" ? recent.some((b) => b.low <= e.vwap! + 0.1 * atr) : recent.some((b) => b.high >= e.vwap! - 0.1 * atr);
    return {
      structuralStop: e.vwap - d * 0.5 * atr,
      conditions: [
        cond(`Price ${side === "BUY" ? "above" : "below"} VWAP`, d * (e.close - e.vwap) > 0, `close ${fmt(e.close)} / VWAP ${fmt(e.vwap)}`),
        cond("VWAP slope", isNum(e.vwapSlope) ? d * e.vwapSlope > 0 : null, `slope ${fmt(e.vwapSlope, 3)}/bar`),
        cond(`Pullback to VWAP and ${side === "BUY" ? "bullish" : "bearish"} rejection`, touched && d * (e.close - e.vwap) > 0, touched ? "touched within 3 bars" : "no VWAP test in 3 bars"),
        cond(side === "BUY" ? "RSI > 50" : "RSI < 50", isNum(e.rsi) ? d * (e.rsi - 50) > 0 : null, `RSI ${fmt(e.rsi, 1)}`),
        cond("Volume confirmation (RVOL >= 0.8)", bool(isNum(e.rvol) ? e.rvol >= 0.8 : null), `RVOL ${fmt(e.rvol)}`),
      ],
    };
  },
};

export const P0_STRATEGIES: StrategyPlugin[] = [FUT01, FUT02, FUT03, FUT04, FUT05, FUT06];

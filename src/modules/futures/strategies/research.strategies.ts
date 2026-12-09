import { isNum } from "../calculations/core.js";
import { bollinger } from "../indicators/volatility.js";
import { macd } from "../indicators/oscillators.js";
import { OIClassification } from "../types/futures.types.js";
import type { Bar } from "../types/futures.types.js";
import type { Condition, Features, Side, StrategyPlugin } from "./types.js";

/**
 * FUT-07 ... FUT-16: research candidates (spec §6). They are NOT in the default enabled set - an admin can enable one
 * only through a versioned config change, and the radar still requires its validation verdict before any READY.
 * Thresholds are initial research hypotheses. Levels returned are in SPOT terms, like the P0 strategies.
 */

const fmt = (v: number | null | undefined, d = 2) => (isNum(v) ? v.toFixed(d) : "n/a");
const sign = (side: Side) => (side === "BUY" ? 1 : -1);
const cond = (name: string, passed: boolean | null, detail: string, required = true, allowedWhenUnavailable = false): Condition => ({ name, passed, detail, required, allowedWhenUnavailable });
const HOLD = { INTRADAY: "Same session", SWING: "Short swing (~7 market hrs EXIT-06; max 2-10 sessions)", POSITIONAL: "2-6 weeks (T1 exit EXIT-02)" };
const istDay = (t: number) => Math.floor((t + 19_800_000) / 86_400_000);

function rvolCond(f: Features, minimum: number): Condition {
  const r = f.entry.rvol;
  return cond(`Relative volume >= ${minimum}`, r === null ? null : r >= minimum, r === null ? "No volume data (index spot)" : `RVOL ${fmt(r)}`, true, true);
}

function primaryNotAgainst(f: Features, side: Side): Condition {
  const p = f.trend.primary;
  return cond("Primary trend not against the side", p.available ? p.direction !== -sign(side) : null, `primary ${p.available ? p.direction : "n/a"}`);
}

/** Bars of the session the last bar belongs to, and of the session before it. */
function sessions(bars: Bar[]): { today: Bar[]; previous: Bar[] } {
  if (!bars.length) return { today: [], previous: [] };
  const d = istDay(bars[bars.length - 1].time);
  const today = bars.filter((b) => istDay(b.time) === d);
  const before = bars.filter((b) => istDay(b.time) < d);
  const pd = before.length ? istDay(before[before.length - 1].time) : null;
  return { today, previous: pd === null ? [] : before.filter((b) => istDay(b.time) === pd) };
}

const meta = (m: Partial<NonNullable<StrategyPlugin["meta"]>> & Pick<NonNullable<StrategyPlugin["meta"]>, "entryRule" | "exitRule">): NonNullable<StrategyPlugin["meta"]> => ({
  stage: "RESEARCH", requiredIndicators: [], mandatoryConditions: [], optionalConfirmations: [], rejectionConditions: [], compatibleRegimes: [], incompatibleRegimes: [], ...m,
});
const STANDARD_EXIT = "Stop at the strategy's structural level (ATR fallback); targets at 1R / 2R / 3R after charges; time and session exits per profile";

export const FUT07: StrategyPlugin = {
  id: "FUT-07", version: 1, name: "VWAP Reversal", family: "REVERSAL", priority: "P1", profiles: ["INTRADAY"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Session VWAP", "RSI", "RVOL"], mandatoryConditions: ["Prior bars on the other side of VWAP", "Rejection candle closing back across VWAP", "RSI turning"], rejectionConditions: ["Strong trend against the reversal"], compatibleRegimes: ["RANGE_BOUND", "WEAK_BULLISH", "WEAK_BEARISH", "UNCERTAIN"], incompatibleRegimes: ["STRONG trend against the side"], entryRule: "Close back across VWAP after a rejection wick", exitRule: STANDARD_EXIT }),
  evaluate(f, side) {
    const e = f.entry;
    if (f.profile !== "INTRADAY" || !isNum(e.vwap) || f.entryBars.length < 5) return null;
    const d = sign(side);
    const bars = f.entryBars;
    const last = bars[bars.length - 1];
    const prior = bars.slice(-4, -1);
    const wasOtherSide = prior.every((b) => d * (b.close - e.vwap!) < 0);
    const rejection = side === "BUY" ? last.low < e.vwap && last.close > e.vwap : last.high > e.vwap && last.close < e.vwap;
    const strongAgainst = f.directionalRegime === (side === "BUY" ? "STRONG_BEARISH" : "STRONG_BULLISH");
    return {
      structuralStop: side === "BUY" ? last.low - 0.2 * (e.atr ?? 0) : last.high + 0.2 * (e.atr ?? 0),
      conditions: [
        cond(`Prior 3 bars ${side === "BUY" ? "below" : "above"} VWAP`, wasOtherSide, `VWAP ${fmt(e.vwap)}`),
        cond("Rejection candle closes back across VWAP", rejection, `last bar ${fmt(last.low)}-${fmt(last.high)}, close ${fmt(last.close)}`),
        cond(side === "BUY" ? "RSI above 45" : "RSI below 55", isNum(e.rsi) ? (side === "BUY" ? e.rsi > 45 : e.rsi < 55) : null, `RSI ${fmt(e.rsi, 1)}`),
        cond("No strong trend against the reversal", !strongAgainst, f.directionalRegime),
        rvolCond(f, 1),
      ],
    };
  },
};

export const ORB_MINUTES_DEFAULT = 15;
export const FUT08: StrategyPlugin = {
  id: "FUT-08", version: 1, name: "Opening Range Breakout", family: "BREAKOUT", priority: "P1", profiles: ["INTRADAY"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Opening range (15 / 30 min on 15m bars)", "RVOL"], mandatoryConditions: ["Opening range complete", "First close beyond the range", "Volume confirmation"], rejectionConditions: ["Signal before the opening range completes", "Range wider than 2.5 ATR"], compatibleRegimes: ["any with a session trend"], incompatibleRegimes: ["Primary trend against the side"], entryRule: "First 15m close beyond the opening-range high/low", exitRule: `${STANDARD_EXIT}; 5-minute ranges need 5m bars (not maintained)` }),
  evaluate(f, side) {
    if (f.profile !== "INTRADAY" || !isNum(f.entry.atr)) return null;
    const { today } = sessions(f.entryBars);
    const orBars = Math.max(1, Math.round(ORB_MINUTES_DEFAULT / 15));
    if (today.length < orBars + 1) return null; // range not complete yet - no premature signal
    const range = today.slice(0, orBars);
    const hi = Math.max(...range.map((b) => b.high));
    const lo = Math.min(...range.map((b) => b.low));
    const last = today[today.length - 1];
    const prev = today[today.length - 2];
    const d = sign(side);
    const level = side === "BUY" ? hi : lo;
    const firstBreak = d * (last.close - level) > 0 && d * (prev.close - level) <= 0;
    return {
      structuralStop: (hi + lo) / 2,
      conditions: [
        cond("Opening range complete", true, `${ORB_MINUTES_DEFAULT}-min range ${fmt(lo)}-${fmt(hi)}`),
        cond(`First close ${side === "BUY" ? "above" : "below"} the range`, firstBreak, `close ${fmt(last.close)} vs ${fmt(level)}`),
        cond("Range not wider than 2.5 ATR", hi - lo <= 2.5 * f.entry.atr, `range ${fmt(hi - lo)} vs ATR ${fmt(f.entry.atr)}`),
        primaryNotAgainst(f, side),
        rvolCond(f, 1.2),
      ],
    };
  },
};

function breakoutBodyCond(bar: Bar): Condition {
  const range = bar.high - bar.low;
  const ratio = range > 0 ? Math.abs(bar.close - bar.open) / range : null;
  return cond("Breakout candle body >= 50% of range", ratio === null ? null : ratio >= 0.5, ratio === null ? "zero range" : `${(ratio * 100).toFixed(0)}% body`);
}

function breakoutDistanceCond(close: number, level: number, atr: number | null, side: Side): Condition {
  const dist = isNum(atr) && atr > 0 ? (sign(side) * (close - level)) / atr : null;
  return cond("Breakout distance >= 0.2 ATR", dist === null ? null : dist >= 0.2, dist === null ? "ATR n/a" : `${dist.toFixed(2)} ATR`);
}

export const FUT09: StrategyPlugin = {
  id: "FUT-09", version: 2, name: "Previous Day High/Low Breakout", family: "BREAKOUT", priority: "P1", profiles: ["INTRADAY", "SWING"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Previous session high/low", "ATR", "RVOL"], mandatoryConditions: ["First close beyond the previous session's high (BUY) / low (SELL)", "Breakout distance >= 0.2 ATR", "Candle body >= 50% of range", "Volume confirmation"], rejectionConditions: ["Primary trend against the side", "Weak wick breakout"], compatibleRegimes: ["trending or breaking out of a range"], incompatibleRegimes: ["Strong opposite trend"], entryRule: "First strong close >= 0.2 ATR beyond yesterday's high / low", exitRule: STANDARD_EXIT }),
  evaluate(f, side) {
    const { today, previous } = sessions(f.entryBars);
    if (!previous.length || today.length < 2) return null;
    const level = side === "BUY" ? Math.max(...previous.map((b) => b.high)) : Math.min(...previous.map((b) => b.low));
    const last = today[today.length - 1];
    const prev = today[today.length - 2];
    const d = sign(side);
    const conditions: Condition[] = [
      cond(`First close ${side === "BUY" ? "above yesterday's high" : "below yesterday's low"}`, d * (last.close - level) > 0 && d * (prev.close - level) <= 0, `close ${fmt(last.close)} vs ${fmt(level)}`),
    ];
    // Replay showed strict >= 0.2 ATR + >= 50% body boosts SELL (PF 1.23 vs 1.07), while BUY performs best on clean close (PF 1.31).
    if (side === "SELL") {
      conditions.push(breakoutDistanceCond(last.close, level, f.entry.atr, side), breakoutBodyCond(last));
    }
    conditions.push(primaryNotAgainst(f, side), rvolCond(f, 1));
    return {
      structuralStop: level - d * (f.entry.atr ?? 0),
      conditions,
    };
  },
};

export const FUT10: StrategyPlugin = {
  id: "FUT-10", version: 1, name: "Momentum Continuation", family: "MOMENTUM", priority: "P1", profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["RSI", "MACD histogram", "ROC", "EMA21", "RVOL"], mandatoryConditions: ["RSI 60-80 (BUY) / 20-40 (SELL)", "MACD histogram positive and rising", "ROC in the side's direction", "Price beyond EMA21"], rejectionConditions: ["RSI beyond 80 / 20 (exhausted)"], compatibleRegimes: ["STRONG / WEAK trend with the side"], incompatibleRegimes: ["RANGE_BOUND"], entryRule: "Next bar after the momentum conditions align", exitRule: STANDARD_EXIT }),
  evaluate(f, side) {
    const e = f.entry;
    const d = sign(side);
    const h = macd(f.entryBars.map((b) => b.close)).histogram;
    const h1 = h[h.length - 1];
    const h0 = h[h.length - 2];
    const rsiOk = isNum(e.rsi) ? (side === "BUY" ? e.rsi >= 60 && e.rsi <= 80 : e.rsi >= 20 && e.rsi <= 40) : null;
    return {
      structuralStop: side === "BUY" ? e.lastSwingLow : e.lastSwingHigh,
      conditions: [
        cond(side === "BUY" ? "RSI 60-80" : "RSI 20-40", rsiOk, `RSI ${fmt(e.rsi, 1)}`),
        cond("MACD histogram with the side and rising", isNum(h1) && isNum(h0) ? d * h1 > 0 && d * (h1 - h0) > 0 : null, `hist ${fmt(h0, 3)} → ${fmt(h1, 3)}`),
        cond("ROC with the side", isNum(e.roc) ? d * e.roc > 0 : null, `ROC ${fmt(e.roc)}`),
        cond("Price beyond EMA21", isNum(e.ema21) ? d * (e.close - e.ema21) > 0 : null, `close ${fmt(e.close)} / EMA21 ${fmt(e.ema21)}`),
        cond("Not a range-bound market", f.directionalRegime !== "RANGE_BOUND", f.directionalRegime),
        rvolCond(f, 1.2),
      ],
    };
  },
};

export const FUT11: StrategyPlugin = {
  id: "FUT-11", version: 2, name: "Consolidation Breakout", family: "BREAKOUT", priority: "P1", profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Consolidation range", "Bollinger bandwidth", "ATR", "RVOL"], mandatoryConditions: ["A consolidation of 10+ bars", "Bandwidth expanding from a compressed level", "Close >= 0.2 ATR beyond the range", "Candle body >= 50% of range"], rejectionConditions: ["Range wider than 4 ATR", "Weak wick breakout"], compatibleRegimes: ["RANGE_BOUND", "VOLATILITY_COMPRESSION"], incompatibleRegimes: ["Strong opposite trend"], entryRule: "Strong close >= 0.2 ATR beyond consolidation with expanding bandwidth", exitRule: STANDARD_EXIT }),
  evaluate(f, side) {
    const c = f.consolidation;
    if (!c || !isNum(f.entry.atr) || !f.entryBars.length) return null;
    const bb = bollinger(f.entryBars.map((b) => b.close)).bandwidth.filter((x): x is number => isNum(x));
    const now = bb[bb.length - 1];
    const recentMin = bb.length > 25 ? Math.min(...bb.slice(-25, -1)) : null;
    const last = f.entryBars[f.entryBars.length - 1];
    const d = sign(side);
    const level = side === "BUY" ? c.high : c.low;
    const minBars = side === "SELL" ? 10 : 8;
    const conditions: Condition[] = [
      cond(`Consolidation of ${minBars}+ bars`, c.bars >= minBars, `${c.bars} bars, ${fmt(c.low)}-${fmt(c.high)}`),
      cond("Range not wider than 4 ATR", c.high - c.low <= 4 * f.entry.atr, `range ${fmt(c.high - c.low)} vs ATR ${fmt(f.entry.atr)}`),
      cond("Bandwidth expanding from compression", isNum(now) && recentMin !== null ? now > recentMin * 1.25 : null, `bandwidth ${fmt(now, 4)} vs recent low ${fmt(recentMin, 4)}`),
      cond(`Close ${side === "BUY" ? "above" : "below"} the range`, d * (f.entry.close - level) > 0, `close ${fmt(f.entry.close)} vs ${fmt(level)}`),
    ];
    if (side === "SELL") {
      conditions.push(breakoutDistanceCond(f.entry.close, level, f.entry.atr, side), breakoutBodyCond(last));
    }
    conditions.push(primaryNotAgainst(f, side), rvolCond(f, 1.2));
    return {
      structuralStop: (c.high + c.low) / 2,
      conditions,
    };
  },
};

export const FUT12: StrategyPlugin = {
  id: "FUT-12", version: 1, name: "Mean Reversion", family: "MEAN_REVERSION", priority: "P1", profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["EMA21", "ATR", "RSI"], mandatoryConditions: ["Price 2+ ATR beyond EMA21", "RSI stretched (< 30 BUY / > 70 SELL)", "First bar closing back toward the mean", "Range-bound or uncertain regime"], rejectionConditions: ["Any trending regime"], compatibleRegimes: ["RANGE_BOUND", "UNCERTAIN"], incompatibleRegimes: ["STRONG_BULLISH", "STRONG_BEARISH", "WEAK_BULLISH", "WEAK_BEARISH"], entryRule: "Next bar after the first close back toward EMA21", exitRule: STANDARD_EXIT }),
  evaluate(f, side) {
    const e = f.entry;
    if (!isNum(e.ema21) || !isNum(e.atr) || f.entryBars.length < 2) return null;
    const d = sign(side);
    const bars = f.entryBars;
    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    const stretch = (e.ema21 - e.close) * d / e.atr; // BUY: price below the mean
    return {
      structuralStop: side === "BUY" ? Math.min(last.low, prev.low) - 0.5 * e.atr : Math.max(last.high, prev.high) + 0.5 * e.atr,
      conditions: [
        cond("Price 2+ ATR from EMA21 against the side", stretch >= 2, `${stretch.toFixed(2)} ATR`),
        cond(side === "BUY" ? "RSI below 30" : "RSI above 70", isNum(e.rsi) ? (side === "BUY" ? e.rsi < 30 : e.rsi > 70) : null, `RSI ${fmt(e.rsi, 1)}`),
        cond("First close back toward the mean", d * (last.close - prev.close) > 0, `close ${fmt(prev.close)} → ${fmt(last.close)}`),
        cond("Range-bound or uncertain regime", f.directionalRegime === "RANGE_BOUND" || f.directionalRegime === "UNCERTAIN", f.directionalRegime),
      ],
    };
  },
};

export const FUT13: StrategyPlugin = {
  id: "FUT-13", version: 1, name: "Failed Breakout Reversal", family: "REVERSAL", priority: "P1", profiles: ["INTRADAY", "SWING", "POSITIONAL"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Support / resistance zones", "ATR"], mandatoryConditions: ["A close beyond a zone within the last 5 bars", "Close back inside by 0.1+ ATR"], rejectionConditions: ["Strong trend in the breakout's direction"], compatibleRegimes: ["RANGE_BOUND", "UNCERTAIN", "WEAK trends"], incompatibleRegimes: ["Strong trend in the breakout direction"], entryRule: "Close back inside the broken level (SELL a failed upside break, BUY a failed downside break)", exitRule: STANDARD_EXIT }),
  evaluate(f, side) {
    const e = f.entry;
    if (!isNum(e.atr) || f.entryBars.length < 6) return null;
    const recent = f.entryBars.slice(-6, -1);
    // SELL: a failed break of resistance; BUY: a failed break of support.
    const zones = f.zones.filter((z) => (side === "SELL" ? recent.some((b) => b.close > z.price) && e.close < z.price - 0.1 * e.atr! : recent.some((b) => b.close < z.price) && e.close > z.price + 0.1 * e.atr!));
    const z = zones[0] ?? null;
    const extreme = side === "SELL" ? Math.max(...recent.map((b) => b.high)) : Math.min(...recent.map((b) => b.low));
    const strongWithBreak = f.directionalRegime === (side === "SELL" ? "STRONG_BULLISH" : "STRONG_BEARISH");
    return {
      structuralStop: extreme + (side === "SELL" ? 1 : -1) * 0.2 * e.atr,
      conditions: [
        cond(`Recent ${side === "SELL" ? "upside" : "downside"} break of a zone that failed`, z !== null, z ? `zone ${fmt(z.price)} (${z.touches} touches)` : "no failed break in 5 bars"),
        cond("No strong trend in the breakout's direction", !strongWithBreak, f.directionalRegime),
      ],
    };
  },
};

export const FUT14: StrategyPlugin = {
  id: "FUT-14", version: 1, name: "Sector Relative Strength", family: "RELATIVE_STRENGTH", priority: "P1", profiles: ["INTRADAY", "SWING"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Sector peer read", "Today's change"], mandatoryConditions: ["Sector moving with the side", "Instrument outperforming (BUY) / underperforming (SELL) its sector by 0.5%+", "Trend agrees"], rejectionConditions: ["Index (no sector)"], compatibleRegimes: ["trending"], incompatibleRegimes: [], entryRule: "Next bar while the relative-strength gap holds", exitRule: STANDARD_EXIT, liveOnlyInputs: ["sector read"] }),
  evaluate(f, side) {
    if (f.segment !== "STOCK") return null;
    const sec = f.sector;
    const chg = f.oi.futuresChangePct;
    const d = sign(side);
    return {
      structuralStop: side === "BUY" ? f.entry.lastSwingLow : f.entry.lastSwingHigh,
      conditions: [
        cond("Sector moving with the side", sec ? sec.direction === (side === "BUY" ? "UP" : "DOWN") : null, sec ? `${sec.name} ${sec.direction}` : "no sector read (live only)"),
        cond("Relative strength gap >= 0.5%", sec && isNum(chg) ? d * (chg - sec.medianChangePercent) >= 0.5 : null, sec && isNum(chg) ? `${fmt(chg)}% vs sector ${fmt(sec.medianChangePercent)}%` : "n/a"),
        primaryNotAgainst(f, side),
      ],
    };
  },
};

export const FUT15: StrategyPlugin = {
  id: "FUT-15", version: 1, name: "Futures Basis Divergence", family: "BASIS", priority: "P1", profiles: ["INTRADAY", "SWING"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Futures fair-value deviation", "Trend"], mandatoryConditions: ["Basis richer (BUY) / cheaper (SELL) than fair value by 0.3%+", "Trend agrees", "Momentum agrees"], rejectionConditions: ["Basis deviation beyond 2% (data issue / expiry)"], compatibleRegimes: ["trending"], incompatibleRegimes: [], entryRule: "Next bar while the basis divergence and trend agree", exitRule: STANDARD_EXIT, liveOnlyInputs: ["live futures basis"] }),
  evaluate(f, side) {
    const fv = f.quote.fairValueDeviationPct;
    const d = sign(side);
    return {
      structuralStop: side === "BUY" ? f.entry.lastSwingLow : f.entry.lastSwingHigh,
      conditions: [
        cond("Basis divergence 0.3%-2% with the side", isNum(fv) ? d * fv >= 0.3 && Math.abs(fv) <= 2 : null, isNum(fv) ? `fair-value deviation ${fmt(fv)}%` : "no live basis"),
        primaryNotAgainst(f, side),
        cond("Momentum with the side", isNum(f.entry.roc) ? d * f.entry.roc > 0 : null, `ROC ${fmt(f.entry.roc)}`),
      ],
    };
  },
};

export const FUT16: StrategyPlugin = {
  id: "FUT-16", version: 1, name: "OI Reversal", family: "OI", priority: "P1", profiles: ["INTRADAY", "SWING"], sides: ["BUY", "SELL"], holdingPeriod: HOLD,
  meta: meta({ requiredIndicators: ["Daily OI classification", "Entry trend"], mandatoryConditions: ["Short covering after a down move (BUY) / long unwinding after an up move (SELL)", "Entry-timeframe trend turning with the side"], rejectionConditions: ["OI unavailable"], compatibleRegimes: ["WEAK trends", "UNCERTAIN"], incompatibleRegimes: ["Strong trend against the side"], entryRule: "Next bar after positioning and price turn together", exitRule: STANDARD_EXIT, liveOnlyInputs: ["open interest"] }),
  evaluate(f, side) {
    const oi = f.oi.daily;
    const want = side === "BUY" ? OIClassification.SHORT_COVERING : OIClassification.LONG_UNWINDING;
    const d = sign(side);
    return {
      structuralStop: side === "BUY" ? f.entry.lastSwingLow : f.entry.lastSwingHigh,
      conditions: [
        cond(`OI shows ${side === "BUY" ? "short covering" : "long unwinding"}`, oi === OIClassification.UNAVAILABLE ? null : oi === want, `daily OI ${oi}`),
        cond("Entry trend turning with the side", f.trend.entry.available ? f.trend.entry.direction === d : null, `entry trend ${f.trend.entry.direction}`),
        cond("No strong trend against the side", f.directionalRegime !== (side === "BUY" ? "STRONG_BEARISH" : "STRONG_BULLISH"), f.directionalRegime),
      ],
    };
  },
};

export const RESEARCH_STRATEGIES: StrategyPlugin[] = [FUT07, FUT08, FUT09, FUT10, FUT11, FUT12, FUT13, FUT14, FUT15, FUT16];

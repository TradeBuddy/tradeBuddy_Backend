/**
 * Buy/sell signals over candles - the same TradingView-default strategies
 * the frontend chart runs (tradeBuddyFrontend src/utils/strategies.ts), so
 * the radar's "your timeframe says SELL" lands on the bar the user's chart
 * marks. Pure: Pine's `ta.*` warm-up included (ema/rma seed from an SMA,
 * null until there is enough history).
 */

type Series = Array<number | null>;

export type SignalStrategyId = "supertrend" | "maCross" | "rsi" | "macd";
export type SignalSide = "BUY" | "SELL";

export interface SignalBar {
  timestamp: Date;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface CandleSignal {
  side: SignalSide;
  /** Index of the bar the signal fired on. */
  index: number;
  /** Close of that bar. */
  price: number;
}

export const SIGNAL_STRATEGIES: Record<SignalStrategyId, { label: string; minBars: number; reason: Record<SignalSide, string> }> = {
  supertrend: { label: "Supertrend", minBars: 12, reason: { BUY: "price closed above the Supertrend line", SELL: "price closed below the Supertrend line" } },
  maCross: { label: "MA Cross", minBars: 19, reason: { BUY: "SMA 9 crossed above SMA 18", SELL: "SMA 9 crossed below SMA 18" } },
  rsi: { label: "RSI", minBars: 16, reason: { BUY: "RSI crossed back above 30", SELL: "RSI crossed back below 70" } },
  macd: { label: "MACD", minBars: 35, reason: { BUY: "MACD crossed above its signal line", SELL: "MACD crossed below its signal line" } },
};

function sma(src: Series, length: number): Series {
  return src.map((_, i) => {
    if (i + 1 < length) return null;
    let sum = 0;
    for (let j = i - length + 1; j <= i; j++) {
      const value = src[j];
      if (value === null) return null;
      sum += value;
    }
    return sum / length;
  });
}

function seededAverage(src: Series, length: number, alpha: number): Series {
  const seed = sma(src, length);
  let prev: number | null = null;
  return src.map((value, i) => {
    const next = value === null ? null : prev === null ? seed[i] : alpha * value + (1 - alpha) * prev;
    prev = next;
    return next;
  });
}

const ema = (src: Series, length: number) => seededAverage(src, length, 2 / (length + 1));
const rma = (src: Series, length: number) => seededAverage(src, length, 1 / length);

function rsi(src: number[], length: number): Series {
  const up = rma(src.map((v, i) => (i === 0 ? null : Math.max(v - src[i - 1], 0))), length);
  const down = rma(src.map((v, i) => (i === 0 ? null : Math.max(src[i - 1] - v, 0))), length);
  return up.map((u, i) => {
    const d = down[i];
    if (u === null || d === null) return null;
    if (d === 0) return 100;
    if (u === 0) return 0;
    return 100 - 100 / (1 + u / d);
  });
}

const crossover = (a: Series, b: Series, i: number) => a[i] != null && a[i - 1] != null && b[i] != null && b[i - 1] != null && (a[i] as number) > (b[i] as number) && (a[i - 1] as number) <= (b[i - 1] as number);
const crossunder = (a: Series, b: Series, i: number) => a[i] != null && a[i - 1] != null && b[i] != null && b[i - 1] != null && (a[i] as number) < (b[i] as number) && (a[i - 1] as number) >= (b[i - 1] as number);

/** `ta.supertrend(factor, atrPeriod)` direction: -1 uptrend, 1 downtrend (Pine's convention). */
export function supertrendDirection(bars: SignalBar[], factor: number, atrPeriod: number): Array<1 | -1 | null> {
  const tr = bars.map((bar, i) => (i === 0 ? bar.high - bar.low : Math.max(bar.high - bar.low, Math.abs(bar.high - bars[i - 1].close), Math.abs(bar.low - bars[i - 1].close))));
  const atr = rma(tr, atrPeriod);
  const direction: Array<1 | -1 | null> = [];
  let prevUpper: number | null = null;
  let prevLower: number | null = null;
  let prevValue: number | null = null;
  bars.forEach((bar, i) => {
    const barAtr = atr[i];
    if (barAtr === null) {
      direction.push(null);
      return;
    }
    const src = (bar.high + bar.low) / 2;
    const prevClose = i > 0 ? bars[i - 1].close : null;
    let upper = src + factor * barAtr;
    let lower = src - factor * barAtr;
    if (prevLower !== null && !(lower > prevLower || (prevClose !== null && prevClose < prevLower))) lower = prevLower;
    if (prevUpper !== null && !(upper < prevUpper || (prevClose !== null && prevClose > prevUpper))) upper = prevUpper;
    let dir: 1 | -1;
    if (i === 0 || atr[i - 1] === null) dir = 1;
    else if (prevValue === prevUpper) dir = bar.close > upper ? -1 : 1;
    else dir = bar.close < lower ? 1 : -1;
    direction.push(dir);
    prevUpper = upper;
    prevLower = lower;
    prevValue = dir === -1 ? lower : upper;
  });
  return direction;
}

/** Raw per-bar entry conditions for one strategy. */
function entrySides(bars: SignalBar[], strategy: SignalStrategyId): Array<SignalSide | null> {
  const closes = bars.map((bar) => bar.close);
  switch (strategy) {
    case "supertrend": {
      const direction = supertrendDirection(bars, 3, 10);
      return direction.map((dir, i) => {
        const prev = direction[i - 1];
        if (dir == null || prev == null || dir === prev) return null;
        return dir < prev ? "BUY" : "SELL";
      });
    }
    case "maCross": {
      const fast = sma(closes, 9);
      const slow = sma(closes, 18);
      return bars.map((_, i) => (crossover(fast, slow, i) ? "BUY" : crossunder(fast, slow, i) ? "SELL" : null));
    }
    case "rsi": {
      const values = rsi(closes, 14);
      const overSold = values.map(() => 30);
      const overBought = values.map(() => 70);
      return bars.map((_, i) => (crossover(values, overSold, i) ? "BUY" : crossunder(values, overBought, i) ? "SELL" : null));
    }
    case "macd": {
      const fast = ema(closes, 12);
      const slow = ema(closes, 26);
      const macd = fast.map((f, i) => (f === null || slow[i] === null ? null : f - (slow[i] as number)));
      const signal = ema(macd, 9);
      const delta = macd.map((m, i) => (m === null || signal[i] === null ? null : m - (signal[i] as number)));
      const zero = delta.map(() => 0);
      return bars.map((_, i) => (crossover(delta, zero, i) ? "BUY" : crossunder(delta, zero, i) ? "SELL" : null));
    }
  }
}

/**
 * The position the strategy is in now: its most recent order, with repeat
 * entries in the same direction ignored (pyramiding 0, as on TradingView).
 * Null when it hasn't fired yet on these bars.
 */
export function latestSignal(bars: SignalBar[], strategy: SignalStrategyId): CandleSignal | null {
  if (bars.length < SIGNAL_STRATEGIES[strategy].minBars) return null;
  const sides = entrySides(bars, strategy);
  let last: CandleSignal | null = null;
  sides.forEach((side, index) => {
    if (side && side !== last?.side) last = { side, index, price: bars[index].close };
  });
  return last;
}

/**
 * The bars with the live price as the forming bar: melted into the last bar while its bucket is still open,
 * otherwise a new bar of its own - a closed bar is never rewritten.
 */
export function withLiveBar(bars: SignalBar[], live: number | null, intervalMs: number, now = Date.now()): SignalBar[] {
  if (live === null || !(live > 0) || bars.length === 0) return bars;
  const last = bars[bars.length - 1];
  if (now >= last.timestamp.getTime() + intervalMs) {
    return [...bars, { timestamp: new Date(Math.floor(now / intervalMs) * intervalMs), open: live, high: live, low: live, close: live }];
  }
  return [...bars.slice(0, -1), { ...last, close: live, high: Math.max(last.high, live), low: Math.min(last.low, live) }];
}

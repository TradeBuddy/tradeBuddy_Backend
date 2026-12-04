/**
 * Backtest metrics (spec §47) and the promotion verdict (§48). Pure and deterministic (seeded bootstrap).
 * Net figures are after charges and slippage. Win rate alone is never the verdict.
 */

export interface BacktestTrade {
  symbol: string;
  strategyId: string;
  side: "BUY" | "SELL";
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  exitReason: "TARGET" | "STOP" | "AMBIGUOUS_STOP" | "TIME" | "SESSION_END" | "END_OF_DATA";
  lotSize: number;
  /** Lots traded (1 unless the run sizes by risk). P&L and charges are for all of them. */
  lots?: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  /** Net P&L / planned risk (|entry - stop| x quantity). */
  rMultiple: number;
  holdingBars: number;
  mfeR: number;
  maeR: number;
}

export interface Metrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  netExpectancy: number | null;
  expectancyR: number | null;
  /** 90% block-bootstrap interval of the mean R (dependence-aware). */
  expectancyRInterval: [number, number] | null;
  profitFactor: number | null;
  totalNet: number;
  totalCharges: number;
  maxDrawdown: number;
  maxConsecutiveLosses: number;
  /** Mean R / std R per trade (not annualised). */
  sharpePerTrade: number | null;
  sortinoPerTrade: number | null;
  averageHoldingBars: number | null;
  averageMfeR: number | null;
  averageMaeR: number | null;
  exitReasons: Record<string, number>;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const sd = (xs: number[]) => {
  const m = mean(xs);
  if (m === null || xs.length < 2) return null;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
};
const r2 = (x: number | null) => (x === null ? null : Math.round(x * 100) / 100);
const r3 = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 1000);

/** Seeded PRNG (mulberry32) so a bootstrap is reproducible. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Moving-block bootstrap of the mean: keeps runs of consecutive trades together (they aren't independent). */
export function blockBootstrapMean(values: number[], iterations: number, block: number, seed = 42): [number, number] | null {
  const n = values.length;
  if (n < 2) return null;
  // A block as long as the sample would just resample the sample itself (zero width) - keep at most half of it.
  const b = Math.max(1, Math.min(block, Math.floor(n / 2)));
  const random = rng(seed);
  const means: number[] = [];
  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    let count = 0;
    while (count < n) {
      const start = Math.floor(random() * (n - b + 1));
      for (let k = 0; k < b && count < n; k++) {
        sum += values[start + k];
        count++;
      }
    }
    means.push(sum / n);
  }
  means.sort((a, c) => a - c);
  const q = (p: number) => means[Math.min(means.length - 1, Math.max(0, Math.floor(p * means.length)))];
  return [Math.round(q(0.05) * 1000) / 1000, Math.round(q(0.95) * 1000) / 1000];
}

export function computeMetrics(input: BacktestTrade[], bootstrap = { iterations: 1000, block: 5 }): Metrics {
  const trades = [...input].sort((a, b) => a.exitTime - b.exitTime);
  const nets = trades.map((t) => t.netPnl);
  const rs = trades.map((t) => t.rMultiple);
  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.netPnl, 0);
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  let streak = 0;
  let maxStreak = 0;
  for (const t of trades) {
    equity += t.netPnl;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    streak = t.netPnl <= 0 ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
  }
  const m = mean(rs);
  const s = sd(rs);
  const downside = rs.filter((r) => r < 0);
  const dsd = downside.length >= 2 ? Math.sqrt(downside.reduce((acc, r) => acc + r * r, 0) / downside.length) : null;
  const reasons: Record<string, number> = {};
  for (const t of trades) reasons[t.exitReason] = (reasons[t.exitReason] ?? 0) + 1;
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? r3(wins.length / trades.length) : null,
    averageWin: r2(mean(wins.map((t) => t.netPnl))),
    averageLoss: r2(mean(losses.map((t) => t.netPnl))),
    netExpectancy: r2(mean(nets)),
    expectancyR: r3(m),
    expectancyRInterval: blockBootstrapMean(rs, bootstrap.iterations, bootstrap.block),
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : grossWin > 0 ? null : null,
    totalNet: Math.round(nets.reduce((acc, x) => acc + x, 0) * 100) / 100,
    totalCharges: Math.round(trades.reduce((acc, t) => acc + t.charges, 0) * 100) / 100,
    maxDrawdown: Math.round(maxDd * 100) / 100,
    maxConsecutiveLosses: maxStreak,
    sharpePerTrade: m !== null && s ? r3(m / s) : null,
    sortinoPerTrade: m !== null && dsd ? r3(m / dsd) : null,
    averageHoldingBars: r2(mean(trades.map((t) => t.holdingBars))),
    averageMfeR: r3(mean(trades.map((t) => t.mfeR))),
    averageMaeR: r3(mean(trades.map((t) => t.maeR))),
    exitReasons: reasons,
  };
}

export interface FoldResult {
  from: string;
  to: string;
  trades: number;
  expectancyR: number | null;
  totalNet: number;
}

/** Splits [start, end] into `k` equal time folds by entry time; each fold's own expectancy shows stability over time. */
export function foldResults(trades: BacktestTrade[], start: number, end: number, k: number): FoldResult[] {
  const width = (end - start) / k;
  return Array.from({ length: k }, (_, i) => {
    const from = start + i * width;
    const to = i === k - 1 ? end + 1 : start + (i + 1) * width;
    const inFold = trades.filter((t) => t.entryTime >= from && t.entryTime < to);
    const rs = inFold.map((t) => t.rMultiple);
    return {
      from: new Date(from).toISOString(),
      to: new Date(Math.min(to, end)).toISOString(),
      trades: inFold.length,
      expectancyR: r3(mean(rs)),
      totalNet: Math.round(inFold.reduce((s, t) => s + t.netPnl, 0) * 100) / 100,
    };
  });
}

export type Verdict = "PASS" | "FAIL" | "INSUFFICIENT_DATA";

/** §48: positive net expectancy, profit factor above the bar, bootstrap interval above zero, and positive in most folds that traded. */
export function verdictFor(m: Metrics, folds: FoldResult[], bar: { minimumTrades: number; minimumProfitFactor: number }): { verdict: Verdict; reasons: string[] } {
  if (m.trades < bar.minimumTrades) return { verdict: "INSUFFICIENT_DATA", reasons: [`${m.trades} trades - at least ${bar.minimumTrades} are needed to judge`] };
  const reasons: string[] = [];
  if (!(m.expectancyR !== null && m.expectancyR > 0)) reasons.push(`net expectancy ${m.expectancyR ?? "n/a"}R is not positive`);
  if (!(m.profitFactor !== null && m.profitFactor >= bar.minimumProfitFactor)) reasons.push(`profit factor ${m.profitFactor ?? "n/a"} below ${bar.minimumProfitFactor}`);
  if (!(m.expectancyRInterval && m.expectancyRInterval[0] > 0)) reasons.push(`90% interval ${m.expectancyRInterval ? m.expectancyRInterval.join(" to ") : "n/a"}R includes zero or below`);
  const traded = folds.filter((f) => f.trades >= 3);
  const positive = traded.filter((f) => (f.expectancyR ?? 0) > 0).length;
  if (traded.length < 2 || positive * 2 <= traded.length) reasons.push(`positive in ${positive} of ${traded.length} folds with 3+ trades`);
  return reasons.length ? { verdict: "FAIL", reasons } : { verdict: "PASS", reasons: ["all §48 checks passed on this data"] };
}

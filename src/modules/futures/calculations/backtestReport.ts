import { computeMetrics, type BacktestTrade } from "./backtestMetrics.js";

/**
 * Portfolio-level views of a backtest (pure): the equity curve and drawdown on a starting capital, return / CAGR /
 * drawdown %, monthly returns, and breakdowns by symbol and by side. Trades are realised at their exit; nothing is
 * marked to market between entry and exit, so the curve steps at each exit (stated in the result).
 */

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const r2 = (x: number) => Math.round(x * 100) / 100;
const byExit = (trades: BacktestTrade[]) => [...trades].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);

export interface EquityPoint {
  /** Exit time (epoch ms) of the trade that closed at this point; the first point is the start. */
  time: number;
  equity: number;
  /** Rupees below the running peak (>= 0). */
  drawdown: number;
  /** Percent below the running peak (>= 0). */
  drawdownPct: number;
  trades: number;
}

/**
 * Equity after each exit, starting from `capital` at `start`. Long series are thinned to about `maxPoints`, always
 * keeping the first, the last and the deepest-drawdown point so the chart never hides the worst moment.
 */
export function equityCurve(trades: BacktestTrade[], capital: number, start: number, maxPoints = 600): EquityPoint[] {
  const points: EquityPoint[] = [{ time: start, equity: capital, drawdown: 0, drawdownPct: 0, trades: 0 }];
  let equity = capital;
  let peak = capital;
  byExit(trades).forEach((t, i) => {
    equity += t.netPnl;
    peak = Math.max(peak, equity);
    const dd = peak - equity;
    points.push({ time: t.exitTime, equity: r2(equity), drawdown: r2(dd), drawdownPct: peak > 0 ? r2((100 * dd) / peak) : 0, trades: i + 1 });
  });
  if (points.length <= maxPoints) return points;
  const deepest = points.reduce((worst, p, i) => (p.drawdown > points[worst].drawdown ? i : worst), 0);
  const step = Math.ceil(points.length / maxPoints);
  return points.filter((_, i) => i === 0 || i === points.length - 1 || i === deepest || i % step === 0);
}

export interface PortfolioSummary {
  startingCapital: number;
  endingCapital: number;
  netPnl: number;
  returnPct: number;
  /** Annualised; null for spans under 30 days (a CAGR of two weeks is noise). */
  cagrPct: number | null;
  maxDrawdown: number;
  maxDrawdownPct: number;
  /** CAGR / max drawdown %; null without both. */
  calmar: number | null;
  /** Average |win| / average |loss| in rupees. */
  payoffRatio: number | null;
  bestTrade: number | null;
  worstTrade: number | null;
  averageHoldingDays: number | null;
  /** Calendar days covered by the tested window. */
  days: number;
  tradesPerMonth: number | null;
}

export function portfolioSummary(trades: BacktestTrade[], capital: number, start: number, end: number): PortfolioSummary {
  const curve = equityCurve(trades, capital, start, Number.MAX_SAFE_INTEGER);
  const last = curve[curve.length - 1];
  const net = r2(last.equity - capital);
  const days = Math.max(1, (end - start) / DAY_MS);
  const years = days / 365.25;
  const growth = last.equity / capital;
  const cagr = days >= 30 && growth > 0 ? r2(100 * (growth ** (1 / years) - 1)) : null;
  const maxDd = curve.reduce((m, p) => Math.max(m, p.drawdown), 0);
  const maxDdPct = curve.reduce((m, p) => Math.max(m, p.drawdownPct), 0);
  const wins = trades.filter((t) => t.netPnl > 0).map((t) => t.netPnl);
  const losses = trades.filter((t) => t.netPnl <= 0).map((t) => -t.netPnl);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  const avgWin = avg(wins);
  const avgLoss = avg(losses);
  const holding = avg(trades.map((t) => (t.exitTime - t.entryTime) / DAY_MS));
  return {
    startingCapital: capital,
    endingCapital: r2(last.equity),
    netPnl: net,
    returnPct: r2((100 * net) / capital),
    cagrPct: cagr,
    maxDrawdown: r2(maxDd),
    maxDrawdownPct: r2(maxDdPct),
    calmar: cagr !== null && maxDdPct > 0 ? r2(cagr / maxDdPct) : null,
    payoffRatio: avgWin !== null && avgLoss ? r2(avgWin / avgLoss) : null,
    bestTrade: trades.length ? r2(Math.max(...trades.map((t) => t.netPnl))) : null,
    worstTrade: trades.length ? r2(Math.min(...trades.map((t) => t.netPnl))) : null,
    averageHoldingDays: holding === null ? null : r2(holding),
    days: Math.round(days),
    tradesPerMonth: days >= 7 ? r2(trades.length / (days / 30.44)) : null,
  };
}

export interface MonthRow {
  /** IST calendar month of the exits, "YYYY-MM". */
  month: string;
  trades: number;
  wins: number;
  net: number;
  /** Net as % of the starting capital. */
  returnPct: number;
}

export function monthlyReturns(trades: BacktestTrade[], capital: number): MonthRow[] {
  const months = new Map<string, MonthRow>();
  for (const t of byExit(trades)) {
    const month = new Date(t.exitTime + IST_MS).toISOString().slice(0, 7);
    const row = months.get(month) ?? { month, trades: 0, wins: 0, net: 0, returnPct: 0 };
    row.trades += 1;
    if (t.netPnl > 0) row.wins += 1;
    row.net += t.netPnl;
    months.set(month, row);
  }
  return [...months.values()].map((m) => ({ ...m, net: r2(m.net), returnPct: r2((100 * m.net) / capital) }));
}

export interface GroupRow {
  key: string;
  trades: number;
  winRate: number | null;
  net: number;
  expectancyR: number | null;
  profitFactor: number | null;
  maxDrawdown: number;
}

function group(trades: BacktestTrade[], keyOf: (t: BacktestTrade) => string): GroupRow[] {
  const groups = new Map<string, BacktestTrade[]>();
  for (const t of trades) groups.set(keyOf(t), [...(groups.get(keyOf(t)) ?? []), t]);
  return [...groups.entries()]
    .map(([key, list]) => {
      // No bootstrap here - a breakdown row is descriptive, the verdict lives on the strategy rows.
      const m = computeMetrics(list, { iterations: 0, block: 1 });
      return { key, trades: m.trades, winRate: m.winRate, net: m.totalNet, expectancyR: m.expectancyR, profitFactor: m.profitFactor, maxDrawdown: m.maxDrawdown };
    })
    .sort((a, b) => b.net - a.net);
}

export const bySymbol = (trades: BacktestTrade[]) => group(trades, (t) => t.symbol);
export const bySide = (trades: BacktestTrade[]) => group(trades, (t) => t.side);

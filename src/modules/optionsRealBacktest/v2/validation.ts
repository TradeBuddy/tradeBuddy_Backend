import type { V2Trade } from "./engine.js";

/**
 * Validation for the v2 options research backtest (pure). Time-series only - never random splits.
 *  - Walk-forward: calendar quarters; a quarter's verdict uses only trades ENTERED in it.
 *  - Purge / embargo: when a rule's parameter is chosen from earlier data, trades whose exit falls within EMBARGO_DAYS
 *    of the quarter start are dropped from the training set (overlapping holding periods).
 *  - Block bootstrap: resamples whole ISO weeks (trades in one week are correlated) for a 90% interval of the mean.
 *  - Multiple testing: Holm-Bonferroni over every combination tested, on a one-sided bootstrap p-value of mean > 0.
 */

export const GATES = {
  minTrades: 100,
  minProfitFactor: 1.3,
  minProfitableWindows: 0.7,
  minCoverage: 0.95,
  /** Largest share of total net profit one instrument or one month may supply. */
  maxConcentration: 0.4,
  /** Max drawdown allowed, as a multiple of the average max-loss per trade (1 lot each). */
  maxDrawdownRisks: 25,
};

export interface Metrics {
  trades: number; winRate: number | null; directionAccuracy: number | null; gross: number; net: number; costs: number; profitFactor: number | null;
  avgWin: number | null; avgLoss: number | null; expectancy: number | null; avgR: number | null; maxDrawdown: number; maxConsecutiveLosses: number;
  returnOnRisk: number | null; avgMaxLoss: number | null;
}

export function metrics(ts: V2Trade[]): Metrics {
  const s = [...ts].sort((a, b) => a.exitDate.localeCompare(b.exitDate) || a.entryDate.localeCompare(b.entryDate));
  let eq = 0, peak = 0, dd = 0, run = 0, maxRun = 0;
  for (const t of s) { eq += t.netPerLot; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); run = t.netPerLot > 0 ? 0 : run + 1; maxRun = Math.max(maxRun, run); }
  const wins = ts.filter((t) => t.netPerLot > 0), losses = ts.filter((t) => t.netPerLot <= 0);
  const won = wins.reduce((a, t) => a + t.netPerLot, 0), lost = -losses.reduce((a, t) => a + t.netPerLot, 0);
  const dir = ts.filter((t) => t.directionHit !== null);
  const rs = ts.filter((t) => t.r !== null).map((t) => t.r as number);
  const risk = ts.filter((t) => t.maxLossPerLot !== null).reduce((a, t) => a + (t.maxLossPerLot as number), 0);
  const net = ts.reduce((a, t) => a + t.netPerLot, 0);
  const n = ts.length;
  return {
    trades: n, winRate: n ? wins.length / n : null, directionAccuracy: dir.length ? dir.filter((t) => t.directionHit).length / dir.length : null,
    gross: Math.round(ts.reduce((a, t) => a + t.grossPerLot, 0)), net: Math.round(net), costs: Math.round(ts.reduce((a, t) => a + t.chargesPerLot + t.spreadPerLot, 0)),
    profitFactor: lost > 0 ? round(won / lost) : null, avgWin: wins.length ? Math.round(won / wins.length) : null, avgLoss: losses.length ? Math.round(-lost / losses.length) : null,
    expectancy: n ? Math.round(net / n) : null, avgR: rs.length ? round(rs.reduce((a, x) => a + x, 0) / rs.length, 3) : null,
    maxDrawdown: Math.round(dd), maxConsecutiveLosses: maxRun, returnOnRisk: risk > 0 ? round(net / risk, 4) : null,
    avgMaxLoss: rs.length ? Math.round(risk / ts.filter((t) => t.maxLossPerLot !== null).length) : null,
  };
}
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

export const quarterOf = (date: string) => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
const weekOf = (date: string) => { const d = new Date(`${date}T00:00:00Z`); const day = (d.getUTCDay() + 6) % 7; return new Date(d.getTime() - day * 86_400_000).toISOString().slice(0, 10); };

export function windows(ts: V2Trade[]) {
  const by = new Map<string, V2Trade[]>();
  for (const t of ts) by.set(quarterOf(t.entryDate), [...(by.get(quarterOf(t.entryDate)) ?? []), t]);
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([q, list]) => ({ quarter: q, ...metrics(list) }));
}

/** Deterministic PRNG so every report is reproducible. */
function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

/** Weekly block bootstrap of the mean net per trade: 90% interval and the one-sided p-value of mean <= 0. */
export function bootstrap(ts: V2Trade[], iterations = 2000, seed = 7) {
  const blocks = new Map<string, number[]>();
  for (const t of ts) { const w = weekOf(t.entryDate); blocks.set(w, [...(blocks.get(w) ?? []), t.netPerLot]); }
  const list = [...blocks.values()];
  if (list.length < 5) return { low: null, high: null, pValue: null };
  const r = rng(seed);
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0, n = 0;
    for (let k = 0; k < list.length; k++) { const b = list[Math.floor(r() * list.length)]; for (const x of b) { sum += x; n++; } }
    means.push(n ? sum / n : 0);
  }
  means.sort((a, b) => a - b);
  return { low: Math.round(means[Math.floor(iterations * 0.05)]), high: Math.round(means[Math.floor(iterations * 0.95)]), pValue: means.filter((m) => m <= 0).length / iterations };
}

/** Holm-Bonferroni: adjusted p-values in the input order. */
export function holm(pvalues: Array<number | null>): Array<number | null> {
  const idx = pvalues.map((p, i) => ({ p, i })).filter((x) => x.p !== null) as Array<{ p: number; i: number }>;
  idx.sort((a, b) => a.p - b.p);
  const out: Array<number | null> = pvalues.map(() => null);
  let prev = 0;
  idx.forEach((x, k) => { const adj = Math.min(1, Math.max(prev, (idx.length - k) * x.p)); prev = adj; out[x.i] = round(adj, 4); });
  return out;
}

/** Largest share of total net profit supplied by one key (instrument / month); null when the total is not positive. */
export function concentration(ts: V2Trade[], key: (t: V2Trade) => string): { key: string; share: number } | null {
  const total = ts.reduce((a, t) => a + t.netPerLot, 0);
  if (total <= 0) return null;
  const by = new Map<string, number>();
  for (const t of ts) by.set(key(t), (by.get(key(t)) ?? 0) + t.netPerLot);
  const [k, v] = [...by.entries()].sort((a, b) => b[1] - a[1])[0];
  return { key: k, share: round(v / total, 3) };
}

export type Classification = "VALIDATED" | "PRELIMINARY" | "RESEARCH_ONLY" | "INSUFFICIENT_DATA" | "NOT_VALIDATED" | "DISABLED";

export interface GateResult {
  checks: Array<{ gate: string; pass: boolean; value: string }>;
  classification: Classification;
  why: string;
}

/**
 * Section-15 gates on one strategy combination. `stressNet` = net under the conservative cost case. `coverage` = share
 * of attempted trades not lost to missing data. `adjustedP` = Holm-adjusted bootstrap p-value. `forwardTrades` =
 * independent forward paper trades (none yet - so nothing can be VALIDATED today).
 */
export function gate(ts: V2Trade[], opts: { stressNet: number; coverage: number; adjustedP: number | null; forwardTrades: number; researchedOnSameData: boolean }): GateResult {
  const m = metrics(ts);
  const w = windows(ts);
  const profitableWindows = w.length ? w.filter((x) => x.net > 0).length / w.length : 0;
  const inst = concentration(ts, (t) => t.symbol), month = concentration(ts, (t) => t.entryDate.slice(0, 7));
  const checks = [
    { gate: `>= ${GATES.minTrades} trades`, pass: m.trades >= GATES.minTrades, value: String(m.trades) },
    { gate: `profit factor >= ${GATES.minProfitFactor}`, pass: (m.profitFactor ?? 0) >= GATES.minProfitFactor, value: String(m.profitFactor ?? "-") },
    { gate: "positive net expectancy", pass: (m.expectancy ?? 0) > 0, value: String(m.expectancy ?? "-") },
    { gate: "positive average R", pass: (m.avgR ?? 0) > 0, value: String(m.avgR ?? "-") },
    { gate: `>= ${GATES.minProfitableWindows * 100}% profitable quarters`, pass: profitableWindows >= GATES.minProfitableWindows, value: `${Math.round(profitableWindows * 100)}% of ${w.length}` },
    { gate: `data coverage >= ${GATES.minCoverage * 100}%`, pass: opts.coverage >= GATES.minCoverage, value: `${Math.round(opts.coverage * 100)}%` },
    { gate: `max drawdown <= ${GATES.maxDrawdownRisks} x avg risk`, pass: m.avgMaxLoss !== null && m.maxDrawdown <= GATES.maxDrawdownRisks * m.avgMaxLoss, value: `${m.maxDrawdown} vs ${m.avgMaxLoss === null ? "-" : GATES.maxDrawdownRisks * m.avgMaxLoss}` },
    { gate: "profitable at conservative costs", pass: opts.stressNet > 0, value: String(Math.round(opts.stressNet)) },
    { gate: `no instrument > ${GATES.maxConcentration * 100}% of profit`, pass: inst !== null && inst.share <= GATES.maxConcentration, value: inst ? `${inst.key} ${Math.round(inst.share * 100)}%` : "no profit" },
    { gate: `no month > ${GATES.maxConcentration * 100}% of profit`, pass: month !== null && month.share <= GATES.maxConcentration, value: month ? `${month.key} ${Math.round(month.share * 100)}%` : "no profit" },
    { gate: "significant after multiple-testing control (Holm p < 0.05)", pass: opts.adjustedP !== null && opts.adjustedP < 0.05, value: String(opts.adjustedP ?? "-") },
    { gate: ">= 100 forward paper trades", pass: opts.forwardTrades >= 100, value: String(opts.forwardTrades) },
  ];
  const failed = checks.filter((c) => !c.pass).map((c) => c.gate);
  const historical = checks.slice(0, 11).every((c) => c.pass);
  let classification: Classification;
  let why: string;
  if (m.trades < 30) { classification = "INSUFFICIENT_DATA"; why = `${m.trades} trades`; }
  else if (historical && opts.forwardTrades >= 100 && !opts.researchedOnSameData) { classification = "VALIDATED"; why = "all gates incl. forward evidence"; }
  else if (historical) { classification = "PRELIMINARY"; why = "passes every historical gate; awaiting independent forward evidence"; }
  else if ((m.profitFactor ?? 0) < 1 && opts.stressNet <= 0 && profitableWindows < 0.5) { classification = "DISABLED"; why = `negative after costs, ${Math.round(profitableWindows * 100)}% profitable quarters`; }
  else if ((m.profitFactor ?? 0) >= 1.1 && m.net > 0) { classification = "RESEARCH_ONLY"; why = `promising but fails: ${failed.slice(0, 3).join("; ")}`; }
  else { classification = "NOT_VALIDATED"; why = `fails: ${failed.slice(0, 3).join("; ")}`; }
  return { checks, classification, why };
}

// --- portfolio ---------------------------------------------------------------------------------------------------

export interface PortfolioRules { capital: number; riskPerTradePct: number; maxPositions: number; maxPerUnderlying: number; dailyLossPct: number }
export const DEFAULT_PORTFOLIO: PortfolioRules = { capital: 500_000, riskPerTradePct: 1, maxPositions: 5, maxPerUnderlying: 1, dailyLossPct: 2 };

/**
 * Realistic book: trades taken in entry order only while capital, open-position and per-underlying limits allow; lots
 * sized so the trade's max loss <= risk per trade (whole lots only - a trade whose one-lot max loss is above the budget
 * is skipped); undefined-risk trades skipped; a day whose closed losses reach the daily limit takes no new entries.
 */
export function portfolio(ts: V2Trade[], rules: PortfolioRules = DEFAULT_PORTFOLIO) {
  const sorted = [...ts].sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.symbol.localeCompare(b.symbol));
  const open: Array<{ t: V2Trade; lots: number }> = [];
  let equity = rules.capital, peak = equity, dd = 0;
  const taken: Array<{ t: V2Trade; lots: number; pnl: number }> = [];
  let skippedRisk = 0, skippedSlots = 0;
  const dayLoss = new Map<string, number>();
  const closeUntil = (date: string) => {
    for (let i = open.length - 1; i >= 0; i--) if (open[i].t.exitDate < date) {
      const p = open[i].t.netPerLot * open[i].lots; equity += p; taken.push({ ...open[i], pnl: p });
      dayLoss.set(open[i].t.exitDate, (dayLoss.get(open[i].t.exitDate) ?? 0) + Math.min(0, p));
      peak = Math.max(peak, equity); dd = Math.max(dd, peak - equity); open.splice(i, 1);
    }
  };
  for (const t of sorted) {
    closeUntil(t.entryDate);
    if ((dayLoss.get(t.entryDate) ?? 0) <= -(rules.dailyLossPct / 100) * equity) continue;
    if (t.maxLossPerLot === null || t.maxLossPerLot <= 0) { skippedRisk++; continue; }
    if (open.length >= rules.maxPositions || open.filter((o) => o.t.symbol === t.symbol).length >= rules.maxPerUnderlying) { skippedSlots++; continue; }
    const lots = Math.floor(((rules.riskPerTradePct / 100) * equity) / t.maxLossPerLot);
    if (lots < 1) { skippedRisk++; continue; }
    open.push({ t, lots });
  }
  closeUntil("9999-12-31");
  const months = new Map<string, number>();
  for (const x of taken) months.set(x.t.exitDate.slice(0, 7), (months.get(x.t.exitDate.slice(0, 7)) ?? 0) + x.pnl);
  return {
    rules, startCapital: rules.capital, endCapital: Math.round(equity), returnPct: round(((equity - rules.capital) / rules.capital) * 100), maxDrawdown: Math.round(dd),
    maxDrawdownPct: round((dd / rules.capital) * 100), trades: taken.length, skippedRisk, skippedSlots,
    monthly: [...months.entries()].sort().map(([m, v]) => ({ month: m, pnl: Math.round(v) })),
  };
}

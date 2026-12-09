/**
 * Profitability stability and regime breakdown (V2.3 VAL-03 / DATA-08 / VAL-06 helpers; added 2026-12-09). Pure.
 * Answers "does the total depend on a few trades or one good period?" - not just "is the total positive?".
 */

export interface StabilityTrade {
  date: string; // YYYY-MM-DD (entry)
  net: number;
  symbol: string;
  regime?: string | null;
  /** Exit rule label, e.g. TARGET / BOOK_PROFIT / INDEX_STOP / TIME. */
  rule?: string | null;
}

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const r0 = (x: number) => Math.round(x);
const r2 = (x: number) => Math.round(x * 100) / 100;

export interface BasicStats {
  trades: number;
  net: number;
  profitFactor: number | null;
  avgNet: number | null;
  winRate: number | null;
  maxDrawdown: number;
}

export function basicStats(ts: StabilityTrade[]): BasicStats {
  const wins = ts.filter((t) => t.net > 0).map((t) => t.net);
  const losses = ts.filter((t) => t.net < 0).map((t) => -t.net);
  let eq = 0, peak = 0, dd = 0;
  for (const t of ts) {
    eq += t.net;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return { trades: ts.length, net: r0(sum(ts.map((t) => t.net))), profitFactor: losses.length ? r2(sum(wins) / sum(losses)) : null, avgNet: ts.length ? r0(sum(ts.map((t) => t.net)) / ts.length) : null, winRate: ts.length ? r2((wins.length / ts.length) * 100) : null, maxDrawdown: r0(dd) };
}

const groupBy = <K extends string>(ts: StabilityTrade[], key: (t: StabilityTrade) => K) => {
  const m = new Map<K, StabilityTrade[]>();
  for (const t of ts) m.set(key(t), [...(m.get(key(t)) ?? []), t]);
  return m;
};

export interface StabilityReport {
  overall: BasicStats;
  monthly: Array<{ period: string } & BasicStats>;
  quarterly: Array<{ period: string } & BasicStats>;
  annual: Array<{ period: string } & BasicStats>;
  losingMonths: number;
  months: number;
  /** Share of total net from the best 5 trades and the best 10% of trades (>100% = the rest lost money). */
  top5SharePct: number | null;
  top10PctSharePct: number | null;
  netExcludingTop5: number;
  netExcludingBestMonth: number;
  bestMonth: string | null;
  largestWins: number[];
  instrumentSharePct: Record<string, number>;
  regimeSharePct: Record<string, number>;
  rollingExpectancy: { window: number; min: number | null; last: number | null; negativeWindowsPct: number | null };
  drawdown: { max: number; longestDurationTrades: number; recoveredAtEnd: boolean };
  flags: string[];
}

const quarterOf = (d: string) => `${d.slice(0, 4)}-Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`;

export function stabilityReport(input: StabilityTrade[], rollingWindow = 30): StabilityReport {
  const ts = [...input].sort((a, b) => a.date.localeCompare(b.date));
  const total = sum(ts.map((t) => t.net));
  const sortedNet = ts.map((t) => t.net).sort((a, b) => b - a);
  const top5 = sum(sortedNet.slice(0, 5));
  const top10pct = sum(sortedNet.slice(0, Math.max(1, Math.ceil(ts.length * 0.1))));
  const per = (key: (t: StabilityTrade) => string) => [...groupBy(ts, key)].map(([period, g]) => ({ period, ...basicStats(g) })).sort((a, b) => a.period.localeCompare(b.period));
  const monthly = per((t) => t.date.slice(0, 7));
  const best = monthly.reduce<{ period: string; net: number } | null>((b, m) => (!b || m.net > b.net ? { period: m.period, net: m.net } : b), null);
  const share = (key: (t: StabilityTrade) => string) => {
    const out: Record<string, number> = {};
    for (const [k, g] of groupBy(ts, key)) out[k] = total !== 0 ? r2((sum(g.map((t) => t.net)) / total) * 100) : 0;
    return out;
  };
  const rolling: number[] = [];
  for (let i = rollingWindow; i <= ts.length; i++) rolling.push(sum(ts.slice(i - rollingWindow, i).map((t) => t.net)) / rollingWindow);
  // Drawdown duration in trades: longest stretch below a previous equity peak.
  let eq = 0, peak = 0, run = 0, longest = 0;
  for (const t of ts) {
    eq += t.net;
    if (eq >= peak) {
      peak = eq;
      run = 0;
    } else longest = Math.max(longest, ++run);
  }
  const overall = basicStats(ts);
  const flags: string[] = [];
  if (total > 0 && top5 / total > 0.5) flags.push(`best 5 trades are ${Math.round((top5 / total) * 100)}% of the total net`);
  if (total > 0 && best && best.net / total > 0.5) flags.push(`best month ${best.period} is ${Math.round((best.net / total) * 100)}% of the total net`);
  if (total > 0 && total - top5 <= 0) flags.push("net is not positive without the best 5 trades");
  const losingMonths = monthly.filter((m) => m.net < 0).length;
  if (monthly.length && losingMonths / monthly.length > 0.4) flags.push(`${losingMonths} of ${monthly.length} months lost money`);
  return {
    overall,
    monthly,
    quarterly: per((t) => quarterOf(t.date)),
    annual: per((t) => t.date.slice(0, 4)),
    losingMonths,
    months: monthly.length,
    top5SharePct: total !== 0 ? r2((top5 / total) * 100) : null,
    top10PctSharePct: total !== 0 ? r2((top10pct / total) * 100) : null,
    netExcludingTop5: r0(total - top5),
    netExcludingBestMonth: r0(total - (best?.net ?? 0)),
    bestMonth: best?.period ?? null,
    largestWins: sortedNet.slice(0, 5).map(r0),
    instrumentSharePct: share((t) => t.symbol),
    regimeSharePct: share((t) => t.regime ?? "UNKNOWN"),
    rollingExpectancy: { window: rollingWindow, min: rolling.length ? r0(Math.min(...rolling)) : null, last: rolling.length ? r0(rolling[rolling.length - 1]) : null, negativeWindowsPct: rolling.length ? r2((rolling.filter((x) => x < 0).length / rolling.length) * 100) : null },
    drawdown: { max: overall.maxDrawdown, longestDurationTrades: longest, recoveredAtEnd: eq >= peak },
    flags,
  };
}

export interface RegimeRow {
  regime: string;
  trades: number;
  net: number;
  profitFactor: number | null;
  avgNet: number | null;
  maxDrawdown: number;
  targetHitPct: number | null;
  stopHitPct: number | null;
}

/** DATA-08 table. `targetRules` / `stopRules` name the exit labels that count as target / stop. Regimes must be point-in-time labels. */
export function regimeTable(ts: StabilityTrade[], targetRules: string[], stopRules: string[]): RegimeRow[] {
  return [...groupBy([...ts].sort((a, b) => a.date.localeCompare(b.date)), (t) => t.regime ?? "UNKNOWN")].map(([regime, g]) => {
    const s = basicStats(g);
    return { regime, trades: s.trades, net: s.net, profitFactor: s.profitFactor, avgNet: s.avgNet, maxDrawdown: s.maxDrawdown, targetHitPct: g.length ? r2((g.filter((t) => targetRules.includes(t.rule ?? "")).length / g.length) * 100) : null, stopHitPct: g.length ? r2((g.filter((t) => stopRules.includes(t.rule ?? "")).length / g.length) * 100) : null };
  }).sort((a, b) => b.trades - a.trades);
}

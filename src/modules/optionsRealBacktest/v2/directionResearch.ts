import { featuresAt, type DailyBar } from "../../../services/backtest.service.js";
import { predict } from "../../../services/predictionEngine.service.js";

/**
 * Direction research on the long daily history (pure, research only). Answers: does the live prediction engine call
 * direction better than chance, which inputs carry independent predictive value on unseen years, and does a small
 * walk-forward model built from them do better - separately for indices / stocks, bullish / bearish, by horizon.
 *
 * Label: the close-to-close return over h sessions. A "move" must also clear a hurdle - half the expected move
 * (20-day realized vol x sqrt(h/252)) - because a right direction with too small a move loses to premium decay and costs.
 * BULL = return > +hurdle, BEAR = return < -hurdle, otherwise SIDEWAYS.
 * Walk-forward: for each test year Y the model is fitted only on years before Y (expanding window, 5-session embargo
 * before Y so no training label overlaps the test year).
 */

export const FEATURES = [
  "r1", "r5", "r20", "r45", "r90", "smaDist20", "smaDist50", "smaDist200", "atrPct", "rv20", "rvRatio", "rangePos20", "breakout20",
  "structure10", "gap", "intraday", "rsi14", "streak", "accel", "rsBench20", "vix", "vix5", "engineP",
] as const;
export type FeatureName = (typeof FEATURES)[number];

export interface Row { symbol: string; segment: "INDEX" | "STOCK"; date: string; year: number; x: Array<number | null>; ret: number; hurdle: number; engineDir: string }

const pct = (a: number, b: number) => ((a - b) / b) * 100;
function sma(c: number[], t: number, n: number) { if (t + 1 < n) return null; let s = 0; for (let k = t - n + 1; k <= t; k++) s += c[k]; return s / n; }
function rv(c: number[], t: number, n: number) {
  if (t < n) return null;
  const r: number[] = []; for (let k = t - n + 1; k <= t; k++) r.push(Math.log(c[k] / c[k - 1]));
  const m = r.reduce((a, x) => a + x, 0) / n; return Math.sqrt((r.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1)) * 252);
}

/** Feature rows for one underlying at horizon h. bench / vix: date -> close. */
export function featureRows(symbol: string, segment: "INDEX" | "STOCK", bars: DailyBar[], h: number, bench: Map<string, number>, benchDates: string[], vix: Map<string, number>, vixDates: string[], fromYear = 2006): Row[] {
  const c = bars.map((b) => b.close);
  const out: Row[] = [];
  const back = (map: Map<string, number>, dates: string[], date: string, n: number) => { const i = dates.indexOf(date); return i >= n ? map.get(dates[i - n]) ?? null : null; };
  const benchIdx = new Map(benchDates.map((d, i) => [d, i])), vixIdx = new Map(vixDates.map((d, i) => [d, i]));
  let streak = 0;
  for (let t = 1; t < bars.length - h; t++) {
    streak = c[t] > c[t - 1] ? Math.max(1, streak + 1) : c[t] < c[t - 1] ? Math.min(-1, streak - 1) : 0;
    if (t < 210 || Number(bars[t].date.slice(0, 4)) < fromYear) continue;
    const s20 = sma(c, t, 20)!, s50 = sma(c, t, 50)!, s200 = sma(c, t, 200)!;
    let tr = 0; for (let k = t - 13; k <= t; k++) tr += Math.max(bars[k].high - bars[k].low, Math.abs(bars[k].high - c[k - 1]), Math.abs(bars[k].low - c[k - 1]));
    const atr = tr / 14;
    let hi = -Infinity, lo = Infinity; for (let k = t - 19; k <= t; k++) { hi = Math.max(hi, bars[k].high); lo = Math.min(lo, bars[k].low); }
    let priorHi = -Infinity, priorLo = Infinity; for (let k = t - 20; k < t; k++) { priorHi = Math.max(priorHi, bars[k].high); priorLo = Math.min(priorLo, bars[k].low); }
    let up = 0, dn = 0; for (let k = t - 9; k <= t; k++) { if (bars[k].high > bars[k - 1].high && bars[k].low > bars[k - 1].low) up++; if (bars[k].high < bars[k - 1].high && bars[k].low < bars[k - 1].low) dn++; }
    let g = 0, l = 0; for (let k = t - 13; k <= t; k++) { const d = c[k] - c[k - 1]; if (d > 0) g += d; else l -= d; }
    const rv20 = rv(c, t, 20), rv60 = rv(c, t, 60);
    const bi = benchIdx.get(bars[t].date);
    const rsBench = bi !== undefined && bi >= 20 ? pct(c[t], c[t - 20]) - pct(bench.get(benchDates[bi])!, bench.get(benchDates[bi - 20])!) : null;
    const vi = vixIdx.get(bars[t].date);
    const vixNow = vi !== undefined ? vix.get(vixDates[vi])! : null;
    const vix5 = vi !== undefined && vi >= 5 ? pct(vixNow!, vix.get(vixDates[vi - 5])!) : null;
    const eng = predict(featuresAt(bars.slice(Math.max(0, t - 260), t + 1), h));
    const x: Array<number | null> = [
      pct(c[t], c[t - 1]), pct(c[t], c[t - 5]), pct(c[t], c[t - 20]), pct(c[t], c[t - 45]), pct(c[t], c[t - 90]),
      (c[t] - s20) / atr, (c[t] - s50) / atr, (c[t] - s200) / atr, (atr / c[t]) * 100, rv20, rv20 && rv60 ? rv20 / rv60 : null,
      hi > lo ? (c[t] - lo) / (hi - lo) : null, c[t] > priorHi ? 1 : c[t] < priorLo ? -1 : 0, (up - dn) / 10, pct(bars[t].open, c[t - 1]), pct(c[t], bars[t].open),
      g + l > 0 ? 100 * (g / (g + l)) : 50, streak, pct(c[t], c[t - 5]) - pct(c[t], c[t - 20]) / 4, segment === "STOCK" ? rsBench : null, vixNow, vix5, eng.probabilityUp,
    ];
    void back;
    const ret = pct(c[t + h], c[t]);
    out.push({ symbol, segment, date: bars[t].date, year: Number(bars[t].date.slice(0, 4)), x, ret, hurdle: rv20 ? 0.5 * rv20 * Math.sqrt(h / 252) * 100 : NaN, engineDir: eng.direction });
  }
  return out;
}

// --- logistic regression (IRLS, L2) ------------------------------------------------------------------------------

export interface Model { cols: number[]; mean: number[]; sd: number[]; w: number[] }

function design(rows: Row[], cols: number[], mean: number[], sd: number[]) {
  return rows.map((r) => [1, ...cols.map((c, j) => { const v = r.x[c]; return v === null || !Number.isFinite(v) ? 0 : Math.max(-5, Math.min(5, (v - mean[j]) / (sd[j] || 1))); })]);
}
export function fit(rows: Row[], y: number[], cols: number[], l2 = 1): Model {
  const mean = cols.map((c) => { const v = rows.map((r) => r.x[c]).filter((x): x is number => x !== null && Number.isFinite(x)); return v.reduce((a, x) => a + x, 0) / (v.length || 1); });
  const sd = cols.map((c, j) => { const v = rows.map((r) => r.x[c]).filter((x): x is number => x !== null && Number.isFinite(x)); return Math.sqrt(v.reduce((a, x) => a + (x - mean[j]) ** 2, 0) / (v.length || 1)); });
  const X = design(rows, cols, mean, sd);
  const p = cols.length + 1;
  let w = new Array(p).fill(0);
  for (let it = 0; it < 12; it++) {
    const H = Array.from({ length: p }, () => new Array(p).fill(0)), g = new Array(p).fill(0);
    for (let i = 0; i < X.length; i++) {
      const z = X[i].reduce((a, v, j) => a + v * w[j], 0), mu = 1 / (1 + Math.exp(-z)), wt = mu * (1 - mu);
      for (let j = 0; j < p; j++) { g[j] += (y[i] - mu) * X[i][j]; for (let k = j; k < p; k++) H[j][k] += wt * X[i][j] * X[i][k]; }
    }
    for (let j = 0; j < p; j++) { for (let k = 0; k < j; k++) H[j][k] = H[k][j]; if (j > 0) { H[j][j] += l2; g[j] -= l2 * w[j]; } }
    const step = solve(H, g);
    w = w.map((v, j) => v + step[j]);
    if (Math.max(...step.map(Math.abs)) < 1e-6) break;
  }
  return { cols, mean, sd, w };
}
export function score(m: Model, rows: Row[]): number[] {
  return design(rows, m.cols, m.mean, m.sd).map((x) => 1 / (1 + Math.exp(-x.reduce((a, v, j) => a + v * m.w[j], 0))));
}
function solve(A: number[][], b: number[]): number[] {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let piv = i; for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[piv][i])) piv = k;
    [M[i], M[piv]] = [M[piv], M[i]];
    const d = M[i][i] || 1e-12;
    for (let k = i + 1; k < n; k++) { const f = M[k][i] / d; for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j]; }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let s = M[i][n]; for (let j = i + 1; j < n; j++) s -= M[i][j] * x[j]; x[i] = s / (M[i][i] || 1e-12); }
  return x;
}
export function auc(scores: number[], y: number[]): number | null {
  const idx = scores.map((s, i) => ({ s, y: y[i] })).sort((a, b) => a.s - b.s);
  const pos = y.filter((v) => v === 1).length, neg = y.length - pos;
  if (!pos || !neg) return null;
  let rank = 0, sumPos = 0;
  for (let i = 0; i < idx.length; ) { let j = i; while (j < idx.length && idx[j].s === idx[i].s) j++; const r = (i + j + 1) / 2; for (let k = i; k < j; k++) if (idx[k].y === 1) sumPos += r; rank = j; i = j; }
  void rank;
  return (sumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

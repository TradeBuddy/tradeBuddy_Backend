import type { Bar } from "../types/futures.types.js";
import { ema } from "../indicators/series.js";
import { classifyRegime, sectorRegime, type RegimeRead, type V6Regime } from "./regimeEngine.js";

/**
 * One trading day's regime snapshot (pure): the overall index (NIFTY), every sector and every instrument, from daily bars
 * that closed BEFORE `date` (filtered here - callers may pass the full history). Shared by the research script
 * (scripts/futuresV6Regimes.ts) and the live shadow radar so both classify identically.
 */
export interface SnapshotInput {
  date: string; // YYYY-MM-DD (IST)
  daily: Map<string, Bar[]>; // spot daily bars per underlying, sorted
  segment: Map<string, "INDEX" | "STOCK">;
  vix: Bar[];
  /** High-impact event name for (date, symbol), or null. */
  eventFor: (symbol: string) => string | null;
  sectorOf: (symbol: string) => string | null | undefined;
  indexSymbol?: string;
}
export interface Snapshot { index: RegimeRead; sectors: Map<string, { regime: V6Regime; reasons: string[] }>; instruments: Map<string, RegimeRead>; breadthPct: number | null }

const IST = 19_800_000;
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const before = (bars: Bar[], d: string) => bars.filter((b) => istDate(b.time) < d).slice(-400);
const ret20 = (bars: Bar[]) => (bars.length > 21 ? (100 * (bars[bars.length - 1].close - bars[bars.length - 21].close)) / bars[bars.length - 21].close : null);

export function snapshotForDate(i: SnapshotInput): Snapshot {
  const idx = i.indexSymbol ?? "NIFTY";
  const stocks = [...i.daily.entries()].filter(([s]) => i.segment.get(s) === "STOCK").map(([, b]) => before(b, i.date));
  const above = stocks.filter((b) => { const e = ema(b.map((x) => x.close), 50); const v = e[e.length - 1]; return b.length >= 50 && typeof v === "number" && b[b.length - 1].close > v; }).length;
  const breadthPct = stocks.length ? (100 * above) / stocks.length : null;
  const vb = before(i.vix, i.date), vLast = vb[vb.length - 1]?.close ?? null;
  const vPct = vLast !== null && vb.length > 60 ? (100 * vb.slice(-251, -1).filter((x) => x.close < vLast).length) / Math.min(250, vb.length - 1) : null;
  const idxBars = before(i.daily.get(idx) ?? [], i.date);
  const idxRet = ret20(idxBars);
  const index = classifyRegime(idxBars, { event: i.eventFor(idx), breadthPct, vix: vLast === null ? null : { value: vLast, percentile: vPct } });
  const instruments = new Map<string, RegimeRead>();
  for (const [sym, bars] of i.daily) {
    const b = before(bars, i.date);
    const r = ret20(b);
    instruments.set(sym, classifyRegime(b, { event: i.eventFor(sym), relativeStrengthPct: sym === idx || r === null || idxRet === null ? null : r - idxRet }));
  }
  const bySector = new Map<string, Array<{ symbol: string; regime: V6Regime }>>();
  for (const [sym, read] of instruments) {
    const s = i.sectorOf(sym);
    if (s) bySector.set(s, [...(bySector.get(s) ?? []), { symbol: sym, regime: read.regime }]);
  }
  const sectors = new Map([...bySector].map(([s, members]) => [s, sectorRegime(members)]));
  return { index, sectors, instruments, breadthPct };
}

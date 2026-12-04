/**
 * Futures loss-prevention experiments (research only - never changes live behaviour).
 *
 * Each strategy is replayed on its own through the production engine (no market-trend filter, so the filter can be
 * measured), then every rule is tested as an independent experiment against the same baseline trades:
 *   entry filters (late entry, RSI exhaustion, breakout distance, relative volume, candle body, market / relative-strength
 *   alignment, volatility), stop variants (ATR 1.5-3.0, swing structure), exits (1R, 1.5R, 2R, net break-even, ATR /
 *   structure trailing, partial, setup invalidation) and a pullback / retest entry.
 *
 * Protocol (no holdout peeking): DISCOVERY = scans before HOLDOUT_FROM, HOLDOUT = from then on. A variant is ADOPTED only
 * if, on discovery alone, it improves average net R overall AND in at least 3 of 4 chronological discovery windows,
 * and keeps at least 40% of the trades. Holdout results are reported, never used to choose. X12 combines the adopted
 * entry filters with the adopted stop / exit, decided per style + side, and is judged once on the holdout and against
 * the full acceptance rules (100 trades, PF >= 1.3, avg >= +0.10R, 5 of 6 windows profitable, positive holdout).
 *
 * Data limits stated in the output: spot candles stand in for futures prices (basis 0, assumed spread), no OI or
 * sector history (those filters are reported as not testable), no historical expiry calendar.
 *
 *   npx tsx scripts/futuresExperiments.ts [SWING,POSITIONAL,INTRADAY]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Recommendation, type Scenario, type SimulatedTrade } from "../src/modules/futures/replay/simulate.js";
import { marketTrendSeries } from "../src/modules/futures/calculations/regime.js";
import { sectorOf, SECTORS } from "../src/services/sector.service.js";

const DAY = 86_400_000;
const HISTORY_DAYS = 1900;
const HOLDOUT_FROM = Date.parse("2026-08-01T00:00:00+05:30");
const STRATEGIES = ["FUT-01", "FUT-03", "FUT-04", "FUT-05", "FUT-06", "FUT-09", "FUT-10", "FUT-11"];
const BREAKOUT = new Set(["FUT-04", "FUT-09", "FUT-11"]);
const PRIORITY = ["SWING:FUT-09:BUY", "SWING:FUT-10:BUY", "SWING:FUT-11:BUY", "SWING:FUT-09:SELL", "POSITIONAL:FUT-05:SELL"];

const now = Date.now();
const radarBase = radarConfigSchema.parse({});
const radar = { ...radarBase, marketTrendFilter: { ...radarBase.marketTrendFilter, enabled: false } };
const bt = backtestConfigSchema.parse({});
const profiles = (process.argv[2]?.split(",") ?? ["SWING", "POSITIONAL", "INTRADAY"]) as Profile[];
const outDir = path.join("storage", "futures-experiments", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });

// --- data ----------------------------------------------------------------------------------------------------------
const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - HISTORY_DAYS * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const events = await repo.findHighImpactEvents(new Date(now - HISTORY_DAYS * DAY), new Date(now + DAY));
const windowMs = radar.eventWindowHours * 3_600_000;
const eventAt = (t: number, u: string) => {
  const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= windowMs && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
  return { available: true, blockingEvent: hit ? hit.name : null };
};
// V4 data categories with point-in-time history: sector members' daily bars, India VIX, the stored economic calendar.
const dailyBy = new Map<string, { bars: Bar[]; close: number[] }>();
for (const c of contracts) {
  const id = ids.get(c.spotInstrumentKey!);
  if (!id || dailyBy.has(c.underlying)) continue;
  const bars = await load(id, "day", c.segment === "STOCK");
  dailyBy.set(c.underlying, { bars, close: bars.map((b) => barCloseTime(b.time, "day")) });
}
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vixDaily = vixId ? await load(vixId, "day", false) : [];
const vixClose = vixDaily.map((b) => barCloseTime(b.time, "day"));
const allEvents = await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, riskLevel: true, marketsAffected: true } });
const eventTimes = allEvents.map((e) => ({ t: e.startDate.getTime(), high: e.riskLevel === "HIGH", markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const ret20 = (sym: string, t: number): number | null => {
  const d = dailyBy.get(sym); if (!d) return null;
  const j = closedIdx(d.close, t);
  return j >= 20 ? d.bars[j].close / d.bars[j - 20].close - 1 : null;
};
const sectorRet20 = (sym: string, t: number): number | null => {
  const sec = sectorOf(sym); if (!sec) return null;
  const rs = (SECTORS[sec] ?? []).filter((m) => m !== sym && !m.includes("NIFTY")).map((m) => ret20(m, t)).filter((x): x is number => x !== null);
  return rs.length >= 3 ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
};
const HORIZON_MS: Record<string, number> = { INTRADAY: 6 * 3_600_000, SWING: 24 * 3_600_000, POSITIONAL: 72 * 3_600_000 };
const eventAhead = (t: number, profile: string, sym: string) => eventTimes.some((e) => e.t > t && e.t <= t + HORIZON_MS[profile] && (e.markets.length === 0 || e.markets.includes("MARKET") || e.markets.includes(sym)));
const NOT_TESTABLE = [
  ["B02", "Technical + company fundamentals", "no point-in-time fundamentals stored (no data source connected)"],
  ["B03", "Technical + news sentiment", "news is only kept in memory - no stored history, no sentiment"],
  ["B06", "Technical + institutional activity", "no FII/DII, bulk/block deal or delivery history stored"],
  ["B07", "Technical + futures OI", "no historical futures OI (daily OI snapshots only started recently)"],
  ["B08", "Technical + options positioning", "no stored historical option OI / PCR"],
  ["B09", "Technical + global markets", "no global index / currency / commodity history; India VIX tested instead (B09v)"],
];
const niftyC = contracts.find((c) => c.underlying === "NIFTY")!;
const niftyDaily = await load(ids.get(niftyC.spotInstrumentKey!)!, "day", false);
const niftyClose = niftyDaily.map((b) => barCloseTime(b.time, "day"));
const market = marketTrendSeries(niftyDaily, "NIFTY");
const closedIdx = (closes: number[], t: number) => { let lo = 0, hi = closes.length; while (lo < hi) { const m = (lo + hi) >> 1; if (closes[m] <= t) lo = m + 1; else hi = m; } return lo - 1; };

// --- per-trade context ----------------------------------------------------------------------------------------------
interface Ctx {
  rec: Recommendation; profile: Profile; strategy: string; side: "BUY" | "SELL"; dir: 1 | -1; t: number; holdout: boolean; segment: string;
  ext: number | null; rsi: number | null; rvol: number | null; body: number | null; counterWick: number | null; brk: number | null;
  mkt: number | null; rs: number | null; vol: string; swingStop: number | null;
  /** V4: sector 20-day return (equal-weight peers, excluding itself), contract vs sector, VIX 5-day change, event ahead. */
  secRet: number | null; rsSector: number | null; vixChg5: number | null; eventAhead: boolean;
  /** Re-simulate this setup under another scenario / recommendation (for the combined X12 test). */
  sim: (scn: Scenario, rec?: Recommendation) => SimulatedTrade | null;
  bars: Bar[];
}
interface Row { c: Ctx; trade: SimulatedTrade }
type Variant = { id: string; family: string; label: string; scenario?: Scenario; filter?: (c: Ctx) => boolean; recOf?: (c: Ctx, bars: Bar[]) => Recommendation | null };

const S0: Scenario = { id: "S0", label: "baseline", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const sc = (over: Partial<Scenario>): Scenario => ({ ...S0, ...over });
const VARIANTS: Variant[] = [
  { id: "X01", family: "BASE", label: "Original baseline (entry zone, original stop, T2)" },
  { id: "X02", family: "EXIT", label: "Target 1R", scenario: sc({ exit: { kind: "RR", value: 1 } }) },
  { id: "X03", family: "EXIT", label: "Target 1.5R", scenario: sc({ exit: { kind: "RR", value: 1.5 } }) },
  { id: "X03b", family: "EXIT", label: "Target 2R", scenario: sc({ exit: { kind: "RR", value: 2 } }) },
  { id: "X04", family: "EXIT", label: "Break-even (net of costs) after 1R", scenario: sc({ exit: { kind: "BREAKEVEN_NET" } }) },
  { id: "X04b", family: "EXIT", label: "Break-even (raw entry) after 1R", scenario: sc({ exit: { kind: "BREAKEVEN" } }) },
  ...[1.5, 2, 2.5, 3].map((m) => ({ id: `X05-${m}`, family: "STOP", label: `ATR stop ${m}x (target 2R)`, scenario: sc({ stop: { kind: "ATR", value: m } }) })),
  { id: "X06", family: "STOP", label: "Swing-structure stop (last 10 bars' extreme ∓ 0.1 ATR, target 2R)", recOf: (c) => withStop(c) },
  { id: "X07", family: "ENTRY", label: "Pullback / retest entry (0.5 ATR back toward the signal bar, within 3 bars)", recOf: (c, bars) => retest(c, bars) },
  { id: "X08", family: "FILTER", label: "Not against the NIFTY daily trend", filter: (c) => c.mkt === null || c.mkt !== -c.dir },
  { id: "X08b", family: "FILTER", label: "Only with the NIFTY daily trend", filter: (c) => c.mkt === c.dir },
  { id: "X09", family: "FILTER", label: "Relative strength vs NIFTY (20 days) in the trade's favour", filter: (c) => c.rs === null || c.dir * c.rs > 0 },
  { id: "X10", family: "EXIT", label: "Early exit on setup invalidation (close back through EMA21)", scenario: sc({ exit: { kind: "EMA" } }) },
  { id: "X11", family: "EXIT", label: "ATR trailing stop after 1R", scenario: sc({ exit: { kind: "TRAILING" } }) },
  { id: "X11b", family: "EXIT", label: "Structure trailing stop after 1R (5-bar swing)", scenario: sc({ exit: { kind: "STRUCTURE_TRAIL", value: 5 } }) },
  { id: "X11c", family: "EXIT", label: "Partial: half at 1R, rest at 2R, stop to entry", scenario: sc({ exit: { kind: "PARTIAL" } }) },
  ...[0.5, 0.75, 1.0].map((x) => ({ id: `F-EXT-${x}`, family: "FILTER", label: `Late entry: extension from EMA21 <= ${x} ATR`, filter: (c: Ctx) => c.ext === null || c.ext <= x })),
  { id: "F-RSI", family: "FILTER", label: "No momentum exhaustion (BUY RSI <= 70, SELL RSI >= 30)", filter: (c) => c.rsi === null || (c.dir === 1 ? c.rsi <= 70 : c.rsi >= 30) },
  ...[0.1, 0.2, 0.3].map((x) => ({ id: `F-BRK-${x}`, family: "FILTER", label: `Breakout close >= ${x} ATR beyond previous-day high/low (FUT-09)`, filter: (c: Ctx) => c.brk === null || c.brk >= x })),
  ...[1.0, 1.2, 1.5].map((x) => ({ id: `F-RVOL-${x}`, family: "FILTER", label: `Relative volume >= ${x}x (stocks; indices have no volume)`, filter: (c: Ctx) => c.rvol === null || c.rvol >= x })),
  { id: "F-BODY", family: "FILTER", label: "Strong candle: body >= 50% of range, counter-wick <= 30%", filter: (c) => c.body === null || (c.body >= 0.5 && (c.counterWick ?? 0) <= 0.3) },
  { id: "B04", family: "BFILTER", label: "Economic events: no high/medium-impact event inside the first holding window (6h / 24h / 72h)", filter: (c) => !c.eventAhead },
  { id: "B05", family: "BFILTER", label: "Sector: 20-day sector return in the trade's direction", filter: (c) => c.secRet === null || c.dir * c.secRet > 0 },
  { id: "B05b", family: "BFILTER", label: "Sector: contract stronger (BUY) / weaker (SELL) than its sector over 20 days", filter: (c) => c.rsSector === null || c.dir * c.rsSector > 0 },
  { id: "B09v", family: "BFILTER", label: "India VIX: not rising more than 10% over 5 days", filter: (c) => c.vixChg5 === null || c.vixChg5 <= 0.1 },
  { id: "F-VOL", family: "FILTER", label: "Not in extreme volatility (HIGH_VOLATILITY regime)", filter: (c) => c.vol !== "HIGH_VOLATILITY" },
];

function withStop(c: Ctx): Recommendation | null {
  if (c.swingStop === null) return null;
  const s = c.rec.scan;
  const risk = Math.abs(s.price - c.swingStop);
  if (risk <= 0) return null;
  return { ...c.rec, scan: { ...s, stop: c.swingStop, targets: [1, 2, 3].map((k) => s.price + c.dir * k * risk) } };
}
function retest(c: Ctx, bars: Bar[]): Recommendation | null {
  const s = c.rec.scan;
  const atr = s.indicators.atr;
  if (!atr) return null;
  const level = s.price - c.dir * 0.5 * atr;
  for (let k = s.barIndex + 1; k <= s.barIndex + 3 && k < bars.length; k++) {
    const b = bars[k];
    if (c.dir === 1 ? b.low <= level + 0.1 * atr : b.high >= level - 0.1 * atr) {
      if (c.dir * (level - s.stop!) <= 0) return null;
      return { ...c.rec, scan: { ...s, barIndex: k - 1, entryMin: level - 0.1 * atr, entryMax: level + 0.1 * atr } };
    }
  }
  return null;
}

// --- stats ----------------------------------------------------------------------------------------------------------
function stats(ts: SimulatedTrade[]) {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, pf: null as number | null, avgR: null as number | null, gross: 0, charges: 0, net: 0, ddR: 0 };
  const rs = ts.map((t) => t.rMultiple);
  const w = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0), l = -rs.filter((r) => r <= 0).reduce((a, b) => a + b, 0);
  let eq = 0, peak = 0, dd = 0;
  for (const t of [...ts].sort((a, b) => a.entryTime - b.entryTime)) { eq += t.rMultiple; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return {
    n, win: rs.filter((r) => r > 0).length / n, pf: l ? w / l : null, avgR: rs.reduce((a, b) => a + b, 0) / n,
    gross: ts.reduce((a, t) => a + t.grossPnl, 0), charges: ts.reduce((a, t) => a + t.charges, 0), net: ts.reduce((a, t) => a + t.netPnl, 0), ddR: dd,
  };
}
const windows = (ts: SimulatedTrade[], from: number, to: number, k: number) => {
  const sums = Array(k).fill(0), counts = Array(k).fill(0);
  for (const t of ts) { const i = Math.min(k - 1, Math.max(0, Math.floor(((t.entryTime - from) / (to - from)) * k))); sums[i] += t.rMultiple; counts[i]++; }
  return { sums, counts };
};

// --- run ------------------------------------------------------------------------------------------------------------
const rowsBy = new Map<string, Row[]>(); // `${profile}:${variant}` -> rows
const add = (k: string, r: Row) => { if (!rowsBy.has(k)) rowsBy.set(k, []); rowsBy.get(k)!.push(r); };
let period = { from: Infinity, to: 0 };

for (const profile of profiles) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const sets = STRATEGIES.map((id) => ({ key: id, enabled: [id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
  const started = Date.now();
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    if (!id) continue;
    const hasVolume = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hasVolume), confirmation: await load(id, tfs.confirmation, hasVolume), primary: await load(id, tfs.primary, hasVolume), daily: await load(id, "day", hasVolume) };
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets });
    const ctxSeries = seriesContext(bars.entry);
    const dailyClose = bars.daily.map((b) => barCloseTime(b.time, "day"));
    for (const strategy of STRATEGIES) {
      const { recommendations } = toRecommendations(bySet[strategy] ?? []);
      for (const rec of recommendations) {
        const s = rec.scan;
        const side = s.signal as "BUY" | "SELL";
        const dir = side === "BUY" ? 1 : -1;
        const atr = s.indicators.atr;
        const eb = bars.entry[s.barIndex];
        const range = eb.high - eb.low;
        const di = closedIdx(dailyClose, s.t);
        const ni = closedIdx(niftyClose, s.t);
        const ret = (arr: Bar[], j: number) => (j >= 20 ? arr[j].close / arr[j - 20].close - 1 : null);
        const symRet = di >= 0 ? ret(bars.daily, di) : null;
        const nRet = ni >= 0 ? ret(niftyDaily, ni) : null;
        const prevDay = di >= 0 ? bars.daily[di] : null;
        const look = bars.entry.slice(Math.max(0, s.barIndex - 9), s.barIndex + 1);
        const swingStop = atr && look.length ? (dir === 1 ? Math.min(...look.map((b) => b.low)) - 0.1 * atr : Math.max(...look.map((b) => b.high)) + 0.1 * atr) : null;
        const ctx: Ctx = {
          rec, profile, strategy, side, dir, t: s.t, holdout: s.t >= HOLDOUT_FROM, segment: c.segment,
          ext: atr && s.indicators.ema21 ? (dir * (s.price - s.indicators.ema21)) / atr : null,
          rsi: s.indicators.rsi, rvol: hasVolume ? s.indicators.rvol : null,
          body: range > 0 ? Math.abs(eb.close - eb.open) / range : null,
          counterWick: range > 0 ? (dir === 1 ? eb.high - Math.max(eb.open, eb.close) : Math.min(eb.open, eb.close) - eb.low) / range : null,
          brk: strategy === "FUT-09" && atr && prevDay ? (dir * (s.price - (dir === 1 ? prevDay.high : prevDay.low))) / atr : null,
          mkt: ni >= 0 ? market[ni]?.direction ?? null : null,
          rs: symRet !== null && nRet !== null ? symRet - nRet : null,
          vol: s.volatilityRegime,
          swingStop: swingStop !== null && dir * (s.price - swingStop) > 0 ? swingStop : null,
          secRet: sectorRet20(c.underlying, s.t),
          rsSector: (() => { const a = ret20(c.underlying, s.t), b = sectorRet20(c.underlying, s.t); return a !== null && b !== null ? a - b : null; })(),
          vixChg5: (() => { const j = closedIdx(vixClose, s.t); return j >= 5 ? vixDaily[j].close / vixDaily[j - 5].close - 1 : null; })(),
          eventAhead: eventAhead(s.t, profile, c.underlying),
          sim: (scn, r2) => simulate(r2 ?? rec, ctxSeries, c.lotSize, profile, scn, { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget }).trade,
          bars: bars.entry,
        };
        const cfgSim = { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget };
        const base = simulate(rec, ctxSeries, c.lotSize, profile, S0, cfgSim).trade;
        if (!base) continue;
        period = { from: Math.min(period.from, base.entryTime), to: Math.max(period.to, base.entryTime) };
        for (const v of VARIANTS) {
          if (v.filter) { if (v.filter(ctx)) add(`${profile}:${v.id}`, { c: ctx, trade: base }); continue; }
          if (v.recOf) { const r2 = v.recOf(ctx, bars.entry); const t2 = r2 ? simulate(r2, ctxSeries, c.lotSize, profile, S0, cfgSim).trade : null; if (t2) add(`${profile}:${v.id}`, { c: ctx, trade: t2 }); continue; }
          const tr = v.scenario ? simulate(rec, ctxSeries, c.lotSize, profile, v.scenario, cfgSim).trade : base;
          if (tr) add(`${profile}:${v.id}`, { c: ctx, trade: tr });
        }
      }
    }
  }
  console.log(`${profile}: scanned in ${Math.round((Date.now() - started) / 1000)}s, baseline trades ${rowsBy.get(`${profile}:X01`)?.length ?? 0}`);
}

// --- decisions (discovery only) ---------------------------------------------------------------------------------------
const csv = (rows: Array<Array<string | number | null>>) => rows.map((r) => r.map((v) => (v === null ? "" : typeof v === "number" ? (Number.isInteger(v) ? v : v.toFixed(3)) : `"${String(v).replace(/"/g, '""')}"`)).join(",")).join("\n");
const sel = (rows: Row[], f: (r: Row) => boolean) => rows.filter(f).map((r) => r.trade);
const discFrom = period.from, discTo = HOLDOUT_FROM;
const report: Record<string, unknown> = { period: { from: new Date(period.from).toISOString(), to: new Date(period.to).toISOString(), holdoutFrom: new Date(HOLDOUT_FROM).toISOString() } };
const expRows: Array<Array<string | number | null>> = [["style", "side", "experiment", "family", "label", "disc_n", "disc_avgR", "disc_windows_better", "kept_pct", "base_net", "new_net", "loss_reduction_pct", "holdout_n", "holdout_avgR", "holdout_base_avgR", "holdout_net", "decision"]];
const adopted = new Map<string, Variant[]>(); // `${profile}:${side}` -> adopted variants (filters + at most one stop + one exit/entry)

for (const profile of profiles) for (const side of ["BUY", "SELL"] as const) {
  const key = `${profile}:${side}`;
  const base = (rowsBy.get(`${profile}:X01`) ?? []).filter((r) => r.c.side === side);
  const bDisc = sel(base, (r) => !r.c.holdout), bHold = sel(base, (r) => r.c.holdout);
  const bS = stats(bDisc), bHS = stats(bHold), bAll = stats(base.map((r) => r.trade));
  const bW = windows(bDisc, discFrom, discTo, 4);
  const picks: Array<{ v: Variant; gain: number }> = [];
  for (const v of VARIANTS) {
    if (v.id === "X01") continue;
    const rows = (rowsBy.get(`${profile}:${v.id}`) ?? []).filter((r) => r.c.side === side);
    const d = sel(rows, (r) => !r.c.holdout), h = sel(rows, (r) => r.c.holdout);
    const dS = stats(d), hS = stats(h), all = stats(rows.map((r) => r.trade));
    const w = windows(d, discFrom, discTo, 4);
    // Per-window comparison on average R (a window with no trades in either counts as not better).
    const better = w.sums.filter((s, i) => w.counts[i] > 0 && bW.counts[i] > 0 && s / w.counts[i] > bW.sums[i] / bW.counts[i]).length;
    const kept = bDisc.length ? dS.n / bDisc.length : 0;
    const gain = (dS.avgR ?? -9) - (bS.avgR ?? 0);
    const ok = dS.n >= 30 && gain > 0 && better >= 3 && kept >= 0.4;
    if (ok) picks.push({ v, gain });
    const lossReduction = bAll.net < 0 ? ((all.net - bAll.net) / -bAll.net) * 100 : null;
    expRows.push([profile, side, v.id, v.family, v.label, dS.n, dS.avgR, `${better}/4`, kept * 100, bAll.net, all.net, lossReduction, hS.n, hS.avgR, bHS.avgR, hS.net, ok ? "ADOPT (discovery)" : "REJECT"]);
  }
  // At most one variant per non-filter family (the biggest discovery gain); every passing filter.
  const chosen: Variant[] = [];
  for (const fam of ["STOP", "EXIT", "ENTRY"]) { const best = picks.filter((p) => p.v.family === fam).sort((a, b) => b.gain - a.gain)[0]; if (best) chosen.push(best.v); }
  // Filters of the same kind (EXT / BRK / RVOL thresholds): keep the best one.
  const filterKinds = new Map<string, { v: Variant; gain: number }>();
  for (const p of picks.filter((p) => p.v.family === "FILTER" || p.v.family === "BFILTER")) { const kind = p.v.id.replace(/-[\d.]+$/, "").replace(/b$/, ""); const cur = filterKinds.get(kind); if (!cur || p.gain > cur.gain) filterKinds.set(kind, p); }
  chosen.push(...[...filterKinds.values()].map((p) => p.v));
  adopted.set(key, chosen);
}

// --- X12: combined adopted improvements, re-simulated -------------------------------------------------------------------
// Rows passing every adopted filter, re-simulated once with the adopted stop AND exit (and entry variant, if any).
const combined = new Map<string, Row[]>();
/** B10: baseline trades passing every adopted V4 data-category filter (no execution changes). */
const combinedB = new Map<string, Row[]>();
const bAdopted = new Map<string, string[]>();
for (const [key, chosen] of adopted) {
  const [profile, side] = key.split(":");
  const filters = chosen.filter((v) => v.family === "FILTER");
  const bFilters = chosen.filter((v) => v.family === "BFILTER");
  combinedB.set(key, (rowsBy.get(`${profile}:X01`) ?? []).filter((r) => r.c.side === side && bFilters.every((f) => f.filter!(r.c))));
  bAdopted.set(key, bFilters.map((f) => f.id));
  const stopV = chosen.find((v) => v.family === "STOP");
  const exitV = chosen.find((v) => v.family === "EXIT");
  const entryV = chosen.find((v) => v.family === "ENTRY");
  const scn: Scenario = { ...S0, ...(stopV?.scenario ? { stop: stopV.scenario.stop } : {}), ...(exitV?.scenario ? { exit: exitV.scenario.exit } : {}) };
  const out: Row[] = [];
  for (const r of (rowsBy.get(`${profile}:X01`) ?? []).filter((r) => r.c.side === side && filters.every((f) => f.filter!(r.c)))) {
    let rec: Recommendation | null = r.c.rec;
    if (stopV?.recOf) rec = stopV.recOf(r.c, r.c.bars);
    if (rec && entryV?.recOf) rec = entryV.recOf({ ...r.c, rec }, r.c.bars);
    const t = rec ? r.c.sim(scn, rec) : null;
    if (t) out.push({ c: r.c, trade: t });
  }
  combined.set(key, out);
}

// --- strategy table + acceptance ------------------------------------------------------------------------------------
const stratRows: Array<Array<string | number | null>> = [["strategy", "side", "style", "set", "trades", "win_pct", "pf", "gross", "charges", "net", "avgR", "maxDD_R", "oos_n", "oos_net", "oos_avgR", "windows_profitable", "status", "why"]];
const accept = (ts: SimulatedTrade[]) => {
  const s = stats(ts), oos = stats(ts.filter((t) => t.entryTime >= HOLDOUT_FROM));
  const w = windows(ts, period.from, period.to + 1, 6);
  const prof = w.sums.filter((v) => v > 0).length;
  const fails: string[] = [];
  if (s.n < 100) fails.push(`${s.n} trades (< 100)`);
  if ((s.pf ?? 0) < 1.3) fails.push(`PF ${s.pf?.toFixed(2) ?? "-"} (< 1.30)`);
  if ((s.avgR ?? -1) < 0.1) fails.push(`avg ${s.avgR?.toFixed(3) ?? "-"}R (< +0.10R)`);
  if (prof < 5) fails.push(`${prof}/6 windows profitable (< 5)`);
  if (oos.net <= 0) fails.push(`holdout net ₹${Math.round(oos.net).toLocaleString("en-IN")} (not positive)`);
  return { s, oos, prof, status: fails.length === 0 ? "PASSES BACKTEST (still needs 30+ forward paper trades)" : s.n < 30 ? "INSUFFICIENT DATA" : (s.avgR ?? 0) < 0 ? "AVOID" : "RESEARCH", why: fails.join("; ") || "all historical acceptance checks pass" };
};
for (const profile of profiles) for (const strategy of STRATEGIES) for (const side of ["BUY", "SELL"] as const) {
  for (const [set, rows] of [["baseline", (rowsBy.get(`${profile}:X01`) ?? [])], ["X12 combined", combined.get(`${profile}:${side}`) ?? []], ["B10 combined", combinedB.get(`${profile}:${side}`) ?? []]] as const) {
    const ts = rows.filter((r) => r.c.strategy === strategy && r.c.side === side).map((r) => r.trade);
    if (!ts.length) continue;
    const a = accept(ts);
    stratRows.push([strategy, side, profile, set, a.s.n, (a.s.win ?? 0) * 100, a.s.pf, a.s.gross, a.s.charges, a.s.net, a.s.avgR, a.s.ddR, a.oos.n, a.oos.net, a.oos.avgR, `${a.prof}/6`, a.status, a.why]);
  }
}

// --- losing-trade failure patterns (baseline) ---------------------------------------------------------------------------
const lossRows: Array<Array<string | number | null>> = [["style", "side", "pattern", "evidence", "count", "share_of_losses_pct"]];
const failPatterns = (r: Row, bars: number) => {
  const t = r.trade, tags: Array<[string, string]> = [];
  if (t.grossPnl > 0) tags.push(["Excessive costs", "MEASURED: gross profit, net loss after charges"]);
  if (t.gapThroughStop) tags.push(["Overnight gap / gap through stop", "MEASURED: exit at a bar's open beyond the stop"]);
  if (t.mfeR >= 1) tags.push(["Profit reversal (reached 1R, closed at a loss)", "MEASURED: MFE >= 1R"]);
  if ((t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && t.mfeR < 0.25) tags.push(["Incorrect direction (never moved 0.25R in favour)", "MEASURED: MFE < 0.25R before the stop"]);
  if ((t.exitReason === "TIME" || t.exitReason === "END_OF_DATA" || t.exitReason === "SESSION_END") && t.mfeR >= 0.5) tags.push(["Target too ambitious (0.5R+ in favour, target not reached in time)", "MEASURED: time exit after MFE >= 0.5R"]);
  if (r.c.mkt === -r.c.dir) tags.push(["Market trend conflict", "INFERRED: entry against the NIFTY daily trend"]);
  if (r.c.ext !== null && r.c.ext > 1) tags.push(["Late entry", "INFERRED: entry > 1 ATR beyond EMA21"]);
  if (BREAKOUT.has(r.c.strategy) && (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && (t.barsToStop ?? 99) <= 3 && t.mfeR < 0.5) tags.push(["False breakout", "INFERRED: breakout strategy stopped within 3 bars, MFE < 0.5R"]);
  if ((t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && t.maeR <= 1.2 && t.mfeR >= 0.25 && t.mfeR < 1) tags.push(["Stop hit during normal volatility", "INFERRED: moved 0.25-1R in favour, then the stop (MAE <= 1.2R)"]);
  void bars;
  return tags;
};
for (const profile of profiles) for (const side of ["BUY", "SELL"] as const) {
  const losers = (rowsBy.get(`${profile}:X01`) ?? []).filter((r) => r.c.side === side && r.trade.netPnl < 0);
  const counts = new Map<string, { evidence: string; n: number }>();
  let untagged = 0;
  for (const r of losers) { const tags = failPatterns(r, 0); if (!tags.length) untagged++; for (const [p, e] of tags) { const x = counts.get(p) ?? { evidence: e, n: 0 }; x.n++; counts.set(p, x); } }
  for (const [p, x] of [...counts.entries()].sort((a, b) => b[1].n - a[1].n)) lossRows.push([profile, side, p, x.evidence, x.n, losers.length ? (x.n / losers.length) * 100 : 0]);
  lossRows.push([profile, side, "No single pattern (ordinary stop-out)", "MEASURED: none of the above", untagged, losers.length ? (untagged / losers.length) * 100 : 0]);
}

// --- trade history (baseline + X12) ---------------------------------------------------------------------------------------
const tradeRows: Array<Array<string | number | null>> = [["set", "date", "style", "contract", "strategy", "side", "entry", "stop", "target", "exit", "exit_reason", "gross", "charges", "net", "R", "mfeR", "maeR", "holdout"]];
for (const [set, src] of [["baseline", [...rowsBy.entries()].filter(([k]) => k.endsWith(":X01")).flatMap(([, v]) => v)], ["X12", [...combined.values()].flat()], ["B10", [...combinedB.values()].flat()]] as const) {
  for (const r of [...src].sort((a, b) => a.trade.entryTime - b.trade.entryTime)) {
    const t = r.trade;
    tradeRows.push([set, new Date(t.entryTime + 19_800_000).toISOString().slice(0, 16).replace("T", " "), r.c.profile, t.symbol, t.strategyId, t.side, t.entryPrice, t.stop, t.target, t.exitPrice, t.exitReason, t.grossPnl, t.charges, t.netPnl, t.rMultiple, t.mfeR, t.maeR, r.c.holdout ? "Y" : "N"]);
  }
}

writeFileSync(path.join(outDir, "experiments.csv"), csv(expRows));
writeFileSync(path.join(outDir, "strategies.csv"), csv(stratRows));
writeFileSync(path.join(outDir, "losing_trades_patterns.csv"), csv(lossRows));
writeFileSync(path.join(outDir, "trades.csv"), csv(tradeRows));
report.adopted = Object.fromEntries([...adopted].map(([k, v]) => [k, v.map((x) => `${x.id} ${x.label}`)]));
report.priority = PRIORITY;
report.b10Adopted = Object.fromEntries(bAdopted);
report.notTestable = NOT_TESTABLE;
writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(report, null, 2));
console.log(`written ${outDir}`);
console.log(JSON.stringify(report, null, 2));
await prisma.$disconnect();

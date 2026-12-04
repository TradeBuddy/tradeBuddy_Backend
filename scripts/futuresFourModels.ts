/**
 * Four research models on identical eligible periods, instruments, contract, costs and capital rules (research only):
 *   M1  spot-generated signals, spot execution            (the original backtest)
 *   M2  spot-generated signals, actual futures execution  (what the live radar does: spot charts, futures fills)
 *   M3  futures-generated signals, actual futures execution (every timeframe from the futures contract's own candles)
 *   M4  hybrid: DAILY and WEEKLY trend timeframes from the underlying's real spot candles (years of history, no
 *       invented bars - continuous futures would need expired contracts = Upstox Plus); every other timeframe (entry,
 *       intraday confirmation, VWAP, volume, OI, basis), the stop / targets and the execution from the actual futures
 *       contract. This removes the 60-daily-bar (Swing) and 60-weekly-bar (Positional) warm-up limits of M3.
 *
 * Eligible period per instrument and style = from the first bar at which every FUTURES timeframe M4 uses has the
 * engine's 60 closed bars (Intraday: the same instant as M3). M1 / M2 / M4 (and M3 where it can run) use exactly that
 * period. M3 Swing / Positional = DATA_UNAVAILABLE (fewer than 60 futures daily / weekly bars).
 *
 * Every model's scans get the same point-in-time futures context (historical OI and OI build-up, futures change,
 * fair-value deviation, sector read - src/modules/futures/replay/historicalContext.ts), so FUT-02 / FUT-14 / FUT-15 /
 * FUT-16 can fire wherever that data exists. Unchanged strategies, thresholds and gates (production radar config, live
 * filters ON, research-replay READY), each of the 16 strategies on its own.
 *
 * Identical period per instrument and style: from the first bar at which the FUTURES contract has the engine's 60 closed
 * bars on every timeframe (M3's warm-up) - applied to all three models. Contract: the listed contract with the longest
 * history (Dec 2026). Execution rules / costs as scripts/futuresActualBacktest.ts.
 *
 *   npx tsx scripts/futuresThreeModels.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { signalsConfigSchema } from "../src/modules/futures/configurations/signals.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { marketDataConfigSchema } from "../src/modules/futures/configurations/marketData.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Recommendation, type Scenario } from "../src/modules/futures/replay/simulate.js";
import { futuresContextAt, lastClosedMinute, sectorReadAt, type CandleOI } from "../src/modules/futures/replay/historicalContext.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";
import { sectorOf } from "../src/services/sector.service.js";

const DAY = 86_400_000, IST = 19_800_000;
const now = Date.now();
const radar = radarConfigSchema.parse({});
const sig = signalsConfigSchema.parse({});
const bt = backtestConfigSchema.parse({});
const md = marketDataConfigSchema.parse({});
const SLIP = 2 / 10_000;
const R = { brokerage: 20, exchange: 0.00173, sebi: 0.0001, stampBuy: 0.002, sttSell: 0.05, gst: 18 };
const TF_MIN: Record<string, number> = { "15minute": 15, "1hour": 60, "4hour": 240 };
const S0: Scenario = { id: "V1", label: "V1", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const out = path.join("storage", "futures-four-models", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const ist = (t: number) => new Date(t + IST).toISOString().slice(0, 16).replace("T", " ");
const cost = (side: "BUY" | "SELL", turnover: number) => {
  const b = R.brokerage, ex = (turnover * R.exchange) / 100, se = (turnover * R.sebi) / 100;
  return b + ex + se + (side === "SELL" ? (turnover * R.sttSell) / 100 : (turnover * R.stampBuy) / 100) + ((b + ex + se) * R.gst) / 100;
};

// ------------------------------------------------------------------------------------------------ data
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const spotIds = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const futRows = await prisma.instrument.findMany({ where: { instrumentKey: { in: contracts.map((c) => c.instrumentKey) } }, select: { id: true, instrumentKey: true } });
const futIds = new Map(futRows.map((r) => [r.instrumentKey, r.id]));
const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}:${hasVolume}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
async function minutesOf(id: string): Promise<CandleOI[]> {
  const rows = await prisma.candle.findMany({ where: { instrumentId: id, interval: "1minute", timestamp: { gte: new Date(Date.parse("2026-09-25")) } }, orderBy: { timestamp: "asc" },
    select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true } });
  return rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) }))
    .filter((b) => b.time + 60_000 <= now);
}
async function dailyOI(id: string): Promise<CandleOI[]> {
  const rows = await prisma.candle.findMany({ where: { instrumentId: id, interval: "day" }, orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true } });
  return rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) }))
    .filter((b) => istDate(b.time) < istDate(now));
}
const spotMin = new Map<string, CandleOI[]>();
for (const c of contracts) { const id = spotIds.get(c.spotInstrumentKey!); if (id && !spotMin.has(c.underlying)) spotMin.set(c.underlying, await minutesOf(id)); }
const events = await repo.findHighImpactEvents(new Date(now - 1900 * DAY), new Date(now + DAY));
const eventAt = (t: number, u: string) => {
  const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= radar.eventWindowHours * 3_600_000 && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
  return { available: true, blockingEvent: hit ? hit.name : null };
};
const niftyId = spotIds.get(contracts.find((c) => c.underlying === "NIFTY")?.spotInstrumentKey ?? "");
const marketDaily = niftyId ? await load(niftyId, "day", false) : undefined;
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, name: true, marketsAffected: true } }))
  .map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vixDaily = vixId ? await load(vixId, "day", false) : [];

// ------------------------------------------------------------------------------------------------ execution on futures 1-minute
type Row = Record<string, string | number | null>;
function futuresExec(rec: Recommendation, fb: CandleOI[], profile: Profile, lot: number) {
  const s = rec.scan, dir = s.signal === "BUY" ? 1 : -1;
  const tfMin = TF_MIN[PROFILE_TIMEFRAMES[profile].entry];
  const validMs = sig.entryValidityBars[profile] * tfMin * 60_000, maxMinutes = bt.maxHoldingBars[profile] * tfMin;
  const k = lastClosedMinute(fb, s.t);
  if (k < 0 || s.t - (fb[k].time + 60_000) > 30 * 60_000) return { status: "DATA_UNAVAILABLE" } as Row;
  const basis = fb[k].close - s.price;
  const lo = s.entryMin! + basis, hi = (s.entryMax ?? s.entryMin!) + basis, stop = s.stop! + basis, t1 = s.targets[0] + basis, t2 = s.targets[1] + basis;
  const k5 = lastClosedMinute(fb, s.t + 5 * tfMin * 60_000);
  const dir5 = s.t + 5 * tfMin * 60_000 <= now && k5 > k ? (dir * (fb[k5].close - fb[k].close) > 0 ? 1 : 0) : null;
  let f = -1;
  for (let j = k + 1; j < fb.length && fb[j].time < s.t + validMs; j++) if (fb[j].low <= hi && fb[j].high >= lo) { f = j; break; }
  if (f < 0) return { status: "NOT FILLED", dir5 } as Row;
  const b0 = fb[f];
  const raw = b0.open >= lo && b0.open <= hi ? b0.open : dir === 1 ? (b0.open > hi ? hi : lo) : (b0.open < lo ? lo : hi);
  const fill = raw * (1 + dir * SLIP);
  if (!(dir * (fill - stop) > 0)) return { status: "NOT FILLED", dir5 } as Row;
  const risk = Math.abs(fill - stop);
  let exit: { price: number; reason: string; j: number } | null = null, mfe = 0, mae = 0;
  for (let j = f; j < fb.length && !exit; j++) {
    const b = fb[j];
    if (j > f && dir * (b.open - stop) <= 0) { exit = { price: b.open, reason: "STOP", j }; break; }
    mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - fill)) / risk);
    mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - fill)) / risk);
    const sh = dir === 1 ? b.low <= stop : b.high >= stop, th = dir === 1 ? b.high >= t2 : b.low <= t2;
    if (sh) { exit = { price: stop, reason: "STOP", j }; break; }
    if (th) { exit = { price: t2, reason: "TARGET", j }; break; }
    const lastOfDay = j + 1 >= fb.length || istDate(fb[j + 1].time) !== istDate(b.time);
    if (profile === "INTRADAY" && lastOfDay && (j + 1 < fb.length || istDate(b.time) !== istDate(now))) { exit = { price: b.close, reason: "SESSION_END", j }; break; }
    if (j - f + 1 >= maxMinutes) { exit = { price: b.close, reason: "TIME", j }; break; }
  }
  const last = fb[fb.length - 1];
  const xf = (exit ? exit.price : last.close) * (1 - dir * SLIP);
  const gross = dir * (xf - fill) * lot;
  const ch = cost(dir === 1 ? "BUY" : "SELL", fill * lot) + cost(dir === 1 ? "SELL" : "BUY", xf * lot);
  return { status: exit ? "CLOSED" : "OPEN", fill_time: ist(b0.time), exit_time: ist(exit ? fb[exit.j].time : last.time), entry: +fill.toFixed(2), stop: +stop.toFixed(2), exit: +xf.toFixed(2),
    exit_reason: exit ? exit.reason : "still open", gross: +gross.toFixed(2), charges: +ch.toFixed(2), net: +(gross - ch).toFixed(2), R: +((gross - ch) / (risk * lot)).toFixed(3),
    mfeR: +mfe.toFixed(3), maeR: +mae.toFixed(3), dir5, basis: +basis.toFixed(2) } as Row;
}

// ------------------------------------------------------------------------------------------------ run
const rows: Row[] = [];
const ctxStats: Row[] = [];
const overlap: Row[] = [];
const sets = ALL_STRATEGIES.map((s) => ({ key: s.id, enabled: [s.id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
for (const profile of ["INTRADAY", "SWING", "POSITIONAL"] as Profile[]) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const t0 = Date.now();
  for (const c of contracts) {
    const sid = spotIds.get(c.spotInstrumentKey!), fid = futIds.get(c.instrumentKey);
    if (!sid || !fid) continue;
    const hasVolume = c.segment === "STOCK";
    const spot = { entry: await load(sid, tfs.entry, hasVolume), confirmation: await load(sid, tfs.confirmation, hasVolume), primary: await load(sid, tfs.primary, hasVolume), daily: await load(sid, "day", hasVolume) };
    // futures contracts trade volume for indices too -> volume-based indicators (RVOL, VWAP) are real on futures charts
    const fut = { entry: await load(fid, tfs.entry, true), confirmation: await load(fid, tfs.confirmation, true), primary: await load(fid, tfs.primary, true), daily: await load(fid, "day", true) };
    // M4 hybrid: daily / weekly roles from spot, every intraday timeframe from the futures contract
    const isHtf = (tf: Timeframe) => tf === "day" || tf === "week";
    const hyb = {
      entry: isHtf(tfs.entry) ? spot.entry : fut.entry,
      confirmation: isHtf(tfs.confirmation) ? spot.confirmation : fut.confirmation,
      primary: isHtf(tfs.primary) ? spot.primary : fut.primary,
      daily: spot.daily,
    };
    // warm-up: 60 closed bars on each timeframe a model reads from the futures contract
    const ready = (arr: Bar[], tf: Timeframe) => (arr.length >= 60 ? barCloseTime(arr[59].time, tf) : null);
    const roles: Array<[Bar[], Timeframe, boolean]> = [[fut.entry, tfs.entry, !isHtf(tfs.entry)], [fut.confirmation, tfs.confirmation, !isHtf(tfs.confirmation)], [fut.primary, tfs.primary, !isHtf(tfs.primary)]];
    const m4Starts = roles.filter((r) => r[2]).map((r) => ready(r[0], r[1]));
    const start = m4Starts.some((x) => x === null) ? null : Math.max(...(m4Starts as number[]));
    const m3Starts = roles.map((r) => ready(r[0], r[1]));
    const m3Start = m3Starts.some((x) => x === null) ? null : Math.max(...(m3Starts as number[]));
    overlap.push({ profile, symbol: c.underlying, start: start === null ? "DATA_UNAVAILABLE" : ist(start), m3_start: m3Start === null ? "DATA_UNAVAILABLE" : ist(m3Start),
      futures_daily_bars: fut.daily.length, futures_primary_bars: fut.primary.length, spot_primary_bars: spot.primary.length });
    if (start === null) continue;
    const fmin = await minutesOf(fid);
    const fday = await dailyOI(fid);
    const expiryAt = Date.parse(`${c.expiry}T15:30:00+05:30`);
    const contextAt = (t: number) => {
      const sm = spotMin.get(c.underlying) ?? [];
      const k = lastClosedMinute(sm, t);
      const spotAt = k >= 0 && t - (sm[k].time + 60_000) <= 5 * 60_000 ? sm[k].close : null;
      return futuresContextAt({ t, minutes: fmin, daily: fday, expiryAt, spotAt, segment: c.segment, riskFreeRate: env.market.riskFreeRate, dividendYield: md.stockDividendYield,
        sector: c.segment === "STOCK" ? sectorReadAt(c.underlying, t, (p) => spotMin.get(p)) : null });
    };
    // context availability over the window (entry-bar closes)
    let n = 0, oi = 0, fv = 0, sec = 0, intra = 0;
    for (const b of fut.entry) {
      const t = barCloseTime(b.time, tfs.entry);
      if (t < start) continue;
      n++;
      const x = contextAt(t);
      if (x && x.oiBuildup !== "UNAVAILABLE") oi++;
      if (x && x.intradayBuildup.classification !== "UNAVAILABLE") intra++;
      if (x && x.fairValueDeviationPct !== null) fv++;
      if (x && x.sector) sec++;
    }
    ctxStats.push({ profile, symbol: c.underlying, segment: c.segment, sector: sectorOf(c.underlying) ?? "", scans: n, oi_available: oi, intraday_oi_available: intra, fair_value_available: fv, sector_available: sec });
    const window = { from: start, to: now };
    const common = { underlying: c.underlying, segment: c.segment, profile, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null,
      assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets, marketDaily, calendar, vixDaily, window, contextAt };
    const bySpot = scanSymbolSets({ ...common, bars: spot } as Parameters<typeof scanSymbolSets>[0]);
    const byFut = m3Start !== null && m3Start <= start ? scanSymbolSets({ ...common, bars: fut } as Parameters<typeof scanSymbolSets>[0]) : null;
    const byHyb = scanSymbolSets({ ...common, bars: hyb } as Parameters<typeof scanSymbolSets>[0]);
    const ctxSpot = seriesContext(spot.entry);
    const base = (model: string, s0: (typeof ALL_STRATEGIES)[number], rec: Recommendation): Row => ({ model, profile, strategy: s0.id, side: rec.scan.signal, symbol: c.underlying, segment: c.segment,
      sector: sectorOf(c.underlying) ?? "", contract: c.tradingSymbol, lot_size_used: c.lotSize, lots: 1, signal_time: ist(rec.scan.t), period: istDate(rec.scan.t) >= "2026-11-24" ? "near month" : "next month" });
    for (const s0 of ALL_STRATEGIES) {
      for (const rec of toRecommendations(bySpot[s0.id] ?? []).recommendations) {
        const s = rec.scan;
        if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        const dir = s.signal === "BUY" ? 1 : -1;
        // M1: spot execution
        const a = simulate(rec, ctxSpot, c.lotSize, profile, S0, { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget }).trade;
        const closes = spot.entry.map((b) => b.close);
        const d5 = s.barIndex + 5 < closes.length ? (dir * (closes[s.barIndex + 5] - s.price) > 0 ? 1 : 0) : null;
        if (a) {
          const ch = cost(dir === 1 ? "BUY" : "SELL", a.entryPrice * c.lotSize) + cost(dir === 1 ? "SELL" : "BUY", a.exitPrice * c.lotSize);
          rows.push({ ...base("M1 spot signal / spot execution", s0, rec), status: a.exitReason === "END_OF_DATA" ? "OPEN" : "CLOSED", fill_time: ist(a.entryTime), exit_time: ist(a.exitTime),
            entry: a.entryPrice, stop: a.stop, exit: a.exitPrice, exit_reason: a.exitReason, gross: +a.grossPnl.toFixed(2), charges: +ch.toFixed(2), net: +(a.grossPnl - ch).toFixed(2),
            R: +((a.grossPnl - ch) / (Math.abs(a.entryPrice - a.stop) * c.lotSize)).toFixed(3), mfeR: a.mfeR, maeR: a.maeR, dir5: d5 });
        } else rows.push({ ...base("M1 spot signal / spot execution", s0, rec), status: "NOT FILLED", dir5: d5 });
        // M2: same signal, futures execution
        rows.push({ ...base("M2 spot signal / futures execution", s0, rec), ...futuresExec(rec, fmin, profile, c.lotSize) });
      }
      // M3: futures-generated signal, futures execution (only where every futures timeframe has warmed up within the period)
      for (const rec of byFut ? toRecommendations(byFut[s0.id] ?? []).recommendations : []) {
        const s = rec.scan;
        if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        rows.push({ ...base("M3 futures signal / futures execution", s0, rec), ...futuresExec(rec, fmin, profile, c.lotSize) });
      }
      // M4: hybrid signal (spot daily / weekly trend, futures for everything else), futures execution
      for (const rec of toRecommendations(byHyb[s0.id] ?? []).recommendations) {
        const s = rec.scan;
        if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        rows.push({ ...base("M4 hybrid signal / futures execution", s0, rec), ...futuresExec(rec, fmin, profile, c.lotSize) });
      }
    }
  }
  console.log(`${profile}: ${rows.filter((r) => r.profile === profile).length} model-signals in ${Math.round((Date.now() - t0) / 1000)}s`);
}
const writeCsv = (name: string, rs: Row[]) => {
  const keys = [...new Set(rs.flatMap((r) => Object.keys(r)))];
  const esc = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
  writeFileSync(path.join(out, name), [keys.join(","), ...rs.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n");
};
writeCsv("trades.csv", rows);
writeCsv("context_coverage.csv", ctxStats);
writeCsv("overlap.csv", overlap);
writeFileSync(path.join(out, "run.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(), rows: rows.length, riskFreeRate: env.market.riskFreeRate, observationWindowMinutes: 15 }, null, 1));
console.log(`written ${out}`);
await prisma.$disconnect();

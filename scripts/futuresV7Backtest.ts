/**
 * Futures V7 backtest (research only) - futuresMaxBacktest.ts with two execution fixes (V6 / max-data untouched):
 *   1. Intraday positions are squared off at 15:15 IST (the 15:15 minute's open) - brokers auto-square-off intraday futures
 *      around 15:15-15:20; Upstox futures minutes run to 15:39, which is not a realistic Intraday exit.
 *   2. MAE is updated on the bar that gaps through the stop (it was skipped; P&L was always correct).
 *
 * Futures MAX-DATA backtest (research only) - derived from scripts/futuresV4Research.ts (V4 untouched).
 * Uses every futures candle Upstox gives without Upstox Plus (Dec contracts from 30 Sep 2026):
 *   - 4-hour trend context from SPOT (like daily / weekly in M4); entries, stops and exits on FUTURES minutes
 *   - CS-MAX contract rule: CS-1, but when the CS-1 contract has expired (not available without Upstox Plus) the nearest
 *     listed contract that has candles is traded (labelled; next-month liquidity is thinner)
 *   - scans from 30 Sep 2026 (after each timeframe's 60-bar warm-up); model M4 only; exit models EXIT-01..07
 *
 * Futures Radar V4 research run (research only). Same engine path as V3 (M4 hybrid, CS-1) plus: canonical ledger fields,
 * entry models ENTRY-01..06, breakout / OI / sector feature snapshots, a direction grid at every scan (DIR models,
 * 8 horizons) and a run manifest with a configuration hash. V3 output and scripts are untouched.
 *
 * - CS-1 point-in-time contract selection: near month unless it has <= 2 trading days left after the signal date, then
 *   the next month. Monthly expiries by the exchange rule (NSE: last Tuesday, BSE: last Thursday, moved to the previous
 *   trading day when that is a holiday - trading days = days with Upstox candles). A chosen contract without Upstox
 *   candles (expired = Upstox Plus) -> INSUFFICIENT_DATA. Never chosen by outcome.
 * - Models on the same signals: M1 spot/spot, M2 spot/futures, M3 futures/futures (Intraday only - warm-up),
 *   M4 hybrid/futures. Exit models EXIT-01..07 and delayed entry (COST-04) on M4's signals.
 * - Every combined-radar scan (production strategy set, M4 timeframes): per-side rejection stage, and every direction
 *   call with its forward futures return (overall radar accuracy) plus baselines.
 * - Outcome classes: CLOSED (realised), OPEN (unrealised, marked to the last price), UNTRIGGERED, INVALIDATED,
 *   INSUFFICIENT_DATA. Costs itemised per trade.
 *
 *   npx tsx scripts/futuresV3Research.ts
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { signalsConfigSchema } from "../src/modules/futures/configurations/signals.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { marketDataConfigSchema } from "../src/modules/futures/configurations/marketData.config.js";
import { PROFILE_TIMEFRAMES, type Profile, type Side } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import type { FuturesPrediction } from "../src/modules/futures/types/radar.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Recommendation, type Scenario } from "../src/modules/futures/replay/simulate.js";
import { futuresContextAt, lastClosedMinute, sectorReadAt, type CandleOI } from "../src/modules/futures/replay/historicalContext.js";
import { marketTrendSeries } from "../src/modules/futures/calculations/regime.js";
import { zones as zonesOf } from "../src/modules/futures/calculations/structure.js";
import { ema } from "../src/modules/futures/indicators/series.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";
import { sectorOf } from "../src/services/sector.service.js";

const DAY = 86_400_000, IST = 19_800_000;
const now = Date.now();
const radar = radarConfigSchema.parse({});
const sig = signalsConfigSchema.parse({});
const bt = backtestConfigSchema.parse({});
const md = marketDataConfigSchema.parse({});
const SLIP = 2 / 10_000;
const RATE = { brokerage: 20, exchange: 0.00173, sebi: 0.0001, stampBuy: 0.002, sttSell: 0.05, gst: 18 };
const TF_MIN: Record<string, number> = { "15minute": 15, "1hour": 60, "4hour": 240 };
const S0: Scenario = { id: "V1", label: "V1", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const out = path.join("storage", "futures-v7", "runs", new Date(now).toISOString().replace(/[:.]/g, "-"));
const SQUARE_OFF_MIN = 15 * 60 + 15; // V7: Intraday square-off
const istMin = (t: number) => { const d = new Date(t + 19_800_000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const DATA_FROM = Date.parse("2026-09-30T09:15:00+05:30");
mkdirSync(out, { recursive: true });
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const ist = (t: number) => new Date(t + IST).toISOString().slice(0, 16).replace("T", " ");
const costParts = (side: "BUY" | "SELL", turnover: number) => {
  const brokerage = RATE.brokerage, exchange = (turnover * RATE.exchange) / 100, sebi = (turnover * RATE.sebi) / 100;
  const stt = side === "SELL" ? (turnover * RATE.sttSell) / 100 : 0, stamp = side === "BUY" ? (turnover * RATE.stampBuy) / 100 : 0;
  const gst = ((brokerage + exchange + sebi) * RATE.gst) / 100;
  return { brokerage, exchange, sebi, stt, stamp, gst, total: brokerage + exchange + sebi + stt + stamp + gst };
};

// ------------------------------------------------------------------------------------------------ data
const contracts = await listContracts(now);
const current = contracts.filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const byUnderlying = new Map<string, typeof contracts>();
for (const c of contracts) byUnderlying.set(c.underlying, [...(byUnderlying.get(c.underlying) ?? []), c].sort((a, b) => a.expiry.localeCompare(b.expiry)));
const spotIds = new Map((await repo.findIdsByKeys(current.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const futIds = new Map((await prisma.instrument.findMany({ where: { instrumentKey: { in: contracts.map((c) => c.instrumentKey) } }, select: { id: true, instrumentKey: true } })).map((r) => [r.instrumentKey, r.id]));
const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}:${hasVolume}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const minCache = new Map<string, CandleOI[]>();
async function minutesOf(id: string): Promise<CandleOI[]> {
  if (minCache.has(id)) return minCache.get(id)!;
  const rows = await prisma.candle.findMany({ where: { instrumentId: id, interval: "1minute", timestamp: { gte: new Date(Date.parse("2026-09-25")) } }, orderBy: { timestamp: "asc" },
    select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true } });
  const bars = rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) }))
    .filter((b) => b.time + 60_000 <= now);
  minCache.set(id, bars);
  return bars;
}
/** Corporate actions inside a contract's own futures candles (Upstox futures history is not adjusted, spot is): an
 *  overnight jump beyond +-30% in the futures price. Signals after such a jump, or trades spanning it, are INSUFFICIENT_DATA. */
const actionCache = new Map<CandleOI[], number[]>();
function actionsOf(bars: CandleOI[]): number[] {
  if (actionCache.has(bars)) return actionCache.get(bars)!;
  const acts: number[] = [];
  for (let j = 1; j < bars.length; j++) {
    if (istDate(bars[j].time) === istDate(bars[j - 1].time)) continue;
    const r = bars[j].open / bars[j - 1].close;
    if (r < 0.7 || r > 1.4) acts.push(bars[j].time);
  }
  actionCache.set(bars, acts);
  return acts;
}
const istParse = (s: string) => Date.parse(`${s.replace(" ", "T")}:00+05:30`);
async function dailyOI(id: string): Promise<CandleOI[]> {
  const rows = await prisma.candle.findMany({ where: { instrumentId: id, interval: "day" }, orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true } });
  return rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) }))
    .filter((b) => istDate(b.time) < istDate(now));
}
// spot minutes: futures underlyings from the DB, other sector peers from research files
const spotMin = new Map<string, CandleOI[]>();
for (const c of current) { const id = spotIds.get(c.spotInstrumentKey!); if (id && !spotMin.has(c.underlying)) spotMin.set(c.underlying, await minutesOf(id)); }
const peerDir = path.join("storage", "upstox-sector-peers");
if (existsSync(peerDir)) for (const f of readdirSync(peerDir)) {
  const j = JSON.parse(readFileSync(path.join(peerDir, f), "utf8")) as { symbol: string; candles: Array<[string, number, number, number, number, number, number]> };
  spotMin.set(j.symbol, j.candles.map((c) => ({ time: Date.parse(c[0]), open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5], oi: null })).filter((b) => b.time + 60_000 <= now).sort((a, b) => a.time - b.time));
}
const events = await repo.findHighImpactEvents(new Date(now - 1900 * DAY), new Date(now + DAY));
const eventAt = (t: number, u: string) => {
  const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= radar.eventWindowHours * 3_600_000 && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
  return { available: true, blockingEvent: hit ? hit.name : null };
};
const niftyId = spotIds.get(current.find((c) => c.underlying === "NIFTY")?.spotInstrumentKey ?? "");
const marketDaily = niftyId ? await load(niftyId, "day", false) : undefined;
const mSeries = marketDaily ? marketTrendSeries(marketDaily, "NIFTY") : [];
const mClose = marketDaily ? marketDaily.map((b) => barCloseTime(b.time, "day")) : [];
const marketDirAt = (t: number) => { let k = -1; for (let i = 0; i < mClose.length && mClose[i] <= t; i++) k = i; return k >= 0 ? mSeries[k]?.direction ?? 0 : null; };
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, name: true, marketsAffected: true } }))
  .map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vixDaily = vixId ? await load(vixId, "day", false) : [];

// trading days (Upstox: days on which the NIFTY Dec future traded) and exchange-rule monthly expiries
const niftyFut = futIds.get(byUnderlying.get("NIFTY")![0].instrumentKey)!;
const tradingDays = [...new Set((await minutesOf(niftyFut)).map((b) => istDate(b.time)))].sort();
const isTrading = (d: string) => tradingDays.includes(d) || ((d >= istDate(now) || d < tradingDays[0]) && ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())); // MAX: before the data starts, weekdays count
const monthlyExpiry = (y: number, m: number, weekday: number) => {
  const d = new Date(Date.UTC(y, m + 1, 0));
  while (d.getUTCDay() !== weekday) d.setUTCDate(d.getUTCDate() - 1);
  let s = d.toISOString().slice(0, 10);
  while (!isTrading(s)) { d.setUTCDate(d.getUTCDate() - 1); s = d.toISOString().slice(0, 10); }
  return s;
};
const tradingDaysAfter = (d: string, expiry: string) => tradingDays.filter((x) => x > d && x <= expiry).length + (expiry > tradingDays[tradingDays.length - 1] ? 99 : 0);
/** CS-1: the contract a trader would hold at time t. */
function cs1(underlying: string, t: number): { contract: (typeof contracts)[number] | null; chosenExpiry: string; reason: string } {
  const d = istDate(t);
  if (d < tradingDays[0]) return { contract: null, chosenExpiry: "", reason: "INSUFFICIENT_DATA: before the first Upstox futures candle (30 Sep 2026)" };
  const listed = byUnderlying.get(underlying) ?? [];
  const bse = listed[0]?.exchange?.startsWith("BSE") || underlying === "SENSEX";
  const [y, m] = [Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1];
  const ruleExp = [monthlyExpiry(y, m, bse ? 4 : 2), monthlyExpiry(y, m + 1, bse ? 4 : 2), monthlyExpiry(y, m + 2, bse ? 4 : 2)];
  const expiries = [...new Set([...ruleExp, ...listed.map((c) => c.expiry)])].filter((e) => e >= d).sort();
  let chosen = expiries[0];
  if (tradingDaysAfter(d, chosen) <= 2 && expiries[1]) chosen = expiries[1];
  const c = listed.find((x) => x.expiry === chosen) ?? null;
  if (!c) {
    // CS-MAX: the CS-1 contract expired (Upstox Plus) -> the nearest listed contract (it traded at the time; real candles)
    const alt = listed.filter((x) => x.expiry >= d).sort((a, b) => a.expiry.localeCompare(b.expiry))[0] ?? null;
    return { contract: alt, chosenExpiry: alt?.expiry ?? chosen, reason: alt ? `CS-MAX: ${chosen} contract expired (Upstox Plus) - traded the ${alt.expiry} contract` : `INSUFFICIENT_DATA: ${chosen} contract not available from Upstox (expired - Upstox Plus)` };
  }
  return { contract: c, chosenExpiry: chosen, reason: chosen === expiries[0] ? "near month" : "next month (near month within 2 trading days of expiry)" };
}

// ------------------------------------------------------------------------------------------------ execution on futures minutes
type Row = Record<string, string | number | null>;
type ExitModel = "EXIT-01" | "EXIT-02" | "EXIT-03" | "EXIT-04" | "EXIT-05" | "EXIT-06" | "EXIT-07";
interface ExecOpts { exit: ExitModel; delayMin: number; entryBars?: Bar[]; entryTf?: Timeframe; entry?: "ENTRY-01" | "ENTRY-02" | "ENTRY-03" | "ENTRY-04" | "ENTRY-05" | "ENTRY-06" }
function execute(rec: Recommendation, fb: CandleOI[], profile: Profile, lot: number, o: ExecOpts): Row {
  const s = rec.scan, dir = s.signal === "BUY" ? 1 : -1;
  const tf = PROFILE_TIMEFRAMES[profile].entry, tfMin = TF_MIN[tf];
  const validMs = sig.entryValidityBars[profile] * tfMin * 60_000, maxMinutes = bt.maxHoldingBars[profile] * tfMin;
  const k = lastClosedMinute(fb, s.t);
  if (k < 0 || s.t - (fb[k].time + 60_000) > 30 * 60_000) return { status: "INSUFFICIENT_DATA", why: "no futures minute at the signal" };
  const basis = fb[k].close - s.price;
  const lo = s.entryMin! + basis, hi = (s.entryMax ?? s.entryMin!) + basis, stop0 = s.stop! + basis, t1 = s.targets[0] + basis, t2 = s.targets[1] + basis, t3 = s.targets[2] + basis;
  const atr = s.indicators.atr ?? 0;
  const mode = o.entry ?? "ENTRY-01";
  const ref = s.price + basis;
  const sigBar = o.entryBars && o.entryTf ? o.entryBars.find((b) => barCloseTime(b.time, o.entryTf!) === s.t) : undefined;
  let f = -1, raw = 0;
  const windowEnd = s.t + (mode === "ENTRY-03" || mode === "ENTRY-06" ? 2 : 1) * validMs;
  if (mode === "ENTRY-01") {
    for (let j = k + 1; j < fb.length && fb[j].time < s.t + validMs; j++) {
      if (fb[j].time < s.t + o.delayMin * 60_000) continue;
      if (dir * (fb[j].open - stop0) <= 0) return { status: "INVALIDATED", why: "opened beyond the stop before the entry filled", entry_model: mode };
      if (fb[j].low <= hi && fb[j].high >= lo) { f = j; raw = fb[j].open >= lo && fb[j].open <= hi ? fb[j].open : dir === 1 ? (fb[j].open > hi ? hi : lo) : (fb[j].open < lo ? lo : hi); break; }
    }
  } else if (mode === "ENTRY-02" || mode === "ENTRY-04") {
    // wait for the next entry-chart bar to close: ENTRY-02 beyond the signal bar's high / low (breakout confirmation),
    // ENTRY-04 beyond the signal bar's close (subsequent candle confirmation); then buy / sell the next minute's open
    const nb = o.entryBars && o.entryTf ? o.entryBars.find((b) => barCloseTime(b.time, o.entryTf!) > s.t) : undefined;
    if (!nb || !sigBar) return { status: "PENDING", entry_model: mode };
    const nbClose = barCloseTime(nb.time, o.entryTf!);
    if (nbClose > now) return { status: "PENDING", entry_model: mode };
    const level = mode === "ENTRY-02" ? (dir === 1 ? sigBar.high : sigBar.low) : sigBar.close;
    if (!(dir * (nb.close - level) > 0)) return { status: "UNTRIGGERED", why: "no confirming close", entry_model: mode };
    const j = fb.findIndex((b) => b.time >= nbClose);
    if (j < 0) return { status: "PENDING", entry_model: mode };
    f = j; raw = fb[j].open;
  } else {
    // limit entries: ENTRY-03 retest of the signal price after a 0.25 ATR move away; ENTRY-05 pullback 0.5 ATR;
    // ENTRY-06 entry-chart EMA21 at the signal (only if it lies between the stop and the signal price)
    let limit: number | null = null;
    if (mode === "ENTRY-05") limit = ref - dir * 0.5 * atr;
    if (mode === "ENTRY-06" && o.entryBars) {
      const upTo = o.entryBars.filter((b) => barCloseTime(b.time, o.entryTf!) <= s.t);
      const e = ema(upTo.map((b) => b.close), 21).at(-1);
      if (typeof e === "number" && dir * (ref - e) > 0 && dir * (e - stop0) > 0) limit = e;
    }
    let armed = mode !== "ENTRY-03";
    if (mode === "ENTRY-03") limit = ref;
    if (limit === null) return { status: "UNTRIGGERED", why: "no valid structure level", entry_model: mode };
    for (let j = k + 1; j < fb.length && fb[j].time < windowEnd; j++) {
      if (dir * (fb[j].open - stop0) <= 0) return { status: "INVALIDATED", why: "opened beyond the stop before the entry filled", entry_model: mode };
      if (!armed) { if (dir * ((dir === 1 ? fb[j].high : fb[j].low) - ref) >= 0.25 * atr) armed = true; continue; }
      if (dir === 1 ? fb[j].low <= limit : fb[j].high >= limit) { f = j; raw = dir === 1 ? Math.min(fb[j].open, limit) : Math.max(fb[j].open, limit); break; }
    }
  }
  if (f < 0) return { status: fb.length && fb[fb.length - 1].time >= windowEnd ? "UNTRIGGERED" : "PENDING", entry_model: mode };
  const b0 = fb[f];
  const fill = raw * (1 + dir * SLIP);
  if (!(dir * (fill - stop0) > 0)) return { status: "INVALIDATED", why: "fill beyond the stop", entry_model: mode };
  const risk = Math.abs(fill - stop0);
  // exit-model specifics
  let target: number | null = o.exit === "EXIT-02" ? t1 : o.exit === "EXIT-04" ? null : t2;
  if (o.exit === "EXIT-03" && o.entryBars) {
    const eb = o.entryBars.filter((b) => barCloseTime(b.time, o.entryTf!) <= s.t);
    const zs = atr > 0 ? zonesOf(eb.slice(-120), atr, fill) : [];
    const opp = zs.filter((z) => dir * (z.price - fill) >= risk).sort((a, b) => dir * (a.price - b.price))[0];
    target = opp ? (dir * (opp.price - t3) > 0 ? t3 : opp.price) : t2;
  }
  const beNet = fill + dir * ((costParts("BUY", fill * lot).total + costParts("SELL", fill * lot).total) / lot + fill * SLIP);
  const timeBars = profile === "INTRADAY" ? 4 : profile === "SWING" ? 7 : 6;
  const trailMult = radar.atrStopMultiplier[profile];
  const ebClose = o.entryBars && o.entryTf ? o.entryBars.map((b) => barCloseTime(b.time, o.entryTf!)) : [];
  const ebEma = o.entryBars ? ema(o.entryBars.map((b) => b.close), 21) : [];
  let stop = stop0, best = fill, mfe = 0, mae = 0, exit: { price: number; reason: string; j: number } | null = null, t1Hit = false;
  let ebIdx = ebClose.findIndex((x) => x > b0.time);
  for (let j = f; j < fb.length && !exit; j++) {
    const b = fb[j];
    if (profile === "INTRADAY" && istMin(b.time) >= SQUARE_OFF_MIN) { exit = { price: b.open, reason: "SESSION_END", j }; break; } // V7: 15:15 square-off
    if (j > f && dir * (b.open - stop) <= 0) { mae = Math.max(mae, (-dir * (b.open - fill)) / risk); exit = { price: b.open, reason: stop === stop0 ? "STOP" : "TRAIL/BE STOP", j }; break; } // V7: MAE on gap bars
    mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - fill)) / risk);
    mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - fill)) / risk);
    if (dir === 1 ? b.high >= t1 : b.low <= t1) t1Hit = true;
    const sh = dir === 1 ? b.low <= stop : b.high >= stop;
    const th = target !== null && (dir === 1 ? b.high >= target : b.low <= target);
    if (sh) { exit = { price: stop, reason: stop === stop0 ? "STOP" : "TRAIL/BE STOP", j }; break; }
    if (th) { exit = { price: target!, reason: "TARGET", j }; break; }
    best = dir === 1 ? Math.max(best, b.high) : Math.min(best, b.low);
    if (dir * (best - fill) >= risk) {
      if (o.exit === "EXIT-04" && atr > 0) stop = dir === 1 ? Math.max(stop, best - trailMult * atr) : Math.min(stop, best + trailMult * atr);
      if (o.exit === "EXIT-05") stop = dir === 1 ? Math.max(stop, beNet) : Math.min(stop, beNet);
    }
    // entry-chart bar closes during the trade (EXIT-07 invalidation)
    while (ebIdx >= 0 && ebIdx < ebClose.length && ebClose[ebIdx] <= b.time + 60_000) {
      const e = ebEma[ebIdx];
      if (o.exit === "EXIT-07" && e !== null && dir * (o.entryBars![ebIdx].close - e) < 0) exit = { price: b.close, reason: "TREND INVALIDATED", j };
      ebIdx++;
    }
    if (exit) break;
    const lastOfDay = j + 1 >= fb.length || istDate(fb[j + 1].time) !== istDate(b.time);
    if (profile === "INTRADAY" && lastOfDay && (j + 1 < fb.length || istDate(b.time) !== istDate(now))) { exit = { price: b.close, reason: "SESSION_END", j }; break; }
    const held = j - f + 1;
    if (o.exit === "EXIT-06" && held >= timeBars * tfMin) { exit = { price: b.close, reason: "TIME (EXIT-06)", j }; break; }
    if (held >= maxMinutes) { exit = { price: b.close, reason: "TIME", j }; break; }
  }
  const last = fb[fb.length - 1];
  const xf = (exit ? exit.price : last.close) * (1 - dir * SLIP);
  const gross = dir * (xf - fill) * lot;
  const ce = costParts(dir === 1 ? "BUY" : "SELL", fill * lot), cx = costParts(dir === 1 ? "SELL" : "BUY", xf * lot);
  const slip = (raw * SLIP + (exit ? exit.price : last.close) * SLIP) * lot;
  const charges = ce.total + cx.total;
  const planCosts = costParts(dir === 1 ? "BUY" : "SELL", fill * lot).total + costParts(dir === 1 ? "SELL" : "BUY", t2 * lot).total;
  return {
    entry_model: mode, reference_price: +ref.toFixed(2), raw_entry: +raw.toFixed(2), qty: lot, initial_risk: +(risk * lot).toFixed(2), final_stop: +stop.toFixed(2),
    entry_delay_min: Math.round((b0.time - s.t) / 60_000), entry_vs_ref_atr: atr > 0 ? +((dir * (fill - ref)) / atr).toFixed(3) : null, spread_cost: 0,
    statutory: +(ce.stt + cx.stt + ce.exchange + cx.exchange + ce.sebi + cx.sebi + ce.stamp + cx.stamp + ce.gst + cx.gst).toFixed(2),
    status: exit ? "CLOSED" : "OPEN", fill_time: ist(b0.time), exit_time: ist(exit ? fb[exit.j].time : last.time), entry: +fill.toFixed(2), stop: +stop0.toFixed(2), target: target === null ? null : +target.toFixed(2),
    exit: +xf.toFixed(2), exit_reason: exit ? exit.reason : "still open", gross: +gross.toFixed(2), charges: +charges.toFixed(2), net: +(gross - charges).toFixed(2), R: +((gross - charges) / (risk * lot)).toFixed(3),
    brokerage: +(ce.brokerage + cx.brokerage).toFixed(2), stt: +(ce.stt + cx.stt).toFixed(2), exchange: +(ce.exchange + cx.exchange).toFixed(2), gst: +(ce.gst + cx.gst).toFixed(2), sebi: +(ce.sebi + cx.sebi).toFixed(4),
    stamp: +(ce.stamp + cx.stamp).toFixed(2), slippage_cost: +slip.toFixed(2), notional: +((fill + xf) * lot).toFixed(0), mfeR: +mfe.toFixed(3), maeR: +mae.toFixed(3), t1_hit: t1Hit ? 1 : 0,
    planned_net_t2: +(Math.abs(t2 - fill) * lot - planCosts).toFixed(2), planned_costs: +planCosts.toFixed(2), risk_per_lot: +(risk * lot).toFixed(2), basis: +basis.toFixed(2),
  };
}

// ------------------------------------------------------------------------------------------------ run
const trades: Row[] = [];
const snaps = new Map<string, Row>();
const grid: Row[] = [];
const scanTotals = new Map<string, number>();
const rejection = new Map<string, number>();
const calls: Row[] = [];
const csLog: Row[] = [];
const perStrategySets = ALL_STRATEGIES.map((s) => ({ key: s.id, enabled: [s.id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
const radarSet = { key: "RADAR", enabled: radar.enabledStrategies as string[], keep: () => false };
const cat = (name: string) =>
  /sector|relative strength/i.test(name) ? "Sector" : /basis|divergence/i.test(name) ? "Basis" : /build|\bOI\b|short covering|long unwinding/i.test(name) ? "Insufficient OI"
  : /regime|range-bound|strong trend/i.test(name) ? "Market regime mismatch" : /trend|EMA21 vs|EMA21 slope|DMI|ADX|Price vs EMA21|beyond EMA21|trends agree/i.test(name) ? "Trend mismatch"
  : /RSI|MACD|ROC|momentum/i.test(name) ? "Momentum / RSI band" : /volume|RVOL/i.test(name) ? "Volume" : "Structure / breakout / entry pattern absent";
const bump = (k: string) => rejection.set(k, (rejection.get(k) ?? 0) + 1);

for (const profile of ((process.env.PROFILES ?? "INTRADAY,SWING,POSITIONAL").split(",") as Profile[])) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const isHtf = (tf: Timeframe) => tf === "day" || tf === "week" || tf === "4hour"; // MAX: 4-hour trend context from spot
  const t0 = Date.now();
  for (const c of current) {
    const sid = spotIds.get(c.spotInstrumentKey!), fid = futIds.get(c.instrumentKey);
    if (!sid || !fid) continue;
    const hasVolume = c.segment === "STOCK";
    const spot = { entry: await load(sid, tfs.entry, hasVolume), confirmation: await load(sid, tfs.confirmation, hasVolume), primary: await load(sid, tfs.primary, hasVolume), daily: await load(sid, "day", hasVolume) };
    const fut = { entry: await load(fid, tfs.entry, true), confirmation: await load(fid, tfs.confirmation, true), primary: isHtf(tfs.primary) ? [] : await load(fid, tfs.primary, true), daily: await load(fid, "day", true) };
    const hyb = { entry: isHtf(tfs.entry) ? spot.entry : fut.entry, confirmation: isHtf(tfs.confirmation) ? spot.confirmation : fut.confirmation, primary: isHtf(tfs.primary) ? spot.primary : fut.primary, daily: spot.daily };
    const ready = (arr: Bar[], tf: Timeframe) => (arr.length >= 60 ? barCloseTime(arr[59].time, tf) : null);
    const m4s = [[fut.entry, tfs.entry], [fut.confirmation, tfs.confirmation], [fut.primary, tfs.primary]].filter(([, tf]) => !isHtf(tf as Timeframe)).map(([a, tf]) => ready(a as Bar[], tf as Timeframe));
    const warm = m4s.some((x) => x === null) ? null : Math.max(DATA_FROM, ...(m4s as number[]));
    const m3s = [ready(fut.entry, tfs.entry), ready(fut.confirmation, tfs.confirmation), isHtf(tfs.primary) ? null : ready(fut.primary, tfs.primary)];
    const m3warm = m3s.some((x) => x === null) ? null : Math.max(...(m3s as number[]));
    if (warm === null) { csLog.push({ profile, symbol: c.underlying, status: "DATA_UNAVAILABLE", detail: `futures timeframes have fewer than 60 closed bars (daily ${fut.daily.length})` }); continue; }
    const fmin = await minutesOf(fid);
    const fday = await dailyOI(fid);
    const expiryAt = Date.parse(`${c.expiry}T15:30:00+05:30`);
    const contextAt = (t: number) => {
      const sm = spotMin.get(c.underlying) ?? [];
      const k = lastClosedMinute(sm, t);
      return futuresContextAt({ t, minutes: fmin, daily: fday, expiryAt, spotAt: k >= 0 && t - (sm[k].time + 60_000) <= 5 * 60_000 ? sm[k].close : null, segment: c.segment,
        riskFreeRate: env.market.riskFreeRate, dividendYield: md.stockDividendYield, sector: c.segment === "STOCK" ? sectorReadAt(c.underlying, t, (p) => spotMin.get(p)) : null });
    };
    const prevSessionVolume = (t: number) => { const d = istDate(t); const prev = tradingDays.filter((x) => x < d).pop(); return prev ? fmin.filter((b) => istDate(b.time) === prev).reduce((a, b) => a + (b.volume ?? 0), 0) : null; };
    const window = { from: warm, to: now };
    let lastCall: string | null = null;
    const onScan = (x: { t: number; set: string; features: import("../src/modules/futures/strategies/types.js").Features; prediction: FuturesPrediction }) => {
      if (x.t < DATA_FROM) return; // MAX: no futures data before 30 Sep 2026
      if (x.set !== "RADAR") {
        if (x.prediction.classification.status !== "READY") return;
        const f = x.features, e = f.entry, side = x.prediction.classification.direction === "SELL" ? -1 : 1, last = f.entryBars[f.entryBars.length - 1];
        const cons = f.consolidation, lvl = cons ? (side === 1 ? cons.high : cons.low) : null;
        const zs = f.zones.filter((z) => side * (z.price - e.close) > 0).sort((a, b) => side * (a.price - b.price));
        snaps.set(`${profile}|${c.underlying}|${x.set}|${x.t}`, {
          cons_bars: cons?.bars ?? null, cons_range_atr: cons && e.atr ? +((cons.high - cons.low) / e.atr).toFixed(3) : null,
          cons_touches: cons ? (side === 1 ? cons.highTouches : cons.lowTouches) : null,
          breakout_dist_atr: lvl !== null && e.atr ? +((side * (e.close - lvl)) / e.atr).toFixed(3) : null,
          body_ratio: last && last.high > last.low ? +(Math.abs(last.close - last.open) / (last.high - last.low)).toFixed(3) : null, rvol: e.rvol === null ? null : +e.rvol.toFixed(3),
          oi_daily: f.oi.daily, oi_intraday: f.oi.intraday, oi_persisting: f.oi.intradayConfirmed ? 1 : 0, oi_change: f.oi.oiChangePct, fut_change: f.oi.futuresChangePct,
          vol_regime: f.volatilityRegime, dir_regime: f.directionalRegime, sector_name: f.sector?.name ?? null, sector_median: f.sector?.medianChangePercent ?? null,
          room_atr: zs[0] && e.atr ? +((side * (zs[0].price - e.close)) / e.atr).toFixed(3) : null, ext_atr: e.ema21 !== null && e.atr ? +((side * (e.close - e.ema21)) / e.atr).toFixed(3) : null,
          buy_score: x.prediction.technicalScore.buy, sell_score: x.prediction.technicalScore.sell,
        });
        return;
      }
      scanTotals.set(profile, (scanTotals.get(profile) ?? 0) + 1);
      // direction grid: every radar scan, all DIR model inputs and futures outcomes at 8 horizons
      {
        const ch = cs1(c.underlying, x.t);
        if (ch.contract) {
          const cb = minCache.get(futIds.get(ch.contract.instrumentKey)!) ?? [];
          const k0 = lastClosedMinute(cb, x.t);
          if (k0 >= 0 && x.t - (cb[k0].time + 60_000) <= 5 * 60_000 && !actionsOf(cb).some((a) => a <= x.t + 8 * DAY)) {
            const p0 = cb[k0].close;
            const f = x.features;
            const eb = f.entryBars;
            const mom = eb.length > 5 ? Math.sign(eb[eb.length - 1].close - eb[eb.length - 6].close) : 0;
            const sec = f.sector && f.oi.futuresChangePct !== null ? f.oi.futuresChangePct - f.sector.medianChangePercent : null;
            const g: Row = { profile, symbol: c.underlying, segment: c.segment, t: ist(x.t), p0, lot: ch.contract.lotSize,
              radar_dir: x.prediction.classification.direction, radar_status: x.prediction.classification.status, radar_score: x.prediction.classification.setupScore,
              nifty_dir: marketDirAt(x.t), momentum_dir: mom, oi_daily: f.oi.daily, sector_rs: sec === null ? null : +sec.toFixed(3),
              buy_score: x.prediction.technicalScore.buy, sell_score: x.prediction.technicalScore.sell, atr_pct: f.entry.atr ? +((100 * f.entry.atr) / f.entry.close).toFixed(4) : null,
              rvol: f.entry.rvol, rsi: f.entry.rsi, fair_dev: f.quote.fairValueDeviationPct, regime: f.directionalRegime, hour: Number(ist(x.t).slice(11, 13)),
              rt_cost_pct: +((100 * (costParts("BUY", p0 * ch.contract.lotSize).total + costParts("SELL", p0 * ch.contract.lotSize).total)) / (p0 * ch.contract.lotSize) + 2 * SLIP * 100).toFixed(4) };
            const horizonIdx: Array<[string, number | null]> = [["15m", k0 + 15], ["30m", k0 + 30], ["1h", k0 + 60], ["2h", k0 + 120]];
            const d0 = istDate(x.t), days = tradingDays.filter((z) => z >= d0);
            const lastOf = (d: string | undefined) => { if (!d) return null; let idx: number | null = null; for (let j = k0; j < cb.length; j++) { const dd = istDate(cb[j].time); if (dd === d) idx = j; else if (dd > d) break; } return idx; };
            horizonIdx.push(["close", lastOf(days[0])], ["1s", lastOf(days[1])], ["3s", lastOf(days[3])], ["5s", lastOf(days[5])]);
            for (const [name, idx] of horizonIdx) {
              if (idx === null || idx >= cb.length || idx <= k0 || cb[idx].time + 60_000 > now) { g[`ret_${name}`] = null; continue; }
              let hiP = -Infinity, loP = Infinity;
              for (let j = k0 + 1; j <= idx; j++) { hiP = Math.max(hiP, cb[j].high); loP = Math.min(loP, cb[j].low); }
              g[`ret_${name}`] = +((100 * (cb[idx].close - p0)) / p0).toFixed(4);
              g[`up_${name}`] = +((100 * (hiP - p0)) / p0).toFixed(4);
              g[`dn_${name}`] = +((100 * (p0 - loP)) / p0).toFixed(4);
            }
            grid.push(g);
          }
        }
      }
      const pr = x.prediction, cls = pr.classification;
      const choice = cs1(c.underlying, x.t);
      if (!choice.contract) { bump(`${profile}|BOTH|Contract unavailable (expired, Upstox Plus)`); return; }
      // per-side rejection stage
      for (const side of ["BUY", "SELL"] as Side[]) {
        let stage: string;
        if (cls.status === "DATA_UNAVAILABLE") stage = "Missing data";
        else {
          const mine = pr.strategies.filter((r) => r.side === side);
          if (!mine.some((r) => r.eligible)) {
            const closest = [...mine].sort((a, b) => b.conditions.filter((q) => q.required && q.passed).length - a.conditions.filter((q) => q.required && q.passed).length)[0];
            const failed = closest?.conditions.find((q) => q.required && q.passed !== true && !(q.passed === null && q.allowedWhenUnavailable));
            stage = `Strategy conditions failed: ${failed ? cat(failed.name) : "no strategy for this side"}`;
          } else if (cls.direction !== side) stage = cls.reasonCodes.includes("CONFLICTING_SIGNALS") ? "Conflicting BUY and SELL" : "Other side scored higher";
          else if (cls.status === "READY") stage = "Passed every live check";
          else if (cls.reasonCodes.includes("AGAINST_MARKET_TREND")) stage = "NIFTY trend filter";
          else if (cls.reasonCodes.some((r) => ["LOW_LIQUIDITY", "POOR_RISK_REWARD", "EVENT_RISK", "EXPIRY_RISK", "RISK_KILL_SWITCH", "EVENT_IN_HOLDING_WINDOW", "VIX_RISING"].includes(r))) stage = "Risk rejection";
          else if (cls.reasonCodes.some((r) => ["SCORE_BELOW_WATCH", "SCORE_BELOW_READY", "DIRECTION_GAP"].includes(r))) stage = "Score below requirement";
          else if (cls.reasonCodes.includes("ENTRY_CUTOFF")) stage = "Entry cutoff";
          else stage = `Other (${cls.reasonCodes.join("/")})`;
        }
        bump(`${profile}|${side}|${stage}`);
      }
      // overall radar direction calls (one per status/direction episode)
      const key = `${cls.status}:${cls.direction}`;
      if (cls.direction === "NEUTRAL" || cls.status === "DATA_UNAVAILABLE") { lastCall = key; return; }
      if (key === lastCall) return;
      lastCall = key;
      const cb = minCache.get(futIds.get(choice.contract.instrumentKey)!) ?? fmin;
      const k0 = lastClosedMinute(cb, x.t);
      if (k0 < 0) return;
      if (actionsOf(cb).some((a) => a <= x.t + 6 * DAY)) return; // corporate action near the call: unadjusted futures prices
      const p0 = cb[k0].close, dir = cls.direction === "BUY" ? 1 : -1;
      const at = (t: number) => { if (t > now) return null; const k = lastClosedMinute(cb, t); return k > k0 ? cb[k].close : null; };
      const sessionClose = (n: number) => { const d = istDate(x.t); const days = tradingDays.filter((z) => z >= d); const target = days[n]; if (!target) return null; const bars = cb.filter((b) => istDate(b.time) === target); return bars.length ? bars[bars.length - 1].close : null; };
      const r = (p: number | null) => (p === null ? null : dir * (p - p0) > 0 ? 1 : 0);
      const lead = cb[Math.max(0, k0 - 30)]?.close ?? null;
      const md_ = marketDirAt(x.t);
      calls.push({ profile, symbol: c.underlying, t: ist(x.t), status: cls.status, direction: cls.direction, score: cls.setupScore, strategy: cls.candidateStrategyId,
        r15: r(at(x.t + 15 * 60_000)), r60: r(at(x.t + 60 * 60_000)), r_eod: r(sessionClose(0)), r_1s: r(sessionClose(1)), r_3s: r(sessionClose(3)),
        long15: at(x.t + 15 * 60_000) === null ? null : at(x.t + 15 * 60_000)! > p0 ? 1 : 0, long60: at(x.t + 60 * 60_000) === null ? null : at(x.t + 60 * 60_000)! > p0 ? 1 : 0,
        long_1s: sessionClose(1) === null ? null : sessionClose(1)! > p0 ? 1 : 0, nifty_dir: md_, nifty_agrees: md_ === null || md_ === 0 ? null : md_ === dir ? 1 : 0,
        momentum_agrees: lead === null ? null : Math.sign(p0 - lead) === dir ? 1 : 0, eod_move_pct: sessionClose(0) === null ? null : +((100 * ((sessionClose(0) as number) - p0)) / p0).toFixed(3) });
    };
    const common = { underlying: c.underlying, segment: c.segment, profile, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent,
      eventAt, marketDaily, calendar, vixDaily, window, contextAt };
    const bySpot = {} as ReturnType<typeof scanSymbolSets>; // MAX: M4 only
    const byHyb = scanSymbolSets({ ...common, bars: hyb, sets: [...perStrategySets, radarSet], onScan } as Parameters<typeof scanSymbolSets>[0]);
    const byFut = null as ReturnType<typeof scanSymbolSets> | null; void m3warm; // MAX: M4 only
    const ctxSpot = seriesContext(spot.entry);
    const emit = async (model: string, s0: (typeof ALL_STRATEGIES)[number], rec: Recommendation, variants: Array<[string, ExecOpts]>) => {
      const s = rec.scan;
      const choice = cs1(c.underlying, s.t);
      const dir = s.signal === "BUY" ? 1 : -1;
      const x = contextAt(s.t);
      const snap = snaps.get(`${profile}|${c.underlying}|${s0.id}|${s.t}`) ?? {};
      const baseRow: Row = { ...snap, model, signal_id: createHash("sha1").update(`${model}|${profile}|${s0.id}|${s.signal}|${c.underlying}|${s.t}`).digest("hex").slice(0, 16), strategy_version: s0.version,
        instrument_key: choice.contract?.instrumentKey ?? null, profile, strategy: s0.id, side: s.signal, symbol: c.underlying, segment: c.segment, sector: sectorOf(c.underlying) ?? "", signal_time: ist(s.t),
        contract_rule: choice.reason, contract: choice.contract?.tradingSymbol ?? choice.chosenExpiry, lot_size_used: choice.contract?.lotSize ?? c.lotSize, lots: 1,
        score: s.confidence, net_rr: s.netRewardRisk, atr: s.indicators.atr, price: s.price, ema21: s.indicators.ema21, rsi: s.indicators.rsi, adx: s.indicators.adx,
        conf_dir: s.higherTimeframe.confirmation, prim_dir: s.higherTimeframe.primary, nifty_dir: marketDirAt(s.t),
        oi_buildup: x?.oiBuildup ?? null, oi_change_pct: x?.oiChangePct ?? null, fair_value_dev_pct: x?.fairValueDeviationPct ?? null, sector_dir: x?.sector?.direction ?? null,
        prev_session_volume: choice.contract ? prevSessionVolume(s.t) : null };
      if (!choice.contract) { trades.push({ ...baseRow, variant: "EXIT-01", status: "INSUFFICIENT_DATA", why: choice.reason }); return; }
      const cfid = futIds.get(choice.contract.instrumentKey);
      const cb = cfid ? await minutesOf(cfid) : [];
      if (!cb.length) { trades.push({ ...baseRow, variant: "EXIT-01", status: "INSUFFICIENT_DATA", why: "no candles for the chosen contract" }); return; }
      const acts = actionsOf(cb);
      for (const [v, o] of variants) {
        const r = execute(rec, cb, profile, choice.contract.lotSize, o);
        const end = typeof r.exit_time === "string" ? istParse(r.exit_time) : s.t;
        if (acts.some((a) => a <= s.t || (a > s.t && a <= end))) trades.push({ ...baseRow, variant: v, status: "INSUFFICIENT_DATA", why: "corporate action in the futures candles (not adjusted) before or during the trade" });
        else trades.push({ ...baseRow, variant: v, ...r });
      }
      void dir;
    };
    const fullVariants: Array<[string, ExecOpts]> = (["EXIT-01", "EXIT-02", "EXIT-03", "EXIT-04", "EXIT-05", "EXIT-06", "EXIT-07"] as ExitModel[]).map((e) => [e, { exit: e, delayMin: 0, entryBars: fut.entry.length ? fut.entry : hyb.entry, entryTf: tfs.entry }] as [string, ExecOpts]);
    for (const s0 of ALL_STRATEGIES) {
      for (const rec of toRecommendations(bySpot[s0.id] ?? []).recommendations) {
        const s = rec.scan;
        if (s.t < warm || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        // M1 spot execution (cost-itemised like the others)
        const a = simulate(rec, ctxSpot, c.lotSize, profile, S0, { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget }).trade;
        const choice = cs1(c.underlying, s.t);
        const base1: Row = { model: "M1", profile, strategy: s0.id, side: s.signal, symbol: c.underlying, segment: c.segment, sector: sectorOf(c.underlying) ?? "", signal_time: ist(s.t),
          contract_rule: choice.reason, contract: choice.contract?.tradingSymbol ?? choice.chosenExpiry, lot_size_used: c.lotSize, lots: 1, variant: "EXIT-01", score: s.confidence, net_rr: s.netRewardRisk };
        if (!choice.contract) trades.push({ ...base1, status: "INSUFFICIENT_DATA", why: choice.reason });
        else if (!a) trades.push({ ...base1, status: "UNTRIGGERED" });
        else {
          const dir = s.signal === "BUY" ? 1 : -1;
          const ce = costParts(dir === 1 ? "BUY" : "SELL", a.entryPrice * c.lotSize), cx = costParts(dir === 1 ? "SELL" : "BUY", a.exitPrice * c.lotSize);
          trades.push({ ...base1, status: a.exitReason === "END_OF_DATA" ? "OPEN" : "CLOSED", fill_time: ist(a.entryTime), exit_time: ist(a.exitTime), entry: a.entryPrice, stop: a.stop, exit: a.exitPrice,
            exit_reason: a.exitReason, gross: +a.grossPnl.toFixed(2), charges: +(ce.total + cx.total).toFixed(2), net: +(a.grossPnl - ce.total - cx.total).toFixed(2),
            R: +((a.grossPnl - ce.total - cx.total) / (Math.abs(a.entryPrice - a.stop) * c.lotSize)).toFixed(3), mfeR: a.mfeR, maeR: a.maeR, notional: +((a.entryPrice + a.exitPrice) * c.lotSize).toFixed(0),
            risk_per_lot: +(Math.abs(a.entryPrice - a.stop) * c.lotSize).toFixed(2) });
        }
        await emit("M2", s0, rec, [["EXIT-01", { exit: "EXIT-01", delayMin: 0 }]]);
      }
      for (const rec of byFut ? toRecommendations(byFut[s0.id] ?? []).recommendations : []) {
        const s = rec.scan;
        if (s.t < warm || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        await emit("M3", s0, rec, [["EXIT-01", { exit: "EXIT-01", delayMin: 0 }]]);
      }
      for (const rec of toRecommendations(byHyb[s0.id] ?? []).recommendations) {
        const s = rec.scan;
        if (s.t < warm || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        await emit("M4", s0, rec, fullVariants);
      }
    }
  }
  console.log(`${profile}: ${trades.filter((r) => r.profile === profile).length} rows, ${calls.filter((r) => r.profile === profile).length} radar calls in ${Math.round((Date.now() - t0) / 1000)}s`);
}

// live radar's own forward records (all time, this environment)
const live = await prisma.$queryRawUnsafe(`select f.track, f.profile, f."strategyId" s, f.signal, e."lifecycleStatus" ls, e."finalOutcome" fo, e."netR"::float r, e."netPnl"::float net, e."t1Hit" t1,
  to_char(f."predictedAt" at time zone 'Asia/Kolkata','YYYY-MM-DD HH24:MI') t from "FuturesPrediction" f left join "FuturesSignalEvaluation" e on e."predictionId"=f.id order by f."predictedAt"`) as Row[];

const writeCsv = (name: string, rs: Row[]) => {
  const keys = [...new Set(rs.flatMap((r) => Object.keys(r)))];
  const esc = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
  writeFileSync(path.join(out, name), [keys.join(","), ...rs.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n");
};
writeCsv("trades.csv", trades);
writeCsv("radar_calls.csv", calls);
writeCsv("eligibility.csv", csLog);
writeCsv("rejection.csv", [...rejection].map(([k, n]) => { const [profile, side, stage] = k.split("|"); return { profile, side, stage, count: n }; }));
writeCsv("live_records.csv", live);
writeCsv("direction_grid.csv", grid);
writeCsv("scan_totals.csv", [...scanTotals].map(([profile, scans]) => ({ profile, scans })));
const hashFiles = ["scripts/futuresV7Backtest.ts", "src/modules/futures/strategies/engine.ts", "src/modules/futures/strategies/p0.strategies.ts", "src/modules/futures/strategies/research.strategies.ts",
  "src/modules/futures/strategies/scoring.ts", "src/modules/futures/strategies/trade.ts", "src/modules/futures/strategies/features.ts", "src/modules/futures/strategies/backtest.ts",
  "src/modules/futures/replay/scanner.ts", "src/modules/futures/replay/historicalContext.ts", "src/modules/futures/configurations/radar.config.ts"];
const fileHashes = Object.fromEntries(hashFiles.map((f) => [f, createHash("sha256").update(readFileSync(f)).digest("hex")]));
const configHash = createHash("sha256").update(JSON.stringify({ radar, sig, bt, md, fileHashes })).digest("hex");
writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ runId: `futures-v7-${new Date(now).toISOString()}`, configHash, fileHashes, generatedAt: new Date(now).toISOString(),
  dataTo: ist(now), costModel: RATE, slippageBps: 2, contractRule: "CS-MAX (CS-1, nearest available contract when the CS-1 contract expired)", architecture: "M4 hybrid, 4-hour context from spot", dataFrom: "2026-09-30", preregistration: "research/futures/v3-preregistration-2026-12-01.json" }, null, 1));
writeFileSync(path.join(out, "run.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(), tradingDays, preregistration: "research/futures/v3-preregistration-2026-12-01.json",
  cs1Examples: ["NIFTY", "SENSEX", "RELIANCE"].flatMap((u) => ["2026-11-10", "2026-11-19", "2026-11-23", "2026-11-25", "2026-12-01"].map((d) => ({ u, d, ...((x) => ({ chosen: x.chosenExpiry, reason: x.reason }))(cs1(u, Date.parse(`${d}T05:00:00Z`))) }))) }, null, 1));
console.log(`written ${out}`);
await prisma.$disconnect();

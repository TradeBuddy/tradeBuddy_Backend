/**
 * Levels 2-4: the UNCHANGED V1 strategies executed on ACTUAL Upstox futures prices vs the old spot execution, same
 * signals, same dates (research only; reads the Candle table - run scripts/upstoxFuturesHistory.ts first).
 *
 * Signals: unmodified engine on the spot charts (what the live radar analyses), each of the 16 strategies on its own,
 * production radar config (live filters ON), research-replay READY, from FROM (default 2026-09-30) to now.
 * Execution A (old): replay simulator on the spot entry-timeframe candles (entry zone, original stop, full exit at T2).
 * Execution B (actual): the same plan moved into futures prices with the basis at the signal minute, filled on the
 * futures contract's 1-minute candles: limit zone valid for the configured entry-validity bars, stop first when stop and
 * T2 fall in one minute, opening gaps through the stop fill at the open, Intraday flat at the session close, holding
 * limit = the same number of entry-timeframe bars as the spot simulator (in traded minutes), still open = marked at the
 * last futures price. Contract = the earliest-expiring listed contract with candles at the signal (Dec 2026: the next
 * month until 24 Nov, the near month after) - expired contracts need Upstox Plus. Both: one lot (current lot size),
 * 2 bps slippage per fill, dated charges (STT 0.05%).
 *
 *   FROM=2026-09-30 npx tsx scripts/futuresActualBacktest.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { signalsConfigSchema } from "../src/modules/futures/configurations/signals.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Scenario } from "../src/modules/futures/replay/simulate.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";

const DAY = 86_400_000, IST = 19_800_000;
const now = Date.now();
const FROM = Date.parse(`${process.env.FROM ?? "2026-09-30"}T09:15:00+05:30`);
const radar = radarConfigSchema.parse({});
const sig = signalsConfigSchema.parse({});
const bt = backtestConfigSchema.parse({});
const SLIP = 2 / 10_000;
const R = { brokerage: 20, exchange: 0.00173, sebi: 0.0001, stampBuy: 0.002, sttSell: 0.05, gst: 18 };
const TF_MIN: Record<string, number> = { "15minute": 15, "1hour": 60, "4hour": 240 };
const out = path.join("storage", "futures-actual-backtest", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const ist = (t: number) => new Date(t + IST).toISOString().slice(0, 16).replace("T", " ");
const cost = (side: "BUY" | "SELL", turnover: number) => {
  const b = R.brokerage, ex = (turnover * R.exchange) / 100, se = (turnover * R.sebi) / 100;
  return b + ex + se + (side === "SELL" ? (turnover * R.sttSell) / 100 : (turnover * R.stampBuy) / 100) + ((b + ex + se) * R.gst) / 100;
};
const S0: Scenario = { id: "V1", label: "V1", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };

const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const futIds = new Map((await prisma.instrument.findMany({ where: { instrumentKey: { in: contracts.map((c) => c.instrumentKey) } }, select: { id: true, instrumentKey: true } })).map((r) => [r.instrumentKey, r.id]));
const events = await repo.findHighImpactEvents(new Date(now - 1900 * DAY), new Date(now + DAY));
const eventAt = (t: number, u: string) => {
  const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= radar.eventWindowHours * 3_600_000 && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
  return { available: true, blockingEvent: hit ? hit.name : null };
};
const niftyId = ids.get(contracts.find((c) => c.underlying === "NIFTY")?.spotInstrumentKey ?? "");
const marketDaily = niftyId ? await load(niftyId, "day", false) : undefined;
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, name: true, marketsAffected: true } }))
  .map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vixDaily = vixId ? await load(vixId, "day", false) : [];

async function futures1m(id: string): Promise<Bar[]> {
  const rows = await prisma.candle.findMany({ where: { instrumentId: id, interval: "1minute" }, orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true } });
  return rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) } as unknown as Bar))
    .filter((b) => b.time + 60_000 <= now);
}
const idxAtOrBefore = (bars: Bar[], t: number) => { let lo = 0, hi = bars.length; while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].time + 60_000 <= t) lo = m + 1; else hi = m; } return lo - 1; };

type Row = Record<string, string | number | null>;
const rows: Row[] = [];
const NEAR_FROM = "2026-11-24"; // Dec contract is the near month from the day after the Nov expiry
for (const profile of ["INTRADAY", "SWING", "POSITIONAL"] as Profile[]) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const tfMin = TF_MIN[tfs.entry];
  const validMs = sig.entryValidityBars[profile] * tfMin * 60_000;
  const maxMinutes = bt.maxHoldingBars[profile] * tfMin;
  const t0 = Date.now();
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    const fid = futIds.get(c.instrumentKey);
    if (!id) continue;
    const hasVolume = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hasVolume), confirmation: await load(id, tfs.confirmation, hasVolume), primary: await load(id, tfs.primary, hasVolume), daily: await load(id, "day", hasVolume) };
    const ctxS = seriesContext(bars.entry);
    const sets = ALL_STRATEGIES.map((s) => ({ key: s.id, enabled: [s.id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null,
      assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets, marketDaily, calendar, vixDaily, window: { from: FROM - 10 * DAY, to: now } } as Parameters<typeof scanSymbolSets>[0]);
    const fb = fid ? await futures1m(fid) : [];
    const closes = bars.entry.map((b) => b.close);
    for (const s0 of ALL_STRATEGIES) {
      for (const rec of toRecommendations(bySet[s0.id] ?? []).recommendations) {
        const s = rec.scan;
        if (s.t < FROM || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        const dir = s.signal === "BUY" ? 1 : -1;
        const row: Row = { signal_time: ist(s.t), day: istDate(s.t), period: istDate(s.t) >= NEAR_FROM ? "near month (from 24 Nov)" : "next month (30 Sep - 23 Nov)", profile, strategy: s0.id, side: s.signal,
          symbol: c.underlying, segment: c.segment, contract: c.tradingSymbol, lot: c.lotSize, atr: s.indicators.atr, spot_price: s.price };
        // direction on spot: entry-timeframe close 5 bars later
        const i = s.barIndex;
        row.spot_dir5 = i + 5 < closes.length ? (dir * (closes[i + 5] - s.price) > 0 ? 1 : 0) : null;
        // A. spot execution (old)
        const a = simulate(rec, ctxS, c.lotSize, profile, S0, { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget }).trade;
        if (a) {
          const ch = cost(dir === 1 ? "BUY" : "SELL", a.entryPrice * c.lotSize) + cost(dir === 1 ? "SELL" : "BUY", a.exitPrice * c.lotSize);
          const risk = Math.abs(a.entryPrice - a.stop) * c.lotSize;
          Object.assign(row, { spot_status: a.exitReason === "END_OF_DATA" ? "OPEN" : "CLOSED", spot_exit_reason: a.exitReason, spot_gross: +a.grossPnl.toFixed(2), spot_costs: +ch.toFixed(2), spot_net: +(a.grossPnl - ch).toFixed(2),
            spot_R: +((a.grossPnl - ch) / risk).toFixed(3), spot_mfeR: a.mfeR, spot_maeR: a.maeR, spot_stop_then_target: null });
        } else row.spot_status = "NOT FILLED";
        // B. futures execution (actual)
        const k = idxAtOrBefore(fb, s.t);
        if (k < 0 || s.t - fb[k].time > 30 * 60_000) { row.fut_status = "DATA_UNAVAILABLE"; rows.push(row); continue; }
        const basis = fb[k].close - s.price;
        const lo = s.entryMin + basis, hi = (s.entryMax ?? s.entryMin) + basis, stop = s.stop + basis, t1 = s.targets[0] + basis, t2 = s.targets[1] + basis;
        row.basis = +basis.toFixed(2);
        // direction on futures: price 5 entry-timeframe bars after the signal
        const k5 = idxAtOrBefore(fb, s.t + 5 * tfMin * 60_000);
        row.fut_dir5 = k5 > k && fb[k5].time + 60_000 <= now && s.t + 5 * tfMin * 60_000 <= now ? (dir * (fb[k5].close - fb[k].close) > 0 ? 1 : 0) : null;
        let f = -1;
        for (let j = k + 1; j < fb.length && fb[j].time < s.t + validMs; j++) if (fb[j].low <= hi && fb[j].high >= lo) { f = j; break; }
        if (f < 0) { row.fut_status = fb.length && fb[fb.length - 1].time >= s.t + validMs ? "NOT FILLED" : "PENDING"; rows.push(row); continue; }
        const b0 = fb[f];
        const raw = b0.open >= lo && b0.open <= hi ? b0.open : dir === 1 ? (b0.open > hi ? hi : lo) : (b0.open < lo ? lo : hi);
        const fill = raw * (1 + dir * SLIP);
        if (!(dir * (fill - stop) > 0)) { row.fut_status = "NOT FILLED"; rows.push(row); continue; }
        const risk = Math.abs(fill - stop);
        let exit: { price: number; reason: string; j: number } | null = null, mfe = 0, mae = 0, t1Hit = false;
        for (let j = f; j < fb.length && !exit; j++) {
          const b = fb[j];
          if (j > f && dir * (b.open - stop) <= 0) { exit = { price: b.open, reason: "STOP (gap)", j }; break; }
          mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - fill)) / risk);
          mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - fill)) / risk);
          if (dir === 1 ? b.high >= t1 : b.low <= t1) t1Hit = true;
          const sh = dir === 1 ? b.low <= stop : b.high >= stop, th = dir === 1 ? b.high >= t2 : b.low <= t2;
          if (sh) { exit = { price: stop, reason: th ? "STOP (same minute as T2)" : "STOP", j }; break; }
          if (th) { exit = { price: t2, reason: "TARGET", j }; break; }
          const lastOfDay = j + 1 >= fb.length || istDate(fb[j + 1].time) !== istDate(b.time);
          if (profile === "INTRADAY" && lastOfDay && (j + 1 < fb.length || istDate(b.time) !== istDate(now))) { exit = { price: b.close, reason: "SESSION_END", j }; break; }
          if (j - f + 1 >= maxMinutes) { exit = { price: b.close, reason: "TIME", j }; break; }
        }
        // after a stop: did price reach T2 within the holding window anyway?
        let stopThenTarget: number | null = null;
        if (exit && exit.reason.startsWith("STOP")) {
          stopThenTarget = 0;
          for (let j = exit.j + 1; j < Math.min(fb.length, f + maxMinutes); j++) if (dir === 1 ? fb[j].high >= t2 : fb[j].low <= t2) { stopThenTarget = 1; break; }
        }
        const last = fb[fb.length - 1];
        const px = exit ? exit.price : last.close;
        const xf = px * (1 - dir * SLIP);
        const gross = dir * (xf - fill) * c.lotSize;
        const ch = cost(dir === 1 ? "BUY" : "SELL", fill * c.lotSize) + cost(dir === 1 ? "SELL" : "BUY", xf * c.lotSize);
        Object.assign(row, { fut_status: exit ? "CLOSED" : "OPEN", fut_fill_time: ist(b0.time), fut_fill: +fill.toFixed(2), fut_stop: +stop.toFixed(2), fut_t2: +t2.toFixed(2),
          fut_exit_time: ist(exit ? fb[exit.j].time : last.time), fut_exit: +xf.toFixed(2), fut_exit_reason: exit ? exit.reason : "still open", fut_t1: t1Hit ? 1 : 0, fut_mfeR: +mfe.toFixed(3), fut_maeR: +mae.toFixed(3),
          fut_gross: +gross.toFixed(2), fut_costs: +ch.toFixed(2), fut_net: +(gross - ch).toFixed(2), fut_R: +((gross - ch) / (risk * c.lotSize)).toFixed(3), fut_stop_then_target: stopThenTarget,
          fill_minutes_after_signal: Math.round((b0.time - s.t) / 60_000), entry_vs_signal_atr: s.indicators.atr ? +((dir * (fill - (s.price + basis))) / s.indicators.atr).toFixed(3) : null,
          stop_atr: s.indicators.atr ? +(risk / s.indicators.atr).toFixed(3) : null });
        rows.push(row);
      }
    }
  }
  console.log(`${profile}: ${rows.filter((r) => r.profile === profile).length} signals in ${Math.round((Date.now() - t0) / 1000)}s`);
}
const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
const esc = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
writeFileSync(path.join(out, "signals.csv"), [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n");
writeFileSync(path.join(out, "run.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(), from: new Date(FROM).toISOString(), signals: rows.length, contracts: contracts.length }, null, 1));
console.log(`written ${out}`);
await prisma.$disconnect();

/**
 * Recent-days futures backtest with ACTUAL futures execution (research only; read-only Upstox market data).
 *
 * Signals: the unmodified V1 engine on the spot charts (exactly what the live radar analyses), every strategy on its own,
 * production radar config (market-trend + context filters ON), research-replay READY (validation gate not applied - it
 * would block everything). Execution: the near-month futures contract's own 1-MINUTE candles from Upstox V3 (historical
 * + today's intraday): levels moved into futures prices with the basis at the signal minute (futures close - spot close,
 * as the live engine does), limit-zone entry valid for the configured entry-validity bars, stop and full exit at T2
 * (exit-v1), stop first when both are inside one minute, intraday flat at the session close, swing / positional still
 * open = marked to the last futures price. One lot (current lot size), 2 bps slippage per fill, dated charges (STT 0.05%).
 *
 *   DAYS=2026-11-30,2026-12-01 npx tsx scripts/futuresRecentBacktest.ts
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
import { toRecommendations } from "../src/modules/futures/replay/simulate.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";
import { getHistoricalCandles, getIntradayCandles } from "../src/integrations/upstox/upstox.client.js";
import { getAccessToken } from "../src/services/connection.service.js";

const DAY = 86_400_000, IST = 19_800_000;
const now = Date.now();
const days = (process.env.DAYS ?? "2026-11-30,2026-12-01").split(",").map((d) => d.trim());
const radar = radarConfigSchema.parse({});
const sig = signalsConfigSchema.parse({});
const bt = backtestConfigSchema.parse({});
const SLIP = 2 / 10_000;
const RATES = { brokerage: 20, exchange: 0.00173, sebi: 0.0001, stampBuy: 0.002, sttSell: 0.05, gst: 18 };
const TF_MIN: Record<string, number> = { "15minute": 15, "1hour": 60, "4hour": 240 };
const out = path.join("storage", "futures-recent-backtest", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const ist = (t: number) => new Date(t + IST).toISOString().slice(0, 16).replace("T", " ");
const orderCost = (side: "BUY" | "SELL", turnover: number) => {
  const b = RATES.brokerage, ex = (turnover * RATES.exchange) / 100, se = (turnover * RATES.sebi) / 100;
  return b + ex + se + (side === "SELL" ? (turnover * RATES.sttSell) / 100 : (turnover * RATES.stampBuy) / 100) + ((b + ex + se) * RATES.gst) / 100;
};

const conn = await prisma.brokerConnection.findFirst({ where: { broker: "UPSTOX", status: "CONNECTED" }, orderBy: { lastTokenUpdatedAt: "desc" } });
if (!conn) throw new Error("No Upstox connection");
const token = await getAccessToken(conn.userId);

const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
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

// futures 1-minute bars (time = bar open, ms) from Upstox: historical (completed days) + today's intraday
const futCache = new Map<string, Bar[]>();
async function futures1m(key: string): Promise<Bar[]> {
  if (futCache.has(key)) return futCache.get(key)!;
  const from = days[0], to = days[days.length - 1];
  const rows: any[] = [];
  const h = await getHistoricalCandles(key, "minutes", "1", to, from, token);
  rows.push(...(h.data?.candles ?? []));
  await new Promise((r) => setTimeout(r, 300));
  if (to === istDate(now)) { const i = await getIntradayCandles(key, "minutes", "1", token); rows.push(...(i.data?.candles ?? [])); await new Promise((r) => setTimeout(r, 300)); }
  const seen = new Set<number>();
  const bars = rows.map((c) => ({ time: Date.parse(c[0]), open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5], oi: c[6] }))
    .filter((b) => b.time + 60_000 <= now && !seen.has(b.time) && seen.add(b.time)).sort((a, b) => a.time - b.time) as unknown as Bar[];
  futCache.set(key, bars);
  return bars;
}

type Row = Record<string, string | number | null>;
const trades: Row[] = [];
const skipped: Row[] = [];
for (const profile of ["INTRADAY", "SWING", "POSITIONAL"] as Profile[]) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const validMs = sig.entryValidityBars[profile] * TF_MIN[tfs.entry] * 60_000;
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    if (!id) continue;
    const hasVolume = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hasVolume), confirmation: await load(id, tfs.confirmation, hasVolume), primary: await load(id, tfs.primary, hasVolume), daily: await load(id, "day", hasVolume) };
    const sets = ALL_STRATEGIES.map((s) => ({ key: s.id, enabled: [s.id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null,
      assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets, marketDaily, calendar, vixDaily } as Parameters<typeof scanSymbolSets>[0]);
    for (const s0 of ALL_STRATEGIES) {
      for (const rec of toRecommendations(bySet[s0.id] ?? []).recommendations) {
        const s = rec.scan;
        if (!days.includes(istDate(s.t)) || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
        const base: Row = { day: istDate(s.t), signal_time: ist(s.t), profile, strategy: s0.id, strategy_name: s0.name, side: s.signal, contract: c.tradingSymbol, lot: c.lotSize };
        const fb = await futures1m(c.instrumentKey);
        const atSignal = [...fb].reverse().find((b) => b.time + 60_000 <= s.t);
        if (!atSignal) { skipped.push({ ...base, reason: "DATA_UNAVAILABLE: no futures 1-minute candle at the signal time" }); continue; }
        const basis = atSignal.close - s.price;
        const dir = s.signal === "BUY" ? 1 : -1;
        const lo = s.entryMin + basis, hi = (s.entryMax ?? s.entryMin) + basis, stop = s.stop + basis, t1 = s.targets[0] + basis, t2 = s.targets[1] + basis;
        const after = fb.filter((b) => b.time >= s.t);
        const fillIdx = after.findIndex((b) => b.time < s.t + validMs && b.low <= hi && b.high >= lo);
        if (fillIdx < 0) { skipped.push({ ...base, reason: after.length ? "Entry zone not reached within the entry-validity window (expired untriggered)" : "No futures candles after the signal yet" }); continue; }
        const f = after[fillIdx];
        const raw = f.open >= lo && f.open <= hi ? f.open : dir === 1 ? (f.open > hi ? hi : lo) : (f.open < lo ? lo : hi);
        const fill = raw * (1 + dir * SLIP);
        const risk = Math.abs(fill - stop);
        if (!(dir * (fill - stop) > 0)) { skipped.push({ ...base, reason: "Fill beyond the stop" }); continue; }
        let exit: { price: number; reason: string; time: number } | null = null, mfe = 0, mae = 0, t1Hit = false;
        for (let k = fillIdx; k < after.length && !exit; k++) {
          const b = after[k];
          if (k > fillIdx && dir * (b.open - stop) <= 0) { exit = { price: b.open, reason: "STOP (gap)", time: b.time }; break; }
          mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - fill)) / risk);
          mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - fill)) / risk);
          if (dir === 1 ? b.high >= t1 : b.low <= t1) t1Hit = true;
          const stopHit = dir === 1 ? b.low <= stop : b.high >= stop, tgtHit = dir === 1 ? b.high >= t2 : b.low <= t2;
          if (stopHit) { exit = { price: stop, reason: tgtHit ? "STOP (stop and T2 in the same minute)" : "STOP", time: b.time }; break; }
          if (tgtHit) { exit = { price: t2, reason: "T2", time: b.time }; break; }
          const lastOfDay = k + 1 >= after.length || istDate(after[k + 1].time) !== istDate(b.time);
          if (profile === "INTRADAY" && lastOfDay && istDate(b.time) !== istDate(now)) { exit = { price: b.close, reason: "SESSION_END", time: b.time }; break; }
        }
        const last = after[after.length - 1];
        const open = !exit;
        const px = open ? last.close : exit!.price;
        const exitFill = px * (1 - dir * SLIP);
        const gross = dir * (exitFill - fill) * c.lotSize;
        const charges = orderCost(dir === 1 ? "BUY" : "SELL", fill * c.lotSize) + orderCost(dir === 1 ? "SELL" : "BUY", exitFill * c.lotSize);
        const net = gross - charges;
        trades.push({ ...base, basis: +basis.toFixed(2), entry_zone: `${lo.toFixed(2)}-${hi.toFixed(2)}`, fill_time: ist(f.time), fill: +fill.toFixed(2), stop: +stop.toFixed(2), t1: +t1.toFixed(2), t2: +t2.toFixed(2),
          status: open ? "OPEN (marked to market)" : "CLOSED", exit_time: ist(open ? last.time : exit!.time), exit: +exitFill.toFixed(2), exit_reason: open ? "still open" : exit!.reason,
          t1_reached: t1Hit ? "Y" : "N", mfeR: +mfe.toFixed(2), maeR: +mae.toFixed(2), gross: +gross.toFixed(2), charges: +charges.toFixed(2), net: +net.toFixed(2), R: +(net / (risk * c.lotSize)).toFixed(3),
          risk_per_lot: +(risk * c.lotSize + charges).toFixed(0) });
      }
    }
  }
}
const csv = (rows: Row[]) => { if (!rows.length) return ""; const h = Object.keys(rows[0]); return [h.join(","), ...rows.map((r) => h.map((k) => (typeof r[k] === "string" ? `"${String(r[k]).replace(/"/g, '""')}"` : r[k] ?? "")).join(","))].join("\n") + "\n"; };
writeFileSync(path.join(out, "trades.csv"), csv(trades));
writeFileSync(path.join(out, "not_traded.csv"), csv(skipped));
writeFileSync(path.join(out, "run.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(), days, contracts: contracts.length, trades: trades.length, notTraded: skipped.length, futuresContractsFetched: futCache.size }, null, 1));
console.log(`trades ${trades.length}, not traded ${skipped.length}, futures contracts fetched ${futCache.size} -> ${out}`);
await prisma.$disconnect();

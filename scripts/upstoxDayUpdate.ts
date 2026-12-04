/**
 * Daily Upstox top-up for the futures research / forward check (research only, read-only Upstox calls).
 * Fetches one trading day's candles for the futures universe and stores them in the existing Candle table (duplicates skipped):
 *   - near-month and next-month futures: 1-minute (with OI), 15-minute, 1-hour; daily candles for the last 10 days
 *   - spot underlyings (incl. NIFTY) and India VIX: 1-minute, 15-minute, 1-hour; daily / weekly for the last 10 / 30 days
 *   - sector-peer research files (storage/upstox-sector-peers): 1-minute candles appended for the missing days
 * For today it uses Upstox's intraday endpoint (the historical endpoint only has completed sessions); for a past date
 * the historical endpoint. Nothing synthetic: a failed or empty fetch is reported as DATA_UNAVAILABLE.
 *
 *   DATE=2026-12-02 npx tsx scripts/upstoxDayUpdate.ts        (DATE defaults to today, IST)
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { getHistoricalCandles, getIntradayCandles } from "../src/integrations/upstox/upstox.client.js";
import { mapCandleTuple } from "../src/integrations/upstox/upstox.mapper.js";
import * as candleRepo from "../src/repositories/candle.repository.js";
import { getAccessToken } from "../src/services/connection.service.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";

const DAY = 86_400_000, IST = 19_800_000;
const iso = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const today = iso(Date.now());
const DATE = process.env.DATE ?? today;
const isToday = DATE === today;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const conn = await prisma.brokerConnection.findFirst({ where: { broker: "UPSTOX", status: "CONNECTED" }, orderBy: { lastTokenUpdatedAt: "desc" } });
if (!conn) throw new Error("No connected Upstox account - log in to Upstox in the app first.");
const token = await getAccessToken(conn.userId);

let requests = 0, rateLimited = 0;
/** Paced (~1 request/second) with back-off; Upstox rate-limits bursts with HTTP 429. */
async function fetchCandles(key: string, unit: string, n: string, from: string, to: string, intraday: boolean): Promise<unknown[] | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(attempt === 0 ? 1000 : 30_000 * attempt);
    requests++;
    try {
      const r = intraday ? await getIntradayCandles(key, unit, n, token) : await getHistoricalCandles(key, unit, n, to, from, token);
      return (r.data?.candles ?? []) as unknown[];
    } catch {
      rateLimited++;
    }
  }
  return null;
}
const onDate = (rows: unknown[]) => rows.filter((c) => String((c as unknown[])[0]).slice(0, 10) === DATE);

// Pre-check with the real HTTP status: 401 = token expired (Upstox tokens expire every morning) -> stop;
// 429 = rate limited -> wait and retry (60 s, 2 min, 4 min, 8 min).
{
  const url = `${env.upstox.v3ApiBaseUrl}/historical-candle/intraday/${encodeURIComponent("NSE_INDEX|Nifty 50")}/minutes/1`;
  let ok = false;
  for (let attempt = 0; attempt < 5 && !ok; attempt++) {
    if (attempt) await sleep(60_000 * 2 ** (attempt - 1));
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (res.status === 401) throw new Error("Upstox token expired (401) - log in to Upstox in the app again, then re-run.");
    ok = res.ok;
    if (!ok) console.log(`Upstox pre-check HTTP ${res.status}${res.status === 429 ? " (rate limited)" : ""} - retrying`);
  }
  if (!ok) throw new Error("Upstox still unavailable / rate limited after ~15 minutes - re-run later.");
}
const contracts = await listContracts(Date.parse(`${DATE}T04:00:00Z`));
const byUnderlying = new Map<string, typeof contracts>();
for (const c of contracts) byUnderlying.set(c.underlying, [...(byUnderlying.get(c.underlying) ?? []), c].sort((a, b) => a.expiry.localeCompare(b.expiry)));
const futKeys = [...byUnderlying.values()].flatMap((cs) => cs.slice(0, 2).map((c) => c.instrumentKey));
const spotKeys = [...new Set([...contracts.map((c) => c.spotInstrumentKey).filter((k): k is string => !!k), "NSE_INDEX|India VIX"])];
const ids = new Map((await prisma.instrument.findMany({ where: { instrumentKey: { in: [...futKeys, ...spotKeys] } }, select: { id: true, instrumentKey: true } })).map((r) => [r.instrumentKey, r.id]));

const INTRA: Array<[string, string, string]> = [["minutes", "1", "1minute"], ["minutes", "15", "15minute"], ["hours", "1", "1hour"]];
type Gap = { instrument: string; kind: string; interval: string; problem: string; derivable: string };
const gaps: Gap[] = [];
const missing: string[] = [];
let stored = 0;
const symbolOf = new Map<string, string>([...contracts.map((c) => [c.instrumentKey, `${c.underlying} FUT ${c.expiry}`] as [string, string]),
  ...contracts.filter((c) => c.spotInstrumentKey).map((c) => [c.spotInstrumentKey!, `${c.underlying} spot`] as [string, string]), ["NSE_INDEX|India VIX", "India VIX"]]);
/** Whether a missing piece can be calculated from data that IS available (never estimated otherwise). */
function derivable(kind: string, interval: string, haveMinute: boolean): string {
  if (interval === "instrument") return "NO - instrument master row missing; nothing can be fetched or derived";
  if (interval === "1minute") return kind === "FUT" ? "NO - futures minute prices / OI cannot be derived; signals on this contract are DATA UNAVAILABLE"
    : kind === "PEER" ? "NO - the sector read uses the remaining peers (needs at least 3)" : "NO - spot cannot be derived from futures (basis); fair value / sector reads unavailable";
  if (interval === "OI") return "NO - OI cannot be derived from price or volume; OI-based fields are UNAVAILABLE";
  if (interval === "15minute" || interval === "1hour") return haveMinute ? "YES - aggregate the day's 1-minute candles (open, high, low, close, summed volume, last OI)" : "NO - the 1-minute candles are missing too";
  if (interval === "day") return haveMinute ? "PARTLY - OHLCV from the 1-minute candles; daily OI = last minute's OI, which can differ from the exchange settlement OI" : "NO - the 1-minute candles are missing too";
  if (interval === "week") return "PARTLY - from daily candles of the week, if those are complete";
  return "NO";
}
const gap = (key: string, kind: string, interval: string, problem: string, haveMinute: boolean) => {
  missing.push(`${symbolOf.get(key) ?? key} ${interval}: ${problem}`);
  gaps.push({ instrument: symbolOf.get(key) ?? key, kind, interval, problem, derivable: derivable(kind, interval, haveMinute) });
};
const work = [...futKeys.map((k) => ({ key: k, kind: "FUT" })), ...spotKeys.map((k) => ({ key: k, kind: "SPOT" }))];
const t0 = Date.now();
for (const [i, w] of work.entries()) {
  const id = ids.get(w.key);
  if (!id) { gap(w.key, w.kind, "instrument", "no instrument row", false); continue; }
  let haveMinute = false;
  for (const [unit, n, interval] of INTRA) {
    const rows = await fetchCandles(w.key, unit, n, DATE, DATE, isToday);
    if (rows === null) { gap(w.key, w.kind, interval, "fetch failed after retries", haveMinute); continue; }
    const day = onDate(rows);
    if (!day.length) { gap(w.key, w.kind, interval, `no candles on ${DATE}`, haveMinute); continue; }
    if (interval === "1minute") {
      haveMinute = true;
      const noOI = day.filter((c) => { const v = (c as unknown[])[6]; return v === null || v === undefined || Number(v) <= 0; }).length;
      if (w.kind === "FUT" && noOI) gap(w.key, w.kind, "OI", `${noOI} of ${day.length} minutes without OI`, true);
    }
    stored += await candleRepo.upsertMany(id, interval, day.map((c) => mapCandleTuple(c as never)));
  }
  const htf: Array<[string, string, number]> = w.kind === "FUT" ? [["days", "day", 10]] : [["days", "day", 10], ["weeks", "week", 30]];
  for (const [unit, interval, back] of htf) {
    const rows = await fetchCandles(w.key, unit, "1", iso(Date.parse(DATE) - back * DAY), DATE, false);
    if (rows?.length) stored += await candleRepo.upsertMany(id, interval, rows.map((c) => mapCandleTuple(c as never)));
    else if (!isToday) gap(w.key, w.kind, interval, rows === null ? "fetch failed after retries" : "no candles", haveMinute); // today's daily / weekly candle only exists after the session
  }
  process.stdout.write(`\r${i + 1}/${work.length} instruments, ${requests} requests, ${Math.round((Date.now() - t0) / 1000)}s   `);
}

// sector-peer research files: append the missing days' 1-minute candles
const peerDir = path.join("storage", "upstox-sector-peers");
let peersUpdated = 0;
if (existsSync(peerDir)) for (const f of readdirSync(peerDir)) {
  const file = path.join(peerDir, f);
  const j = JSON.parse(readFileSync(file, "utf8")) as { symbol: string; instrumentKey: string; source: string; candles: unknown[][] };
  const last = j.candles.reduce((m, c) => (String(c[0]) > m ? String(c[0]) : m), "").slice(0, 10);
  if (last >= DATE) continue;
  const add: unknown[][] = [];
  const histFrom = iso(Date.parse(last) + DAY), histTo = isToday ? iso(Date.parse(DATE) - DAY) : DATE;
  if (histFrom <= histTo) add.push(...(((await fetchCandles(j.instrumentKey, "minutes", "1", histFrom, histTo, false)) ?? []) as unknown[][]));
  if (isToday) add.push(...(onDate((await fetchCandles(j.instrumentKey, "minutes", "1", DATE, DATE, true)) ?? []) as unknown[][]));
  if (!add.length) { missing.push(`peer ${j.symbol}: no candles after ${last}`); gaps.push({ instrument: `${j.symbol} (sector peer)`, kind: "PEER", interval: "1minute", problem: `no candles after ${last}`, derivable: derivable("PEER", "1minute", false) }); continue; }
  const seen = new Set(j.candles.map((c) => String(c[0])));
  j.candles.push(...add.filter((c) => !seen.has(String(c[0]))));
  writeFileSync(file, JSON.stringify(j));
  peersUpdated++;
}

mkdirSync(path.join("research", "day-checks"), { recursive: true });
writeFileSync(path.join("research", "day-checks", `data_availability_${DATE}.json`), JSON.stringify({ date: DATE, generatedAt: new Date().toISOString(), source: "Upstox V3 only",
  instruments: work.length, futuresContracts: futKeys.length, spotInstruments: spotKeys.length, sectorPeersUpdated: peersUpdated, candlesStored: stored, requests, retries: rateLimited, gaps }, null, 1));
console.log(`\n${DATE}: ${work.length} instruments, ${peersUpdated} sector peers updated, ${stored} candles stored, ${requests} requests (${rateLimited} retries)`);
if (missing.length) console.log(`DATA_UNAVAILABLE (${missing.length}):\n  ${missing.slice(0, 40).join("\n  ")}${missing.length > 40 ? "\n  ..." : ""}`);
await prisma.$disconnect();

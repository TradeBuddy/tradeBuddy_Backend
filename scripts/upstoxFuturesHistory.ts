/**
 * Download every candle Upstox provides WITHOUT Upstox Plus for the currently listed futures contracts (all
 * underlyings, current / next / far month, NSE + BSE): 1-minute, 15-minute, 1-hour and daily, with open interest,
 * from each contract's listing date to today. Stored in the existing Candle table (duplicates skipped). Read-only
 * Upstox V3 historical-candle calls through the existing token management; paced; nothing synthetic.
 *
 * Also writes a coverage report (storage/upstox-futures-history/<run>/coverage.csv) with first / last candle, counts,
 * OI coverage and every trading session that has no candles (DATA_UNAVAILABLE, never filled in). Expired contracts are
 * not reachable without Upstox Plus (UDAPI1149) and are listed as such.
 *
 *   npx tsx scripts/upstoxFuturesHistory.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { getHistoricalCandles } from "../src/integrations/upstox/upstox.client.js";
import { mapCandleTuple } from "../src/integrations/upstox/upstox.mapper.js";
import * as candleRepo from "../src/repositories/candle.repository.js";
import { marketDataToken } from "../src/services/marketDataStore/derivativeHistory.service.js";
import { sessionFor } from "../src/services/exchangeCalendar.js";

const DAY = 86_400_000, IST = 19_800_000;
const PAUSE = 260;
const now = Date.now();
const today = new Date(now + IST).toISOString().slice(0, 10);
const out = path.join("storage", "upstox-futures-history", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
// The central admin Upstox account that feeds every user (per-user logins are no longer used).
const token = await marketDataToken();
if (!token) throw new Error("No connected central Upstox account - log in from the admin panel first.");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (t: number) => new Date(t + IST).toISOString().slice(0, 10);

// unit/interval, app interval name, max days per request (Upstox V3 limits: minutes <= 15 -> 1 month, hours -> 1 quarter)
const PLAN: Array<{ unit: string; n: string; interval: string; chunk: number }> = [
  { unit: "days", n: "1", interval: "day", chunk: 3650 },
  { unit: "hours", n: "1", interval: "1hour", chunk: 85 },
  { unit: "minutes", n: "15", interval: "15minute", chunk: 28 },
  { unit: "minutes", n: "1", interval: "1minute", chunk: 28 },
];

const contracts = await prisma.instrument.findMany({
  where: { instrumentType: "FUTURE", expiry: { gte: new Date(`${today}T00:00:00Z`) } },
  orderBy: [{ underlyingSymbol: "asc" }, { expiry: "asc" }],
  select: { id: true, instrumentKey: true, symbol: true, underlyingSymbol: true, expiry: true, lotSize: true, exchange: true },
});
const expiredLocal = await prisma.instrument.count({ where: { instrumentType: "FUTURE", expiry: { lt: new Date(`${today}T00:00:00Z`) } } });

type Cov = { underlying: string; contract: string; key: string; expiry: string; lot: number; interval: string; first: string; last: string; candles: number; withOI: number; inserted: number; sessionsExpected: number; sessionsMissing: string[]; error: string };
const coverage: Cov[] = [];
let requests = 0;
async function fetchRange(key: string, unit: string, n: string, from: string, to: string) {
  await sleep(PAUSE);
  requests++;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await getHistoricalCandles(key, unit, n, to, from, token);
      return r.data?.candles ?? [];
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
  return [];
}

const t0 = Date.now();
for (const c of contracts) {
  // listing date = first daily candle (one call covers the whole contract life)
  for (const p of PLAN) {
    const row: Cov = { underlying: c.underlyingSymbol ?? c.symbol, contract: c.symbol, key: c.instrumentKey, expiry: c.expiry!.toISOString().slice(0, 10), lot: c.lotSize, interval: p.interval,
      first: "", last: "", candles: 0, withOI: 0, inserted: 0, sessionsExpected: 0, sessionsMissing: [], error: "" };
    try {
      const listedFrom = coverage.find((x) => x.key === c.instrumentKey && x.interval === "day")?.first || iso(now - 200 * DAY);
      const all: any[] = [];
      let end = now;
      const start = Date.parse(listedFrom);
      while (end >= start) {
        const from = Math.max(start, end - (p.chunk - 1) * DAY);
        all.push(...(await fetchRange(c.instrumentKey, p.unit, p.n, iso(from), iso(end))));
        end = from - DAY;
      }
      const seen = new Set<string>();
      const uniq = all.filter((x) => !seen.has(x[0]) && seen.add(x[0]));
      const mapped = uniq.map(mapCandleTuple);
      row.candles = mapped.length;
      row.withOI = mapped.filter((m) => m.openInterest !== null && m.openInterest !== undefined && Number(m.openInterest) > 0).length;
      if (mapped.length) {
        const ts = mapped.map((m) => m.timestamp.getTime()).sort((a, b) => a - b);
        row.first = iso(ts[0]); row.last = iso(ts[ts.length - 1]);
        row.inserted = await candleRepo.upsertMany(c.id, p.interval, mapped);
        // trading sessions between listing and today without a single candle at this interval
        const have = new Set(ts.map(iso));
        for (let d = Date.parse(row.first); d <= Date.parse(today); d += DAY) {
          const key = new Date(d).toISOString().slice(0, 10);
          const s = sessionFor(key);
          if (!s) continue;
          if (key === today && p.interval === "day") continue; // today's daily candle isn't complete yet
          row.sessionsExpected++;
          if (!have.has(key)) row.sessionsMissing.push(key);
        }
      }
    } catch (e) {
      row.error = (e as Error).message;
    }
    coverage.push(row);
  }
  process.stdout.write(`\r${coverage.length / PLAN.length}/${contracts.length} contracts, ${requests} requests, ${Math.round((Date.now() - t0) / 1000)}s   `);
}

const esc = (v: unknown) => (typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
const header = ["underlying", "contract", "instrument_key", "expiry", "lot_size", "interval", "first", "last", "candles", "with_oi", "newly_inserted", "sessions_expected", "sessions_missing", "missing_dates", "error"];
writeFileSync(path.join(out, "coverage.csv"), [header.join(","), ...coverage.map((r) => [r.underlying, r.contract, r.key, r.expiry, r.lot, r.interval, r.first, r.last, r.candles, r.withOI, r.inserted, r.sessionsExpected, r.sessionsMissing.length, r.sessionsMissing.join(" "), r.error].map(esc).join(","))].join("\n") + "\n");
writeFileSync(path.join(out, "run.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(), contracts: contracts.length, expiredContractsInLocalTable: expiredLocal,
  expiredAccess: "DATA_UNAVAILABLE - Upstox Expired Instruments APIs need Upstox Plus (UDAPI1149)", requests, seconds: Math.round((Date.now() - t0) / 1000), plan: PLAN }, null, 1));
console.log(`\nwritten ${out}`);
await prisma.$disconnect();

/**
 * Market data store - run by hand what the server also runs on its own every day (read-only Upstox market data).
 *
 *   npm run data -- status       what is stored, and backfill progress
 *   npm run data -- backfill     spot history (any plan) + every expired contract Upstox still serves (Upstox Plus)
 *                                [MAX_REQUESTS=1500]  stops after that many Upstox requests; run again to continue
 *   npm run data -- capture      today's (and missed days') 1-minute candles of live futures + nearby index options
 *   npm run data -- guard        database size check; archives the oldest intraday option/futures/stock months above DB_MAX_SIZE_GB
 *   npm run data -- plus         is Upstox Plus active on the connected account?
 *   npm run data -- report       everything stored, per index / stock / option underlying / futures (also saved to storage/reports/)
 *   npm run data -- expiry NIFTY 2024-10-03 [futures]   one expiry by hand (index options, or futures with "futures")
 */
import { prisma } from "../src/config/database.js";
import { mkdir, writeFile } from "node:fs/promises";
import { env } from "../src/config/env.js";
import { backfillSingleExpiry, backfillStatus, marketDataToken, runBackfill, runDailyCapture } from "../src/services/marketDataStore/derivativeHistory.service.js";
import { runStorageGuard, storageUsage } from "../src/services/marketDataStore/storageGuard.service.js";
import { getExpiries, isPlusRequired } from "../src/integrations/upstox/upstoxExpired.client.js";

const command = process.argv[2] ?? "status";

async function main(): Promise<void> {
  switch (command) {
    case "status": {
      const s = await backfillStatus();
      console.log("Progress (DataBackfillItem):");
      console.table(s.items);
      console.log("Stored candles:");
      console.table(s.candles.map((c) => ({ ...c, from: c.from?.toISOString().slice(0, 10), to: c.to?.toISOString().slice(0, 10) })));
      const u = await storageUsage();
      console.log(`Database: ${u.usedGb} GB used (files ${u.fileGb} GB, archive above ${env.storageGuard.maxSizeGb} GB) - disk free ${u.freeDiskGb} GB`);
      break;
    }
    case "backfill": {
      // Upstox tokens expire every morning (~03:30 IST): check once instead of marking every contract FAILED.
      const token = await marketDataToken();
      if (!token) { console.log("No connected Upstox account - log in to Upstox in the admin panel, then run this again."); break; }
      try {
        await getExpiries("NSE_INDEX|Nifty 50", token);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 401) { console.log("Upstox login has expired (tokens expire daily ~3:30 AM). Log in to Upstox again in the admin panel, then run this again."); break; }
        if (!isPlusRequired(error)) throw error;
      }
      const max = process.env.MAX_REQUESTS ? Number(process.env.MAX_REQUESTS) : undefined;
      console.log(await runBackfill(new Date(), { maxRequests: max }));
      break;
    }
    case "capture":
      console.log(await runDailyCapture());
      break;
    case "guard":
      console.log(await runStorageGuard());
      break;
    case "plus": {
      const token = await marketDataToken();
      if (!token) { console.log("No connected Upstox account."); break; }
      try {
        const expiries = await getExpiries("NSE_INDEX|Nifty 50", token);
        console.log(`Upstox Plus ACTIVE - NIFTY expired expiries available: ${expiries.length} (${expiries[0]} .. ${expiries[expiries.length - 1]})`);
      } catch (error) {
        console.log(isPlusRequired(error) ? "Upstox Plus NOT active on the connected account (UDAPI1149). Log in again in the admin panel after Plus is active." : `Check failed: ${(error as Error).message}`);
      }
      break;
    }
    case "report": {
      await report();
      break;
    }
    case "expiry": {
      const [symbol, expiry, kind] = process.argv.slice(3);
      if (!symbol || !expiry) { console.log("Usage: npm run data -- expiry NIFTY 2024-10-03 [futures]"); break; }
      console.log(await backfillSingleExpiry(symbol.toUpperCase(), expiry, kind === "futures"));
      break;
    }
    default:
      console.log("Commands: status | backfill | capture | guard | plus | report | expiry");
  }
}

/** What is stored, per underlying: spot candles by interval, expired/live options and futures. Printed and saved. */
async function report(): Promise<void> {
  const out: string[] = [];
  const log = (line = "") => { out.push(line); console.log(line); };
  const n = (x: bigint | number) => Number(x).toLocaleString("en-IN");
  const d = (x: Date | null) => (x ? x.toISOString().slice(0, 10) : "-");
  const pad = (v: string, w: number) => v.padEnd(w);
  const padL = (v: string, w: number) => v.padStart(w);

  const spot = await prisma.$queryRaw<Array<{ symbol: string; type: string; interval: string; rows: bigint; first: Date; last: Date }>>`
    SELECT i.symbol, i."instrumentType"::text AS type, c.interval, count(*) AS rows, min(c.timestamp) AS first, max(c.timestamp) AS last
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
    WHERE i."instrumentType" IN ('INDEX', 'EQUITY') AND c.interval IN ('day', '1minute')
    GROUP BY 1, 2, 3 ORDER BY 2 DESC, 1, 3`;
  const derivs = await prisma.$queryRaw<Array<{ underlying: string; type: string; interval: string; contracts: bigint; expiries: bigint; rows: bigint; firstExpiry: Date; lastExpiry: Date; first: Date; last: Date }>>`
    SELECT coalesce(i."underlyingSymbol", '?') AS underlying, i."instrumentType"::text AS type, c.interval,
           count(DISTINCT i.id) AS contracts, count(DISTINCT i.expiry) AS expiries, count(*) AS rows,
           min(i.expiry) AS "firstExpiry", max(i.expiry) AS "lastExpiry", min(c.timestamp) AS first, max(c.timestamp) AS last
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
    WHERE i."instrumentType" IN ('OPTION', 'FUTURE') AND c.interval IN ('1minute', '5minute')
    GROUP BY 1, 2, 3 ORDER BY 2, 1, 3`;
  const empties = await prisma.$queryRaw<Array<{ underlying: string; expiry: string; empty: bigint; total: bigint }>>`
    SELECT underlying, expiry, count(*) FILTER (WHERE status = 'EMPTY') AS empty, count(*) AS total
    FROM "DataBackfillItem" WHERE kind IN ('expired-option', 'expired-future')
    GROUP BY 1, 2 HAVING count(*) FILTER (WHERE status = 'EMPTY') > 0 ORDER BY 1, 2`;
  const failed = await prisma.dataBackfillItem.count({ where: { status: "FAILED" } });
  const u = await storageUsage();

  log(`MARKET DATA REPORT - ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`);
  log(`Database ${u.usedGb} GB used, disk free ${u.freeDiskGb} GB, failed downloads ${failed}`);

  for (const type of ["INDEX", "EQUITY"]) {
    const rows = spot.filter((r) => r.type === type);
    const symbols = [...new Set(rows.map((r) => r.symbol))];
    log();
    log(`${type === "INDEX" ? "INDICES" : "STOCKS"} (${symbols.length}) - spot candles`);
    log(`${pad("symbol", 14)} ${padL("daily rows", 11)}  ${pad("daily from .. to", 24)} ${padL("1-min rows", 12)}  1-min from .. to`);
    for (const sym of symbols) {
      const day = rows.find((r) => r.symbol === sym && r.interval === "day");
      const min = rows.find((r) => r.symbol === sym && r.interval === "1minute");
      log(`${pad(sym, 14)} ${padL(day ? n(day.rows) : "-", 11)}  ${pad(day ? `${d(day.first)} .. ${d(day.last)}` : "-", 24)} ${padL(min ? n(min.rows) : "-", 12)}  ${min ? `${d(min.first)} .. ${d(min.last)}` : "-"}`);
    }
  }

  for (const type of ["OPTION", "FUTURE"]) {
    const rows = derivs.filter((r) => r.type === type);
    log();
    log(`${type === "OPTION" ? "OPTIONS" : "FUTURES"} (${rows.length} underlying/interval groups)`);
    log(`${pad("underlying", 14)} ${pad("interval", 8)} ${padL("expiries", 8)} ${padL("contracts", 9)} ${padL("candles", 12)}  ${pad("expiries from .. to", 24)} candles from .. to`);
    for (const r of rows) {
      log(`${pad(r.underlying, 14)} ${pad(r.interval, 8)} ${padL(n(r.expiries), 8)} ${padL(n(r.contracts), 9)} ${padL(n(r.rows), 12)}  ${pad(`${d(r.firstExpiry)} .. ${d(r.lastExpiry)}`, 24)} ${d(r.first)} .. ${d(r.last)}`);
    }
    const total = rows.reduce((a, r) => a + Number(r.rows), 0);
    log(`${pad("TOTAL", 14)} ${pad("", 8)} ${padL("", 8)} ${padL(n(rows.reduce((a, r) => a + Number(r.contracts), 0)), 9)} ${padL(n(total), 12)}`);
  }

  const perExpiry = await prisma.$queryRaw<Array<{ underlying: string; expiry: Date; contracts: bigint; lo: number; hi: number; rows: bigint; first: Date; last: Date }>>`
    SELECT i."underlyingSymbol" AS underlying, i.expiry, count(DISTINCT i.id) AS contracts, min(i.strike)::float AS lo, max(i.strike)::float AS hi,
           count(*) AS rows, min(c.timestamp) AS first, max(c.timestamp) AS last
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
    WHERE i."instrumentType" = 'OPTION' AND c.interval = '1minute'
    GROUP BY 1, 2 ORDER BY 1, 2`;
  log();
  log("OPTIONS PER EXPIRY (1-minute, strikes near the money)");
  log(`${pad("underlying", 14)} ${pad("expiry", 10)} ${padL("contracts", 9)} ${pad("  strikes", 20)} ${padL("candles", 10)}  candles from .. to`);
  for (const r of perExpiry) {
    log(`${pad(r.underlying ?? "?", 14)} ${d(r.expiry)} ${padL(n(r.contracts), 9)}   ${pad(`${r.lo} - ${r.hi}`, 18)} ${padL(n(r.rows), 10)}  ${d(r.first)} .. ${d(r.last)}`);
  }

  log();
  log("NO DATA AT UPSTOX (contracts listed but no candles returned)");
  if (empties.length === 0) log("none");
  for (const e of empties) log(`${pad(e.underlying, 14)} expiry ${e.expiry}: ${n(e.empty)} of ${n(e.total)} contracts empty`);

  const dir = "storage/reports";
  await mkdir(dir, { recursive: true });
  const file = `${dir}/market-data-report-${new Date(Date.now() + 19_800_000).toISOString().slice(0, 16).replace(/[:T]/g, "-")}-IST.txt`;
  await writeFile(file, `${out.join("\n")}\n`);
  console.log(`\nSaved: ${file}`);
}

await main().finally(() => prisma.$disconnect());

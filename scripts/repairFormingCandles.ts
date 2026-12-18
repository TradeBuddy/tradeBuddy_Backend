/**
 * Repairs candles that were saved while still forming and never updated: downloads the finished candles from Upstox
 * and corrects only those rows (candle.repository.ts's upsertMany leaves every finished candle alone).
 *
 *   npx tsx scripts/repairFormingCandles.ts            (preview: counts only, changes nothing)
 *   npx tsx scripts/repairFormingCandles.ts --apply    (needs a valid Upstox login; best after market close)
 *   ... --apply --interval=day,week --pause=3000 --stop-on-limit   (during market hours: slow, and gives way to the live app)
 */
import { prisma } from "../src/config/database.js";
import { CANDLE_INTERVALS, candleFinalAt, isCandleInterval } from "../src/constants/candleIntervals.js";
import { getHistoricalCandles, getIntradayCandles } from "../src/integrations/upstox/upstox.client.js";
import { getExpiredCandles } from "../src/integrations/upstox/upstoxExpired.client.js";
import { mapCandleTuple } from "../src/integrations/upstox/upstox.mapper.js";
import * as candleRepository from "../src/repositories/candle.repository.js";
import * as connectionRepository from "../src/repositories/connection.repository.js";
import { buildDateChunks, fetchWithRateLimit } from "../src/services/candleSync.service.js";
import { istDateKey } from "../src/utils/marketHours.js";

/** Upstox rate-limits bursts; the live feed and the normal sync share the same account. */
const option = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const PAUSE_MS = Number(option("pause") ?? 1000);
const only = option("interval")?.split(",");
const types = option("type")?.split(",");
/** --patient: after a refused download, wait 100 seconds and try again, up to 6 times (Upstox blocks for about 90). */
const patient = process.argv.includes("--patient");
/** Ends the run at Upstox's first "too many requests" instead of waiting and trying again. */
const stopOnLimit = process.argv.includes("--stop-on-limit");
const apply = process.argv.includes("--apply");
/** --limit=N repairs only the first N symbol + timeframe pairs (a trial run). */
const limit = Number(process.argv.find((arg) => arg.startsWith("--limit="))?.slice(8) ?? Infinity);

interface Row { instrumentId: string; key: string; symbol: string; interval: string; timestamp: Date; updatedAt: Date; open: number; expiry: Date | null; type: string }

/** Every stored candle last written before it was final. Candles still running now are left to the normal sync. */
async function findForming(): Promise<Row[]> {
  const rows: Row[] = [];
  for (const interval of Object.keys(CANDLE_INTERVALS).filter((name) => !only || only.includes(name))) {
    const lengthMs = candleFinalAt(interval, new Date(0)).getTime();
    const found = await prisma.$queryRaw<Row[]>`
      SELECT c."instrumentId", i."instrumentKey" AS key, i.symbol, c.interval, c.timestamp, c."updatedAt", c.open::float8 AS open, i.expiry, i."instrumentType"::text AS type
      FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
      WHERE c.interval = ${interval} AND c."updatedAt" < c.timestamp + ${lengthMs}::float8 * INTERVAL '1 millisecond'`;
    rows.push(...found.filter((row) => (!types || types.includes(row.type)) && candleFinalAt(interval, row.timestamp).getTime() < Date.now()));
  }
  return rows;
}

async function retryLater<T>(download: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await download(); } catch (error) {
      if (attempt > 6) throw error;
      console.log(`download refused - waiting 100 seconds (try ${attempt} of 6)`);
      await new Promise((done) => setTimeout(done, 100_000));
    }
  }
}

const before = await findForming();
const byInterval = new Map<string, number>();
for (const row of before) byInterval.set(row.interval, (byInterval.get(row.interval) ?? 0) + 1);
console.log(`${before.length} candles to check:`, Object.fromEntries(byInterval));

const groups = new Map<string, Row[]>();
for (const row of before) groups.set(`${row.instrumentId}|${row.interval}`, [...(groups.get(`${row.instrumentId}|${row.interval}`) ?? []), row]);

if (!apply) {
  console.log(`${groups.size} symbol + timeframe pairs to download. Preview only - nothing changed. Add --apply to repair.`);
} else {
  const connection = await connectionRepository.findAnyConnected();
  if (!connection) throw new Error("No valid Upstox login - connect the admin account first");
  let corrected = 0, failed = 0, skipped = 0, failedInRow = 0;
  for (const rows of [...groups.values()].slice(0, limit)) {
    const { instrumentId, key, symbol, interval, expiry } = rows[0];
    if (!isCandleInterval(interval)) continue;
    const config = CANDLE_INTERVALS[interval];
    const wanted = new Map(rows.map((row) => [row.timestamp.getTime(), row]));
    const times = [...wanted.keys()];
    const fix = async (download: () => Promise<Parameters<typeof mapCandleTuple>[0][]>, label: string) => {
      try {
        const candles = (await (patient ? retryLater(download) : stopOnLimit ? download() : fetchWithRateLimit(download))).map(mapCandleTuple).filter((candle) => {
          const stored = wanted.get(candle.timestamp.getTime());
          if (!stored) return false;
          // A candle's open never changes while it forms: a different one means the prices were restated (split / bonus).
          if (Math.abs(candle.open - stored.open) > stored.open * 0.05) { skipped++; return false; }
          return true;
        });
        corrected += await candleRepository.upsertMany(instrumentId, interval, candles);
        failedInRow = 0;
      } catch (error) {
        failed++;
        failedInRow++;
        console.error(`${symbol} ${interval} ${label} failed:`, (error as Error).message);
        // The intraday download hides the status, so several failures in a row count as a limit too.
        if (stopOnLimit && ((error as { status?: unknown }).status === 429 || failedInRow >= 5)) {
          console.log({ corrected, skippedRestatedPrices: skipped, failedRequests: failed, stopped: "Upstox request limit" });
          process.exit(2);
        }
      }
      await new Promise((done) => setTimeout(done, PAUSE_MS));
    };
    // Today's candles are only served by the intraday endpoint, earlier days only by the historical one.
    const today = istDateKey(new Date());
    if (config.supportsIntraday && times.some((time) => istDateKey(new Date(time)) === today)) {
      await fix(async () => (await getIntradayCandles(key, config.unit, config.value, connection.accessToken)).data?.candles ?? [], "today");
    }
    const past = times.filter((time) => istDateKey(new Date(time)) !== today);
    if (!past.length) continue;
    // Up to the end of the last candle - a range that stops mid-week would return a partial weekly candle.
    const end = new Date(Math.min(Date.now(), candleFinalAt(interval, new Date(Math.max(...past))).getTime()));
    for (const chunk of buildDateChunks(new Date(Math.min(...past)), end, config.chunkDays)) {
      // An expired contract is only served by the expired-instruments endpoint, under its key plus expiry date.
      const expiryDay = expiry ? istDateKey(expiry) : null;
      await fix(async () => expiryDay && expiryDay < today
        ? getExpiredCandles(`${key}|${expiryDay.split("-").reverse().join("-")}`, interval, chunk.to, chunk.from, connection.accessToken)
        : (await getHistoricalCandles(key, config.unit, config.value, chunk.to, chunk.from, connection.accessToken)).data?.candles ?? [], `${chunk.from}..${chunk.to}`);
    }
  }
  console.log({ corrected, skippedRestatedPrices: skipped, failedRequests: failed });
}
await prisma.$disconnect();
process.exit(0);

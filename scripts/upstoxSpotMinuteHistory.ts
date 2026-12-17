/**
 * Spot (underlying) 1-minute candles from Upstox V3 for every futures underlying, FROM -> today, into the Candle table
 * (duplicates skipped). Read-only, paced. Used for point-in-time basis / fair value and sector reads in research scans.
 *
 *   FROM=2026-09-30 npx tsx scripts/upstoxSpotMinuteHistory.ts
 */
import { prisma } from "../src/config/database.js";
import { getHistoricalCandles } from "../src/integrations/upstox/upstox.client.js";
import { mapCandleTuple } from "../src/integrations/upstox/upstox.mapper.js";
import * as candleRepo from "../src/repositories/candle.repository.js";
import { marketDataToken } from "../src/services/marketDataStore/derivativeHistory.service.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";

const DAY = 86_400_000, IST = 19_800_000;
const from = Date.parse(`${process.env.FROM ?? "2026-09-30"}T00:00:00Z`);
const iso = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
// The central admin Upstox account that feeds every user (per-user logins are no longer used).
const token = await marketDataToken();
if (!token) throw new Error("No connected central Upstox account - log in from the admin panel first.");
// Upstox rate-limits bursts (HTTP 429, Cloudflare 1015): start after a cool-down, pace at ~1 request/second, back off on 429.
await new Promise((r) => setTimeout(r, Number(process.env.COOLDOWN_MS ?? 180_000)));
const keys = [...new Set((await listContracts()).map((c) => c.spotInstrumentKey).filter((k): k is string => !!k))];
const ids = new Map((await prisma.instrument.findMany({ where: { instrumentKey: { in: keys } }, select: { id: true, instrumentKey: true } })).map((r) => [r.instrumentKey, r.id]));
let inserted = 0, requests = 0;
for (const key of keys) {
  const id = ids.get(key);
  if (!id) { console.log(`no instrument row for ${key}`); continue; }
  for (let end = Date.now(); end >= from; end -= 28 * DAY) {
    const start = Math.max(from, end - 27 * DAY);
    let res: Awaited<ReturnType<typeof getHistoricalCandles>> | null = null;
    for (let attempt = 0; attempt < 6 && !res; attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 1000 : 60_000 * attempt));
      requests++;
      try { res = await getHistoricalCandles(key, "minutes", "1", iso(end), iso(start), token); } catch { /* 429 / network - back off and retry */ }
    }
    if (!res) { console.log(`\nDATA_UNAVAILABLE after retries: ${key} ${iso(start)}..${iso(end)}`); continue; }
    inserted += await candleRepo.upsertMany(id, "1minute", (res.data?.candles ?? []).map(mapCandleTuple));
  }
  process.stdout.write(`\r${keys.indexOf(key) + 1}/${keys.length} underlyings, ${requests} requests, ${inserted} new candles   `);
}
console.log("\ndone");
await prisma.$disconnect();

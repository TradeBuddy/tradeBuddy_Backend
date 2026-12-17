/**
 * Spot 1-minute candles (Upstox V3) for sector-map members that are NOT futures underlyings, so point-in-time sector
 * reads have enough peers. Saved as research files (storage/upstox-sector-peers/<SYMBOL>.json) - not added to the
 * Instrument / Candle tables, so nothing live changes. Paced at ~1 request / second with back-off on HTTP 429.
 *
 *   KEYS=<symbol->instrument_key json> FROM=2026-11-01 npx tsx scripts/upstoxSectorPeers.ts
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { getHistoricalCandles } from "../src/integrations/upstox/upstox.client.js";
import { marketDataToken } from "../src/services/marketDataStore/derivativeHistory.service.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";

const DAY = 86_400_000, IST = 19_800_000;
const out = path.join("storage", "upstox-sector-peers");
mkdirSync(out, { recursive: true });
const keys = JSON.parse(readFileSync(process.env.KEYS!, "utf8")) as Record<string, string | null>;
const from = Date.parse(`${process.env.FROM ?? "2026-11-01"}T00:00:00Z`);
const iso = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const underlyings = new Set((await listContracts()).map((c) => c.underlying));
const todo = Object.entries(keys).filter(([sym, key]) => key && !underlyings.has(sym) && !existsSync(path.join(out, `${sym}.json`)));
// The central admin Upstox account that feeds every user (per-user logins are no longer used).
const token = await marketDataToken();
if (!token) throw new Error("No connected central Upstox account - log in from the admin panel first.");
for (const [sym, key] of todo) {
  const rows: unknown[] = [];
  for (let end = Date.now(); end >= from; end -= 28 * DAY) {
    const start = Math.max(from, end - 27 * DAY);
    let ok = false;
    for (let attempt = 0; attempt < 6 && !ok; attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 1100 : 60_000 * attempt));
      try { rows.push(...((await getHistoricalCandles(key!, "minutes", "1", iso(end), iso(start), token)).data?.candles ?? [])); ok = true; } catch { /* back off */ }
    }
    if (!ok) console.log(`DATA_UNAVAILABLE ${sym} ${iso(start)}..${iso(end)}`);
  }
  writeFileSync(path.join(out, `${sym}.json`), JSON.stringify({ symbol: sym, instrumentKey: key, source: "Upstox V3 historical-candle minutes/1", candles: rows }));
  console.log(`${sym}: ${rows.length} candles`);
}
console.log(`done: ${todo.length} peers`);
await prisma.$disconnect();

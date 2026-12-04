/**
 * Futures Radar V6: point-in-time regime snapshots (research only). For every trading day of the futures data and every
 * underlying, classifies the overall index (NIFTY), the sector and the instrument with src/modules/futures/v6/regimeEngine.ts,
 * using ONLY daily bars that closed before that day (no look-ahead). Persists every label with its reasons and metrics to
 * storage/futures-v6/regimes.csv (research files - no database changes).
 *
 *   npx tsx scripts/futuresV6Regimes.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { toBars } from "../src/modules/futures/calculations/candles.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { snapshotForDate } from "../src/modules/futures/v6/regimeSnapshot.js";
import { sectorOf } from "../src/services/sector.service.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";

const IST = 19_800_000, DAY = 86_400_000;
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const now = Date.now();
const out = path.join("storage", "futures-v6");
mkdirSync(out, { recursive: true });

const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys([...contracts.map((c) => c.spotInstrumentKey!), "NSE_INDEX|India VIX"])).map((r) => [r.instrumentKey, r.id]));
const daily = new Map<string, Bar[]>();
for (const c of contracts) {
  const id = ids.get(c.spotInstrumentKey!);
  if (!id || daily.has(c.underlying)) continue;
  daily.set(c.underlying, toBars(await repo.findCandles(id, "day", new Date(now - 3000 * DAY), new Date(now)), c.segment === "STOCK").sort((a, b) => a.time - b.time));
}
const vixId = ids.get("NSE_INDEX|India VIX");
const vix = vixId ? toBars(await repo.findCandles(vixId, "day", new Date(now - 3000 * DAY), new Date(now)), false).sort((a, b) => a.time - b.time) : [];
const segment = new Map(contracts.map((c) => [c.underlying, c.segment]));

// trading days = days with NIFTY Dec futures minute candles
const nf = contracts.find((c) => c.underlying === "NIFTY")!;
const [nfRow] = await repo.findIdsByKeys([nf.instrumentKey]);
const days = (await prisma.$queryRawUnsafe<Array<{ d: string }>>(`select distinct to_char(timestamp + interval '330 minutes', 'YYYY-MM-DD') d from "Candle" where "instrumentId" = $1 and interval = '1minute' order by 1`, nfRow.id)).map((r) => r.d);
const events = await prisma.marketEvent.findMany({ where: { riskLevel: "HIGH", startDate: { gte: new Date(Date.parse(days[0]) - DAY), lte: new Date(now + DAY) } }, select: { name: true, startDate: true, marketsAffected: true } });

const rows: Array<Record<string, string | number | null>> = [];
const t0 = Date.now();
for (const d of days) {
  const eventFor = (sym: string) => events.find((e) => istDate(e.startDate.getTime()) === d && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(sym)))?.name ?? null;
  const snap = snapshotForDate({ date: d, daily, segment, vix, eventFor, sectorOf });
  rows.push({ date: d, level: "INDEX", name: "NIFTY", regime: snap.index.regime, reasons: snap.index.reasons.join(" | "), ...snap.index.metrics });
  for (const [sym, read] of snap.instruments) rows.push({ date: d, level: "INSTRUMENT", name: sym, regime: read.regime, reasons: read.reasons.join(" | "), ...read.metrics });
  for (const [s, r] of snap.sectors) rows.push({ date: d, level: "SECTOR", name: s, regime: r.regime, reasons: r.reasons.join(" | ") });
}
const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
const esc = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
writeFileSync(path.join(out, "regimes.csv"), [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n");
writeFileSync(path.join(out, "sector_map.json"), JSON.stringify(Object.fromEntries([...daily.keys()].map((s) => [s, sectorOf(s) ?? null])), null, 1));
console.log(`${days.length} days (${days[0]} - ${days[days.length - 1]}), ${daily.size} underlyings, ${rows.length} regime rows in ${Math.round((Date.now() - t0) / 1000)}s -> ${out}/regimes.csv`);
await prisma.$disconnect();

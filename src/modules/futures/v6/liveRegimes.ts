import { prisma } from "../../../config/database.js";
import { sectorOf } from "../../../services/sector.service.js";
import { toBars } from "../calculations/candles.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { listContracts } from "../services/futuresContracts.service.js";
import type { Bar } from "../types/futures.types.js";
import type { RegimeTriplet } from "./radarV6.js";
import { snapshotForDate } from "./regimeSnapshot.js";

/**
 * Today's regimes for the shadow radar (read-only): built once per IST day from daily spot bars that closed before today,
 * exactly like the research snapshots. A failure returns an empty map - the radar then shows "regime unavailable".
 */
const IST = 19_800_000, DAY = 86_400_000;
let cache: { day: string; map: Map<string, RegimeTriplet> } | null = null;

export async function regimesForToday(now = Date.now()): Promise<Map<string, RegimeTriplet>> {
  const day = new Date(now + IST).toISOString().slice(0, 10);
  if (cache?.day === day) return cache.map;
  const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
  const ids = new Map((await repo.findIdsByKeys([...contracts.map((c) => c.spotInstrumentKey!), "NSE_INDEX|India VIX"])).map((r) => [r.instrumentKey, r.id]));
  const daily = new Map<string, Bar[]>();
  const segment = new Map<string, "INDEX" | "STOCK">();
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    if (!id || daily.has(c.underlying)) continue;
    daily.set(c.underlying, toBars(await repo.findCandles(id, "day", new Date(now - 700 * DAY), new Date(now)), c.segment === "STOCK").sort((a, b) => a.time - b.time));
    segment.set(c.underlying, c.segment);
  }
  const vixId = ids.get("NSE_INDEX|India VIX");
  const vix = vixId ? toBars(await repo.findCandles(vixId, "day", new Date(now - 700 * DAY), new Date(now)), false).sort((a, b) => a.time - b.time) : [];
  const events = await prisma.marketEvent.findMany({ where: { riskLevel: "HIGH", startDate: { gte: new Date(Date.parse(day) - IST), lt: new Date(Date.parse(day) - IST + DAY) } }, select: { name: true, marketsAffected: true } });
  const eventFor = (sym: string) => events.find((e) => e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(sym))?.name ?? null;
  const snap = snapshotForDate({ date: day, daily, segment, vix, eventFor, sectorOf });
  const map = new Map<string, RegimeTriplet>();
  for (const [sym, read] of snap.instruments) {
    const s = sectorOf(sym);
    map.set(sym, { index: snap.index.regime, sector: s ? snap.sectors.get(s)?.regime ?? "UNKNOWN" : "NO_SECTOR", instrument: read.regime });
  }
  cache = { day, map };
  return map;
}

/**
 * Momentum V2 research export (READ-ONLY: market-data GETs and DB reads; writes only storage/momentum-v2/*.json).
 *
 * Usage: npx tsx --env-file=.env scripts/momentumV2Export.ts
 *
 *  - index.json: NIFTY / SENSEX 5-minute + daily bars and India VIX daily from Upstox's V3 historical API
 *    (FROM .. TO, completed days only).
 *  - options.json: REAL 1-minute option quotes (bid / ask / ltp / IV / delta / OI / volume) for NIFTY / SENSEX
 *    contracts on every day the app captured them: the gzipped snapshot archive plus the MarketSnapshot table.
 *    Expired-contract history needs Upstox Plus (HTTP 401 on this account, storage/upstox-probe), so days the app did
 *    not capture are not available and nothing is filled in for them.
 */
import { mkdirSync, readdirSync, writeFileSync, createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { getHistoricalCandles } from "../src/integrations/upstox/upstox.client.js";
import { pickActiveAccount } from "../src/services/centralAccounts.service.js";

const FROM = process.env.FROM ?? "2024-10-01";
const TO = process.env.TO ?? "2026-12-08";
const OUT = path.join("storage", "momentum-v2");
mkdirSync(OUT, { recursive: true });
const KEYS: Record<string, string> = { NIFTY: "NSE_INDEX|Nifty 50", SENSEX: "BSE_INDEX|SENSEX", VIX: "NSE_INDEX|India VIX" };
type Bar = [number, number, number, number, number];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The central admin Upstox account feeds all market data (Admin > Live data); its token is never printed.
const central = await pickActiveAccount();
if (!central?.accessToken) throw new Error("No usable central Upstox account - connect one in Admin > Live data");
const token = central.accessToken;

function months(from: string, to: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let a = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (a <= end) {
    const b = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 0));
    out.push([a.toISOString().slice(0, 10), (b < end ? b : end).toISOString().slice(0, 10)]);
    a = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 1));
  }
  return out;
}

async function candles(key: string, unit: string, interval: string, from: string, to: string): Promise<Bar[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await getHistoricalCandles(key, unit, interval, to, from, token);
      await sleep(350);
      return (res.data?.candles ?? []).map((c: any) => [Date.parse(c[0]), Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4])] as Bar);
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(2000 * (attempt + 1));
    }
  }
}

const index: Record<string, { m5?: Bar[]; day: Bar[] }> = {};
for (const [name, key] of Object.entries(KEYS)) {
  const dayFrom = new Date(Date.parse(`${FROM}T00:00:00Z`) - 400 * 86_400_000).toISOString().slice(0, 10);
  const day = (await candles(key, "days", "1", dayFrom, TO)).sort((a, b) => a[0] - b[0]);
  if (name === "VIX") { index.VIX = { day }; console.log("VIX daily", day.length); continue; }
  const m5: Bar[] = [];
  for (const [a, b] of months(FROM, TO)) m5.push(...(await candles(key, "minutes", "5", a, b)));
  const seen = new Set<number>();
  index[name] = { day, m5: m5.filter((x) => !seen.has(x[0]) && seen.add(x[0])).sort((a, b) => a[0] - b[0]) };
  console.log(name, "5m bars", index[name].m5!.length, "daily", day.length);
}
writeFileSync(path.join(OUT, "index.json"), JSON.stringify({ from: FROM, to: TO, source: "Upstox V3 historical-candle", ...index }));

// ---- real option minute quotes -------------------------------------------------------------------------------------
const instruments = await prisma.instrument.findMany({ where: { underlyingSymbol: { in: ["NIFTY", "SENSEX"] }, optionType: { in: ["CE", "PE"] } }, select: { id: true, instrumentKey: true, underlyingSymbol: true, strike: true, optionType: true, expiry: true, lotSize: true } });
const meta = new Map(instruments.map((i) => [i.id, { u: i.underlyingSymbol, k: Number(i.strike), t: i.optionType, e: i.expiry ? new Date(i.expiry.getTime() + 19_800_000).toISOString().slice(0, 10) : null, lot: i.lotSize }]));
type Q = [number, number | null, number | null, number | null, number | null, number | null, number | null, number | null]; // t, bid, ask, ltp, iv, delta, oi, volume
const quotes: Record<string, { u: string; k: number; t: string; e: string | null; lot: number | null; q: Q[] }> = {};
const add = (id: string, t: number, r: { bid?: unknown; ask?: unknown; ltp?: unknown; iv?: unknown; delta?: unknown; oi?: unknown; volume?: unknown }) => {
  const m = meta.get(id);
  if (!m) return;
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  (quotes[id] ??= { ...m, q: [] }).q.push([t, n(r.bid), n(r.ask), n(r.ltp), n(r.iv), n(r.delta), n(r.oi), n(r.volume)]);
};
const archive = path.join("storage", "snapshot-archive", "2026");
for (const file of readdirSync(archive).filter((f) => f.endsWith(".ndjson.gz"))) {
  const rl = createInterface({ input: createReadStream(path.join(archive, file)).pipe(createGunzip()) });
  for await (const line of rl) {
    if (!line.includes("NSE_FO") && !line.includes("BSE_FO")) continue;
    const r = JSON.parse(line);
    add(r.instrumentId, Date.parse(r.capturedAt), r);
  }
}
const ids = [...meta.keys()];
for (let i = 0; i < ids.length; i += 500) {
  const rows = await prisma.marketSnapshot.findMany({ where: { instrumentId: { in: ids.slice(i, i + 500) } }, select: { instrumentId: true, capturedAt: true, bid: true, ask: true, ltp: true, iv: true, delta: true, oi: true, volume: true } });
  for (const r of rows) add(r.instrumentId, r.capturedAt.getTime(), r);
}
for (const v of Object.values(quotes)) {
  const seen = new Set<number>();
  v.q = v.q.filter((x) => !seen.has(x[0]) && seen.add(x[0])).sort((a, b) => a[0] - b[0]);
}
const days = new Set(Object.values(quotes).flatMap((v) => v.q.map((x) => new Date(x[0] + 19_800_000).toISOString().slice(0, 10))));
writeFileSync(path.join(OUT, "options.json"), JSON.stringify({ fields: ["t", "bid", "ask", "ltp", "iv", "delta", "oi", "volume"], contracts: quotes }));
console.log("option contracts", Object.keys(quotes).length, "days", [...days].sort().join(","));
await prisma.$disconnect();

/**
 * Upstox futures data capability probe (READ-ONLY market-data GETs; no orders, no account endpoints, token never printed).
 *
 * Tests, with the existing token management, what this Upstox connection can actually fetch for Futures Radar:
 * token validity, the Expired Instruments APIs (Upstox Plus), expired futures contracts and their candles, V3 historical
 * candles for active futures (1-minute, daily, OI field), how far back intraday / daily history goes, India VIX, BSE
 * coverage, response latency and rate-limit headers. A small number of spaced requests - not a download.
 *
 *   CONNECTION_USER_ID=<userId> npx tsx scripts/upstoxFuturesProbe.ts
 *   (default: the only CONNECTED Upstox connection in this database)
 */
import axios, { type AxiosResponse } from "axios";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { getAccessToken } from "../src/services/connection.service.js";
import { pickActiveAccount } from "../src/services/centralAccounts.service.js";

const V2 = env.upstox.apiBaseUrl;
const V3 = env.upstox.v3ApiBaseUrl;
const PAUSE_MS = 400;
const out = path.join("storage", "upstox-probe", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });

const conn = process.env.CONNECTION_USER_ID
  ? await prisma.brokerConnection.findFirst({ where: { userId: process.env.CONNECTION_USER_ID, broker: "UPSTOX" } })
  : await prisma.brokerConnection.findFirst({ where: { broker: "UPSTOX", status: "CONNECTED" }, orderBy: { lastTokenUpdatedAt: "desc" } });
// No per-user connection: fall back to the central admin account that feeds all users (centralAccounts.service).
const central = conn ? null : await pickActiveAccount();
if (!conn && !central?.accessToken) throw new Error("No Upstox connection or usable central account in this database");
const token = conn ? await getAccessToken(conn.userId) : central!.accessToken!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Probe { id: string; what: string; url: string; status: number | null; ms: number; ok: boolean; result: string; detail?: unknown; rateHeaders?: Record<string, string> }
const probes: Probe[] = [];
async function get(id: string, what: string, url: string, summarise: (data: any) => { result: string; detail?: unknown }): Promise<any> {
  await sleep(PAUSE_MS);
  const t0 = Date.now();
  let res: AxiosResponse | null = null;
  let err: any = null;
  try {
    res = await axios.get(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, timeout: 30_000, validateStatus: () => true });
  } catch (e) { err = e; }
  const ms = Date.now() - t0;
  const rateHeaders = res ? Object.fromEntries(Object.entries(res.headers).filter(([k]) => /rate|limit|retry/i.test(k)).map(([k, v]) => [k, String(v)])) : {};
  if (!res) { probes.push({ id, what, url, status: null, ms, ok: false, result: `network error: ${err?.code ?? err?.message}` }); return null; }
  const body = res.data;
  if (res.status >= 400 || body?.status === "error") {
    const e = body?.errors?.[0];
    probes.push({ id, what, url, status: res.status, ms, ok: false, result: `HTTP ${res.status}${e ? ` ${e.errorCode ?? e.error_code ?? ""}: ${e.message ?? ""}` : ""}`, rateHeaders });
    return null;
  }
  const s = summarise(body);
  probes.push({ id, what, url, status: res.status, ms, ok: true, ...s, rateHeaders });
  return body;
}
const enc = encodeURIComponent;
const candles = (b: any) => (b?.data?.candles ?? []) as Array<[string, number, number, number, number, number, number?]>;
const candleSummary = (b: any) => {
  const c = candles(b);
  if (!c.length) return { result: "0 candles" };
  const ts = c.map((x) => x[0]).sort();
  const oi = c.filter((x) => typeof x[6] === "number" && x[6] > 0).length;
  return { result: `${c.length} candles ${ts[0]} .. ${ts[ts.length - 1]}; OI present in ${oi}`, detail: { sample: c[0] } };
};

// 1. token validity (market quote)
await get("token", "Access token valid (LTP NIFTY 50)", `${V2}/market-quote/ltp?instrument_key=${enc("NSE_INDEX|Nifty 50")}`, (b) => ({ result: `ok, ${Object.keys(b?.data ?? {}).length} quote(s)` }));

// 2. Expired Instruments (Upstox Plus)
const underlyings = [["NIFTY", "NSE_INDEX|Nifty 50"], ["BANKNIFTY", "NSE_INDEX|Nifty Bank"], ["RELIANCE", "NSE_EQ|INE002A01018"], ["SENSEX", "BSE_INDEX|SENSEX"]];
const expiries: Record<string, string[]> = {};
for (const [name, key] of underlyings) {
  const b = await get(`expiries:${name}`, `Expired expiries - ${name}`, `${V2}/expired-instruments/expiries?instrument_key=${enc(key)}`, (x) => {
    const d = (x?.data ?? []) as string[];
    const s = [...d].sort();
    return { result: `${d.length} expiries ${s[0] ?? ""} .. ${s[s.length - 1] ?? ""}` };
  });
  if (b) expiries[name] = [...(b.data ?? [])].sort();
}
let expiredKey: string | null = null;
for (const [name, key] of underlyings) {
  const ex = expiries[name];
  if (!ex?.length) continue;
  for (const e of [ex[0], ex[Math.floor(ex.length / 2)], ex[ex.length - 1]]) {
    const b = await get(`contract:${name}:${e}`, `Expired futures contract - ${name} ${e}`, `${V2}/expired-instruments/future/contract?instrument_key=${enc(key)}&expiry_date=${e}`, (x) => {
      const d = (x?.data ?? []) as any[];
      return { result: `${d.length} contract(s)`, detail: d.slice(0, 2).map((c) => ({ instrument_key: c.instrument_key, trading_symbol: c.trading_symbol, lot_size: c.lot_size, expiry: c.expiry, tick_size: c.tick_size })) };
    });
    const k = b?.data?.[0]?.instrument_key;
    if (k && name === "NIFTY" && !expiredKey) expiredKey = k;
    if (k && name !== "SENSEX") {
      const to = e, from = new Date(Date.parse(e) - 5 * 86_400_000).toISOString().slice(0, 10);
      await get(`expcandle:${name}:${e}:1m`, `Expired candles 1minute - ${name} ${e} (last 5 days)`, `${V2}/expired-instruments/historical-candle/${enc(k)}/1minute/${to}/${from}`, candleSummary);
      const from90 = new Date(Date.parse(e) - 95 * 86_400_000).toISOString().slice(0, 10);
      await get(`expcandle:${name}:${e}:day`, `Expired candles day - ${name} ${e} (contract life)`, `${V2}/expired-instruments/historical-candle/${enc(k)}/day/${to}/${from90}`, candleSummary);
    }
  }
}

// 3. Active futures: V3 historical + intraday
const active = await prisma.instrument.findMany({ where: { instrumentType: "FUTURE", underlyingSymbol: { in: ["NIFTY", "RELIANCE", "SENSEX"] } }, orderBy: { expiry: "asc" }, select: { instrumentKey: true, underlyingSymbol: true, expiry: true, lotSize: true } });
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
for (const sym of ["NIFTY", "RELIANCE", "SENSEX"]) {
  const c = active.find((a) => a.underlyingSymbol === sym);
  if (!c) { probes.push({ id: `active:${sym}`, what: `Active future - ${sym}`, url: "-", status: null, ms: 0, ok: false, result: "no active FUTURE instrument for this underlying in the local Instrument table" }); continue; }
  await get(`v3:${sym}:1m`, `V3 historical 1-minute, active ${sym} future (${c.expiry?.toISOString().slice(0, 10)})`, `${V3}/historical-candle/${enc(c.instrumentKey)}/minutes/1/${today}/${daysAgo(5)}`, candleSummary);
  await get(`v3:${sym}:day`, `V3 historical daily, active ${sym} future (contract life)`, `${V3}/historical-candle/${enc(c.instrumentKey)}/days/1/${today}/${daysAgo(120)}`, candleSummary);
  await get(`v3intra:${sym}`, `V3 intraday 1-minute today, active ${sym} future`, `${V3}/historical-candle/intraday/${enc(c.instrumentKey)}/minutes/1`, candleSummary);
}

// 4. how far back spot / VIX history goes (V3)
await get("v3:nifty:2022", "V3 1-minute NIFTY 50 spot, first week of Jan 2022", `${V3}/historical-candle/${enc("NSE_INDEX|Nifty 50")}/minutes/1/2022-01-07/2022-01-03`, candleSummary);
await get("v3:vix:day", "V3 daily India VIX from Jan 2022", `${V3}/historical-candle/${enc("NSE_INDEX|India VIX")}/days/1/${today}/2022-01-01`, candleSummary);

const report = { generatedAt: new Date().toISOString(), connection: conn ? { status: conn.status, lastTokenUpdatedAt: conn.lastTokenUpdatedAt } : { central: true, slot: central?.slot ?? null }, v2: V2, v3: V3, expiries, probes };
writeFileSync(path.join(out, "probe.json"), JSON.stringify(report, null, 1));
for (const p of probes) console.log(`${p.ok ? "OK  " : "FAIL"} ${String(p.status ?? "-").padEnd(4)} ${String(p.ms).padStart(5)}ms  ${p.what}  ->  ${p.result}`);
console.log(`written ${out}`);
await prisma.$disconnect();

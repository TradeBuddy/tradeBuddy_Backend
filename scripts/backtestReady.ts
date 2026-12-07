/**
 * Backtest of the setups the radar actually announced as READY - as a user would have traded them.
 *
 *   npm run backtest:ready                 # last 7 days
 *   npm run backtest:ready -- --days=30 --out=storage/backtest-ready.json
 *
 * Each READY alert (RadarAlert STATE_CHANGE -> READY) is entered at the first minute after it fired where every leg has
 * a recorded quote, at executable prices (buy at the ask, sell at the bid), 1 lot, on the radar's own recorded version
 * of the setup at that moment (OpportunitySnapshot). It is then replayed minute by minute through the live monitor's
 * exit rules (exitReplay RULEBOOK). A trade whose plan hasn't finished is valued at its last recorded quote and
 * reported as still open - too early to judge, never counted as a final result. Read-only: nothing is written to the
 * database.
 */
import { writeFile } from "node:fs/promises";
import { disconnectDatabase, prisma } from "../src/config/database.js";
import type { StrategyLegDto } from "../src/models/strategy.model.js";
import * as instrumentRepository from "../src/repositories/instrument.repository.js";
import * as marketSnapshotRepository from "../src/repositories/marketSnapshot.repository.js";
import { replayTrade, type ReplayTick } from "../src/services/exitReplay.js";
import { candidateFromRecommendation, withUnderlyingPrice } from "../src/services/exitReplayData.js";
import { alertPrefsFor } from "../src/services/lockedTradeRules.js";
import { estimateTransactionCost } from "../src/services/payoff.service.js";

const DAY_MS = 86_400_000;
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const ist = (ms: number) => new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
const inr = (v: number | null | undefined) => (v === null || v === undefined ? "-" : `${v < 0 ? "-" : "+"}₹${Math.abs(Math.round(v)).toLocaleString("en-IN")}`);

/** Minute ticks (last quote of each minute) for these instruments over [start, end). */
async function loadSeries(instrumentKeys: string[], start: Date, end: Date): Promise<Map<string, ReplayTick[]>> {
  const instruments = await instrumentRepository.findByInstrumentKeys(instrumentKeys);
  const out = new Map<string, ReplayTick[]>();
  for (const instrument of instruments) {
    const rows = await marketSnapshotRepository.findMinuteRowsForArchive(instrument.id, start, end);
    out.set(
      instrument.instrumentKey,
      rows.map((row) => ({ at: Date.parse(row.minute), bid: row.bid, ask: row.ask, ltp: Number(row.ltp), iv: row.iv, delta: row.delta, theta: row.theta, underlyingPrice: row.underlyingPrice }))
    );
  }
  return out;
}

/** Net P&L of closing everything at `at` (bid for bought legs, ask for sold legs), after charges; null without fresh quotes. */
function closeNowAt(legs: StrategyLegDto[], legSeries: ReplayTick[][], entries: number[], lotSize: number, charges: number, at: number): number | null {
  let gross = 0;
  for (let i = 0; i < legs.length; i++) {
    let tick: ReplayTick | null = null;
    for (const t of legSeries[i]) {
      if (t.at <= at) tick = t;
      else break;
    }
    if (!tick || at - tick.at > 5 * 60_000) return null;
    const exit = legs[i].action === "BUY" ? tick.bid ?? tick.ltp : tick.ask ?? tick.ltp;
    gross += (legs[i].action === "BUY" ? exit - entries[i] : entries[i] - exit) * lotSize;
  }
  return gross - charges;
}

interface Row {
  symbol: string;
  strategy: string;
  readyAt: string;
  expectedNetEdge: number | null;
  after5min?: number | null;
  after60min?: number | null;
  net?: number;
  bestSeen?: number;
  open?: boolean;
  status?: string;
  skipped?: string;
}

async function main(): Promise<void> {
  const days = Number(arg("days") ?? "7");
  const out = arg("out");
  const now = new Date();
  const from = new Date(now.getTime() - days * DAY_MS);
  const alerts = await prisma.radarAlert.findMany({ where: { createdAt: { gte: from }, newState: "READY", strategy: { not: null } }, orderBy: { createdAt: "asc" } });
  console.log(`${alerts.length} READY alert(s) in the last ${days} day(s)`);

  // First READY of each distinct setup (symbol + strategy + strikes): a setup re-announced is one trade, not many.
  const seen = new Set<string>();
  const picks: Array<{ at: Date; row: NonNullable<Awaited<ReturnType<typeof prisma.opportunitySnapshot.findFirst>>> }> = [];
  for (const alert of alerts) {
    const row = await prisma.opportunitySnapshot.findFirst({ where: { underlyingSymbol: alert.underlyingSymbol, strategy: alert.strategy!, generatedAt: { lte: alert.createdAt } }, orderBy: { generatedAt: "desc" } });
    if (!row) continue;
    const legs = (row.legs as unknown as StrategyLegDto[]) ?? [];
    const key = `${row.underlyingSymbol}|${row.strategy}|${legs.map((l) => `${l.action}${l.strike}${l.optionType}${String(l.expiry).slice(0, 10)}`).sort().join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picks.push({ at: alert.createdAt, row });
  }
  console.log(`${picks.length} distinct Ready setup(s)\n`);

  const prefs = alertPrefsFor("MODERATE");
  const chargesFor = (legs: StrategyLegDto[], prices: number[], lots: number) => estimateTransactionCost(legs.map((l, i) => ({ ...l, entryPrice: prices[i] })), legs[0]?.lotSize ?? 1) * lots;
  const results: Row[] = [];
  for (const { at, row } of picks) {
    const base: Row = { symbol: row.underlyingSymbol, strategy: row.strategy, readyAt: ist(at.getTime()), expectedNetEdge: row.expectedNetEdge };
    const legs = (row.legs as unknown as StrategyLegDto[]) ?? [];
    const keys = legs.map((l) => l.instrumentKey).filter(Boolean);
    const end = new Date(Math.min(now.getTime(), row.expiry.getTime() + DAY_MS));
    const series = await loadSeries(keys, at, end);
    // Option rows carry no underlying price: fill it from the underlying's own series, else (entry only) the radar's
    // spot at generation - the replay itself then runs without a spot rather than with an invented one.
    const underlying = await instrumentRepository.findBySymbolIncludingInactive(row.underlyingSymbol);
    const spot = underlying ? (await loadSeries([underlying.instrumentKey], at, end)).get(underlying.instrumentKey) ?? [] : [];
    for (const key of keys) series.set(key, withUnderlyingPrice(series.get(key) ?? [], spot));
    const entrySeries = new Map(series);
    if (!spot.length) for (const key of keys) entrySeries.set(key, (series.get(key) ?? []).map((t) => ({ ...t, underlyingPrice: t.underlyingPrice ?? Number(row.spotPriceAtGeneration) })));

    const candidate = candidateFromRecommendation({ ...row, generatedAt: at }, entrySeries, 1);
    if (!candidate) {
      results.push({ ...base, skipped: "no quote for every leg after it turned Ready" });
      continue;
    }
    const result = replayTrade(candidate, series, { policy: "RULEBOOK", prefs, slippage: 0, charges: chargesFor });
    if (!result) {
      results.push({ ...base, skipped: "too few recorded minutes after entry" });
      continue;
    }
    const entries = candidate.legs.map((l) => l.entryPrice ?? l.ltp);
    const charges = chargesFor(candidate.legs, entries, 1);
    const legSeries = candidate.legs.map((l) => series.get(l.instrumentKey) ?? []);
    const after = (minutes: number) => closeNowAt(candidate.legs, legSeries, entries, candidate.lotSize, charges, candidate.enteredAt + minutes * 60_000);
    const last = result.exits[result.exits.length - 1];
    const open = !!last && last.reason.startsWith("Held to the last quote") && result.closedAt < row.expiry.getTime();
    results.push({
      ...base,
      after5min: after(5),
      after60min: after(60),
      net: result.netPnl,
      bestSeen: result.peakNetPnl,
      open,
      status: open ? `open - valued ${ist(result.closedAt)}` : `closed ${ist(result.closedAt)}: ${last?.reason ?? "-"}`,
    });
  }

  const done = results.filter((r) => !r.skipped);
  console.log(`${"Symbol".padEnd(11)} ${"Strategy".padEnd(20)} ${"Ready at".padEnd(15)} ${"Expected".padStart(9)} ${"+5 min".padStart(9)} ${"+60 min".padStart(9)} ${"Net".padStart(9)} ${"Best".padStart(9)}  Status`);
  for (const r of done) {
    console.log(`${r.symbol.padEnd(11)} ${r.strategy.padEnd(20)} ${r.readyAt.padEnd(15)} ${inr(r.expectedNetEdge).padStart(9)} ${inr(r.after5min).padStart(9)} ${inr(r.after60min).padStart(9)} ${inr(r.net).padStart(9)} ${inr(r.bestSeen).padStart(9)}  ${r.status}`);
  }
  for (const r of results.filter((x) => x.skipped)) console.log(`${r.symbol.padEnd(11)} ${r.strategy.padEnd(20)} ${r.readyAt.padEnd(15)} skipped: ${r.skipped}`);

  const summary = (rows: Row[], label: string) => {
    if (!rows.length) return console.log(`${label.padEnd(34)} none`);
    const net = rows.reduce((a, r) => a + (r.net ?? 0), 0);
    const up = rows.filter((r) => (r.net ?? 0) > 0).length;
    const red5 = rows.filter((r) => r.after5min !== null && r.after5min !== undefined && r.after5min < 0).length;
    const expected = rows.reduce((a, r) => a + (r.expectedNetEdge ?? 0), 0);
    console.log(`${label.padEnd(34)} ${rows.length} trade(s) | ${up} up, ${rows.length - up} down | net ${inr(net)} | avg ${inr(net / rows.length)} | red after 5 min ${red5}/${rows.length} | model expected ${inr(expected)}`);
  };
  console.log("");
  summary(done.filter((r) => !r.open), "Finished (closed by the plan):");
  summary(done.filter((r) => r.open), "Still open (too early to judge):");
  summary(done, "All:");
  if (out) {
    await writeFile(out, JSON.stringify({ generatedAt: now.toISOString(), days, results }, null, 2));
    console.log(`\nFull report: ${out}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());

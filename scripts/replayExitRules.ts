/**
 * Replays recorded recommendations through the live exit rules - the historical test of the
 * profit-booking rulebook (docs/PROFIT_BOOKING_AUDIT.md §9).
 *
 *   npm run replay:exits -- --from=2026-07-01 --to=2026-10-01
 *   npm run replay:exits -- --from=... --to=... --slippage=0.5 --min-score=80 --risk=MODERATE --lots=2
 *   npm run replay:exits -- --from=... --to=... --set=giveBackPercent=35 --set=trailPercentDebit=25
 *   npm run replay:exits -- --from=... --to=... --walk-forward=trailPercentDebit=20,30,40 --train-months=2
 *
 * Recommendations come from OpportunitySnapshot (score >= --min-score); quotes from both snapshot tiers
 * (Postgres for recent days, the gzipped JSON archive for older ones). Each recommendation is entered at
 * the first minute after it was generated where every leg has a quote, at executable prices (buy at the
 * ask, sell at the bid), and its exit plan is rebuilt with the same functions the radar uses.
 * Prints a summary per exit policy and writes the full report as JSON (--out).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { disconnectDatabase, prisma } from "../src/config/database.js";
import type { StrategyLegDto } from "../src/models/strategy.model.js";
import * as instrumentRepository from "../src/repositories/instrument.repository.js";
import * as marketSnapshotRepository from "../src/repositories/marketSnapshot.repository.js";
import type { ArchiveRow } from "../src/repositories/marketSnapshot.repository.js";
import { REPLAY_POLICIES, replayTrade, summarize, summarizeBy, walkForward, type ReplayCandidate, type ReplayResult, type ReplayTick } from "../src/services/exitReplay.js";
import { alertPrefsFor, type AlertPrefs } from "../src/services/lockedTradeRules.js";
import { estimateTransactionCost } from "../src/services/payoff.service.js";
import { candidateFromRecommendation, withUnderlyingPrice } from "../src/services/exitReplayData.js";
import { readArchivedRows } from "../src/services/snapshotArchive.service.js";

const DAY_MS = 86_400_000;

function args(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const arg of process.argv.slice(2)) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (match) out.set(match[1], [...(out.get(match[1]) ?? []), match[2] ?? "true"]);
  }
  return out;
}

function prefOverrides(pairs: string[]): Partial<AlertPrefs> {
  const out: Record<string, number> = {};
  for (const pair of pairs) {
    const [key, value] = pair.split("=");
    if (!key || value === undefined || !Number.isFinite(Number(value))) throw new Error(`--set needs key=number, got "${pair}"`);
    out[key] = Number(value);
  }
  return out as Partial<AlertPrefs>;
}

/** Minute ticks for these instruments over [from, to): Postgres where it has the minute, else the archive. */
async function loadSeries(instrumentKeys: string[], from: Date, to: Date): Promise<Map<string, ReplayTick[]>> {
  const instruments = await instrumentRepository.findByInstrumentKeys(instrumentKeys);
  const keyById = new Map(instruments.map((i) => [i.id, i.instrumentKey]));
  const ids = [...keyById.keys()];
  const archived = await readArchivedRows(ids, from, to).catch((error) => {
    console.warn(`  archive unreadable (${(error as Error).message}) - using Postgres only`);
    return [] as ArchiveRow[];
  });
  const live = (await Promise.all(ids.map((id) => marketSnapshotRepository.findMinuteRowsForArchive(id, from, to)))).flat();
  const byKey = new Map<string, Map<number, ReplayTick>>();
  for (const row of [...archived, ...live]) {
    const key = row.instrumentKey ?? keyById.get(row.instrumentId);
    if (!key) continue;
    const at = Date.parse(String(row.minute));
    const minutes = byKey.get(key) ?? new Map<number, ReplayTick>();
    minutes.set(at, { at, bid: row.bid, ask: row.ask, ltp: Number(row.ltp), iv: row.iv, delta: row.delta, theta: row.theta, underlyingPrice: row.underlyingPrice });
    byKey.set(key, minutes);
  }
  return new Map([...byKey.entries()].map(([key, minutes]) => [key, [...minutes.values()].sort((a, b) => a.at - b.at)]));
}

const charges = (legs: StrategyLegDto[], prices: number[], lots: number) => estimateTransactionCost(legs.map((leg, i) => ({ ...leg, entryPrice: prices[i] })), legs[0]?.lotSize ?? 1) * lots;

function printSummary(title: string, s: ReturnType<typeof summarize>): void {
  const inr = (x: number | null) => (x === null ? "-" : `₹${Math.round(x).toLocaleString("en-IN")}`);
  console.log(
    `  ${title.padEnd(16)} trades ${String(s.trades).padStart(4)} | net ${inr(s.netTotal).padStart(12)} | avg ${inr(s.avgNet).padStart(9)} | win ${s.winRate === null ? "-" : `${s.winRate}%`} | PF ${s.profitFactor ?? "-"} | max DD ${inr(s.maxDrawdown)} | avg give-back ${inr(s.avgGivebackFromPeak)} | better than holding ${inr(s.lossesAvoidedVsHold)} | worse than holding ${inr(s.costOfExitingEarly)} | missed stop alerts ${s.missedCriticalAlerts}/${s.stopCrossings} | false stop alerts ${s.falsePositiveAlerts} | lead ${s.avgLeadMinutes ?? "-"} min | data gaps ${s.gapMinutes} min in ${s.tradesWithGaps} trade(s)`
  );
}

async function main(): Promise<void> {
  const a = args();
  const from = a.get("from")?.[0];
  const to = a.get("to")?.[0];
  if (!from || !to) throw new Error("Usage: npm run replay:exits -- --from=YYYY-MM-DD --to=YYYY-MM-DD [--slippage=0.5] [--min-score=80] [--risk=MODERATE] [--lots=2] [--set=key=value] [--walk-forward=key=v1,v2] [--train-months=2] [--out=file.json]");
  const fromDate = new Date(`${from}T00:00:00+05:30`);
  const toDate = new Date(`${to}T00:00:00+05:30`);
  const slippage = Number(a.get("slippage")?.[0] ?? "0.5");
  const minScore = Number(a.get("min-score")?.[0] ?? "80");
  const lots = Math.max(1, Math.round(Number(a.get("lots")?.[0] ?? "2")));
  const basePrefs: AlertPrefs = { ...alertPrefsFor(a.get("risk")?.[0] ?? "MODERATE"), ...prefOverrides(a.get("set") ?? []) };

  const rows = await prisma.opportunitySnapshot.findMany({ where: { generatedAt: { gte: fromDate, lt: toDate }, score: { gte: minScore } }, orderBy: { generatedAt: "asc" } });
  console.log(`${rows.length} recommendation(s) with score >= ${minScore} between ${from} and ${to}`);
  if (rows.length === 0) {
    console.log("Nothing to replay - check the date range, or that this database is the one the radar writes to.");
    return;
  }
  const keys = [...new Set(rows.flatMap((row) => ((row.legs as unknown as StrategyLegDto[]) ?? []).map((leg) => leg.instrumentKey).filter(Boolean)))];
  const lastExpiry = Math.max(...rows.map((row) => row.expiry.getTime())) + DAY_MS;
  console.log(`Loading minute quotes for ${keys.length} instrument(s)...`);
  const series = await loadSeries(keys, fromDate, new Date(lastExpiry));
  // Option rows carry no underlying price - fill it from each underlying's own minute series.
  const legInstruments = await instrumentRepository.findByInstrumentKeys(keys);
  const underlyingOfKey = new Map(legInstruments.map((i) => [i.instrumentKey, i.underlyingSymbol]));
  const underlyings = (await Promise.all([...new Set(rows.map((row) => row.underlyingSymbol))].map((symbol) => instrumentRepository.findBySymbolIncludingInactive(symbol)))).filter((i) => i !== null);
  const spotSeries = await loadSeries(underlyings.map((i) => i.instrumentKey), fromDate, new Date(lastExpiry));
  const spotBySymbol = new Map(underlyings.map((i) => [i.symbol, spotSeries.get(i.instrumentKey) ?? []]));
  for (const [key, ticks] of series) {
    const spot = spotBySymbol.get(underlyingOfKey.get(key) ?? "");
    if (spot?.length) series.set(key, withUnderlyingPrice(ticks, spot));
  }
  const candidates = rows.map((row) => candidateFromRecommendation(row, series, lots)).filter((c): c is ReplayCandidate => c !== null);
  console.log(`${candidates.length} could be entered from recorded quotes (${rows.length - candidates.length} skipped: no quotes for a leg or the underlying)\n`);
  if (candidates.length === 0) return;

  const run = (cands: ReplayCandidate[], policy: (typeof REPLAY_POLICIES)[number], prefs: AlertPrefs) =>
    cands.map((c) => replayTrade(c, series, { policy, prefs, slippage, charges })).filter((r): r is ReplayResult => r !== null);
  const byPolicy = Object.fromEntries(REPLAY_POLICIES.map((policy) => [policy, run(candidates, policy, basePrefs)]));

  console.log(`Exit policies (slippage ${slippage} x spread, ${lots} lot(s), after charges):`);
  for (const policy of REPLAY_POLICIES) printSummary(policy, summarize(byPolicy[policy]));

  let walk: ReturnType<typeof walkForward> | null = null;
  const wf = a.get("walk-forward")?.[0];
  if (wf) {
    const [key, values] = wf.split("=");
    const grid = (values ?? "").split(",").map((v) => ({ [key]: Number(v) }) as Partial<AlertPrefs>);
    const trainMonths = Number(a.get("train-months")?.[0] ?? "2");
    walk = walkForward(candidates, grid, trainMonths, (cands, point) => run(cands, "RULEBOOK", { ...basePrefs, ...point }));
    console.log(`\nWalk-forward on ${key} (${values}), ${trainMonths} training month(s) - out-of-sample months only:`);
    for (const step of walk) printSummary(`${step.testMonth} ${key}=${Object.values(step.chosen)[0]}`, step.test);
    if (walk.length === 0) console.log("  Not enough months - need more than --train-months months of recommendations.");
  }

  const report = {
    generatedAt: new Date().toISOString(),
    range: { from, to },
    settings: { slippage, minScore, lots, prefs: basePrefs },
    recommendations: rows.length,
    replayed: candidates.length,
    policies: Object.fromEntries(REPLAY_POLICIES.map((policy) => [policy, { overall: summarize(byPolicy[policy]), byStrategy: summarizeBy(byPolicy[policy], (r) => r.strategy), byMonth: summarizeBy(byPolicy[policy], (r) => r.month) }])),
    walkForward: walk,
    trades: byPolicy.RULEBOOK,
    limitations: [
      "Model-driven rules (prediction, regime, radar score), events and portfolio rules are not replayed - their inputs are not in the quote archive.",
      "Support / resistance at the time is not stored, so each plan's technical target comes from the expected move.",
      "Exits fill at the next minute's bid / ask plus slippage; real fills on thin strikes can be worse.",
      "Charges use the platform's cost model; brokerage plans differ.",
      "Results are only as broad as the recorded data: few months or few trades per strategy are not evidence.",
      "Switching benefit is not measured: the alternatives offered at the time are not recorded with the quotes.",
      "Alert audit covers the stop (the one rule with an independent oracle); other rules are judged by their outcomes above.",
    ],
  };
  const out = a.get("out")?.[0] ?? `reports/exit-replay-${from}-to-${to}.json`;
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(report, null, 2));
  console.log(`\nFull report: ${out}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());

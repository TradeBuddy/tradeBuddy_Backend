/**
 * Every trader-type profile, both sides, every pre-declared entry filter, across a universe of symbols - pooled, so a
 * profile is judged on hundreds of trades rather than one index's twenty.
 *
 *   npm run backtest:universe -- --candles=dir/SYMBOL.json --out=trades/SYMBOL.json   (one symbol: its trades)
 *   npm run backtest:universe -- --aggregate=trades/ [--json]                          (the verdict per profile)
 *
 * Candle files are the backtest:timeframes format ({"1hour": [[iso, o, h, l, c, v], ...], ...}); run the first form
 * per symbol (in parallel - each is independent), then the second.
 *
 * The verdict is decided by rules fixed before any result was seen:
 *  - the entry filter (timeframeBacktest ENTRY_FILTERS) is chosen on trades entered before SPLIT and scored only on
 *    trades after it. A profile with no history before SPLIT (1m/5m/15m reads) is split by symbol instead - chosen
 *    on the odd-numbered symbols, scored on the even ones;
 *  - EDGE: the scored trades' mean net return > 0 with t >= 2; LOSING: t <= -2; anything else NO EDGE.
 * Costs are each profile's equity model (timeframeBacktest COST_MODELS); the F&O column re-prices the same trades at
 * a futures round trip, as a sensitivity - the platform's trades are F&O, but option spreads cost more than futures.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TraderType } from "@prisma/client";
import { applyBrokerCalendar } from "../src/services/exchangeCalendar.js";
import type { TfBar } from "../src/services/timeframeAnalysis.js";
import { COST_MODELS, ENTRY_FILTERS, decisionPoints, simulate, type EntryFilter, type Side, type SourceSeries } from "../src/services/timeframeBacktest.js";
import { DEFAULT_TIMEFRAME_PROFILES, type Timeframe } from "../src/services/traderProfile.js";

const SPLIT = Date.parse("2025-07-01T00:00:00+05:30");
/** NSE futures, 2026: STT 0.02% on the sell, exchange ~0.0017%/side, stamp 0.002% on the buy, flat brokerage + GST. */
const FUTURES_ROUND_TRIP_PERCENT = 0.035;
const SIDES: Side[] = ["LONG", "SHORT"];
const TYPES = Object.keys(DEFAULT_TIMEFRAME_PROFILES) as TraderType[];

interface Row {
  symbol: string;
  traderType: TraderType;
  side: Side;
  engine: string;
  filter: EntryFilter | null;
  entryAt: number;
  net: number;
  gross: number;
  costs: number;
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, ...rest] = arg.slice(2).split("=");
    args[key] = rest.length > 0 ? rest.join("=") : true;
  }
  return args;
}

function load(file: string): SourceSeries {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, Array<[string, number, number, number, number, number | null]>>;
  const series: SourceSeries = {};
  for (const [interval, rows] of Object.entries(raw)) {
    series[interval as Timeframe] = rows.map(([iso, open, high, low, close, volume]): TfBar => ({ timestamp: new Date(iso), open, high, low, close, volume }));
  }
  return series;
}

/** Weekdays missing from the daily candles are the exchange's holidays (no broker calendar in a script). */
function inferHolidays(series: SourceSeries): void {
  const daily = series.day ?? [];
  if (daily.length < 2) return;
  const istDate = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
  const traded = new Set(daily.map((bar) => istDate(bar.timestamp.getTime())));
  const holidays: string[] = [];
  for (let day = Date.parse(`${istDate(daily[0].timestamp.getTime())}T12:00:00Z`); day <= Date.parse(`${istDate(daily.at(-1)!.timestamp.getTime())}T12:00:00Z`); day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    const dow = new Date(day).getUTCDay();
    if (dow !== 0 && dow !== 6 && !traded.has(date)) holidays.push(date);
  }
  applyBrokerCalendar({ holidays, special: new Map() });
}

function runSymbol(file: string): Row[] {
  const symbol = path.basename(file, ".json");
  const series = load(file);
  inferHolidays(series);
  const rows: Row[] = [];
  for (const traderType of TYPES) {
    const profile = DEFAULT_TIMEFRAME_PROFILES[traderType];
    const all = decisionPoints(series, profile);
    const warm = all.points.findIndex((p) => p.roles.primary.quality.usable && p.roles.confirmation.quality.usable && p.roles.entry.quality.usable);
    if (warm < 0) continue;
    const points = all.points.slice(warm);
    for (const side of SIDES) {
      for (const filter of ENTRY_FILTERS) {
        const { trades } = simulate(points, all.entryBars, traderType, profile, { side, filter });
        for (const trade of trades) {
          // Baselines don't depend on the filter - kept once, from the V0 run.
          if (trade.engine !== "MTF" && filter !== "V0") continue;
          rows.push({
            symbol,
            traderType,
            side,
            engine: trade.engine,
            filter: trade.engine === "MTF" ? filter : null,
            entryAt: Date.parse(trade.entryAt),
            net: trade.netPercent,
            gross: trade.grossPercent,
            costs: Math.round((trade.grossPercent - trade.netPercent) * 1000) / 1000,
          });
        }
      }
    }
  }
  return rows;
}

interface Stats {
  trades: number;
  mean: number | null;
  t: number | null;
  winRate: number | null;
  profitFactor: number | null;
}

function stats(values: number[]): Stats {
  const n = values.length;
  if (n === 0) return { trades: 0, mean: null, t: null, winRate: null, profitFactor: null };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const wins = values.filter((v) => v > 0);
  const loss = -values.filter((v) => v <= 0).reduce((a, b) => a + b, 0);
  const r = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
  return {
    trades: n,
    mean: r(mean),
    t: sd > 0 ? r(mean / (sd / Math.sqrt(n)), 2) : null,
    winRate: r((wins.length / n) * 100, 1),
    profitFactor: loss > 0 ? r(wins.reduce((a, b) => a + b, 0) / loss, 2) : null,
  };
}

const verdictOf = (s: Stats) => (s.mean === null || s.t === null || s.trades < 30 ? "TOO FEW TRADES" : s.mean > 0 && s.t >= 2 ? "EDGE" : s.t <= -2 ? "LOSING" : "NO EDGE");

function aggregate(dir: string) {
  const rows = readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Row[]);
  const symbols = [...new Set(rows.map((r) => r.symbol))].sort();
  const oddSymbol = new Set(symbols.filter((_, i) => i % 2 === 0));
  // net = gross - slippage - equity round trip, so at F&O costs: swap the round trip, keep the slippage.
  const futuresNet = (r: Row) => r.net + COST_MODEL_OF[r.traderType] - FUTURES_ROUND_TRIP_PERCENT;

  return TYPES.map((traderType) => {
    const mine = rows.filter((r) => r.traderType === traderType);
    if (!mine.length) return { traderType, split: "none", verdict: "TOO FEW TRADES", chosen: null, sides: {} };
    const hasPreSplit = mine.some((r) => r.entryAt < SPLIT);
    const inSample = (r: Row) => (hasPreSplit ? r.entryAt < SPLIT : oddSymbol.has(r.symbol));
    const mtf = (filter: EntryFilter) => mine.filter((r) => r.engine === "MTF" && r.filter === filter);
    // Chosen on the in-sample trades only, both sides together - the radar takes both.
    const scoredFilters = ENTRY_FILTERS.map((filter) => ({ filter, train: stats(mtf(filter).filter(inSample).map((r) => r.net)) }));
    const eligible = scoredFilters.filter((f) => f.train.trades >= 30 && f.train.mean !== null);
    const chosen = eligible.length ? eligible.sort((a, b) => (b.train.mean as number) - (a.train.mean as number))[0].filter : "V0";
    const oos = (list: Row[]) => list.filter((r) => !inSample(r));
    const chosenOos = oos(mtf(chosen));
    const result = stats(chosenOos.map((r) => r.net));
    return {
      traderType,
      split: hasPreSplit ? "time (chosen before 1 Jul 2025, scored after)" : "symbol (chosen on odd symbols, scored on even)",
      chosen,
      chosenOn: Object.fromEntries(scoredFilters.map((f) => [f.filter, f.train])),
      verdict: verdictOf(result),
      outOfSample: result,
      outOfSampleFutures: stats(chosenOos.map(futuresNet)),
      bySide: Object.fromEntries(SIDES.map((side) => [side, stats(chosenOos.filter((r) => r.side === side).map((r) => r.net))])),
      allFiltersOutOfSample: Object.fromEntries(ENTRY_FILTERS.map((filter) => [filter, stats(oos(mtf(filter)).map((r) => r.net))])),
      baselinesOutOfSample: {
        SIGNAL_ONLY: stats(oos(mine.filter((r) => r.engine === "SIGNAL_ONLY")).map((r) => r.net)),
        TREND_ONLY: stats(oos(mine.filter((r) => r.engine === "TREND_ONLY")).map((r) => r.net)),
      },
      symbols: new Set(mine.map((r) => r.symbol)).size,
    };
  });
}

/** Each profile's equity round trip (+ two slippages) - what the futures column swaps out. */
const COST_MODEL_OF: Record<TraderType, number> = Object.fromEntries(
  TYPES.map((type) => {
    const model = ["SCALPER", "INTRADAY_TRADER"].includes(type) ? COST_MODELS.intraday : COST_MODELS.delivery;
    return [type, model.roundTripPercent];
  })
) as Record<TraderType, number>;

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.candles === "string" && typeof args.out === "string") {
    const rows = runSymbol(args.candles);
    writeFileSync(args.out, JSON.stringify(rows));
    console.log(`${path.basename(args.candles)}: ${rows.length} trades`);
    return;
  }
  if (typeof args.aggregate === "string") {
    const results = aggregate(args.aggregate);
    if (args.json) {
      console.log(JSON.stringify(results, null, 2));
      return;
    }
    const f = (s: Stats | undefined) => (s && s.trades ? `${String(s.trades).padStart(5)} trades  ${(s.mean! >= 0 ? "+" : "") + s.mean!.toFixed(3)}%/trade  t=${s.t ?? "-"}  win ${s.winRate}%  PF ${s.profitFactor ?? "-"}` : "    0 trades");
    for (const r of results) {
      console.log(`\n${r.traderType} - ${r.verdict}  (filter ${r.chosen}, ${r.split}, ${(r as { symbols?: number }).symbols ?? 0} symbols)`);
      if (!("outOfSample" in r)) continue;
      console.log(`  out-of-sample   ${f(r.outOfSample)}`);
      console.log(`  at F&O costs    ${f(r.outOfSampleFutures)}`);
      for (const side of SIDES) console.log(`  ${side.padEnd(15)} ${f(r.bySide[side])}`);
      for (const filter of ENTRY_FILTERS) console.log(`  ${filter} (oos)        ${f(r.allFiltersOutOfSample[filter])}`);
      console.log(`  signal only     ${f(r.baselinesOutOfSample.SIGNAL_ONLY)}`);
      console.log(`  trend only      ${f(r.baselinesOutOfSample.TREND_ONLY)}`);
    }
    return;
  }
  throw new Error("Pass --candles=file --out=file (one symbol) or --aggregate=dir");
}

main();

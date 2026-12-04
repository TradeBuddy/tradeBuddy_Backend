/**
 * Walk-forward backtest of the multi-timeframe trader profiles
 * (src/services/timeframeBacktest.ts) on one underlying:
 *
 *   npm run backtest:timeframes -- --symbol=NIFTY [--type=SWING_TRADER] [--json]
 *   npm run backtest:timeframes -- --candles=nifty.json [--type=...]
 *
 * --symbol reads stored candles (every interval a profile needs; 4h is built
 * from 1h). --candles reads a file instead: {"1minute": [[iso, o, h, l, c, v], ...], ...}
 * - for running away from the database. Without --type every profile runs.
 * Long-only on the underlying, equity costs, fills at the next bar's open.
 */
import type { TraderType } from "@prisma/client";
import { readFileSync } from "node:fs";
import { backtestProfile, type Metrics, type ProfileBacktest, type SourceSeries } from "../src/services/timeframeBacktest.js";
import { DEFAULT_TIMEFRAME_PROFILES, type Timeframe } from "../src/services/traderProfile.js";
import type { TfBar } from "../src/services/timeframeAnalysis.js";
import { applyBrokerCalendar } from "../src/services/exchangeCalendar.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, ...rest] = arg.slice(2).split("=");
    args[key] = rest.length > 0 ? rest.join("=") : true;
  }
  return args;
}

/** Stored history per source interval - as far back as the profiles' slowest timeframes read. */
const LOOKBACK_DAYS: Partial<Record<Timeframe, number>> = { "1minute": 30, "5minute": 120, "15minute": 240, "1hour": 730, day: 1500, week: 3650, month: 7300 };

async function fromDatabase(symbol: string): Promise<SourceSeries> {
  const instrumentRepository = await import("../src/repositories/instrument.repository.js");
  const candleRepository = await import("../src/repositories/candle.repository.js");
  const instrument = await instrumentRepository.findBySymbol(symbol);
  if (!instrument) throw new Error(`Symbol '${symbol}' not found`);
  const series: SourceSeries = {};
  const now = Date.now();
  for (const [interval, days] of Object.entries(LOOKBACK_DAYS) as Array<[Timeframe, number]>) {
    const rows = await candleRepository.findRange(instrument.id, interval, new Date(now - days * 86_400_000), new Date(now));
    series[interval] = rows.map((row) => ({ timestamp: row.timestamp, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close), volume: row.volume === null ? null : Number(row.volume) }));
  }
  return series;
}

function fromFile(path: string): SourceSeries {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, Array<[string, number, number, number, number, number | null]>>;
  const series: SourceSeries = {};
  for (const [interval, rows] of Object.entries(raw)) {
    series[interval as Timeframe] = rows.map(([iso, open, high, low, close, volume]): TfBar => ({ timestamp: new Date(iso), open, high, low, close, volume }));
  }
  return series;
}

/**
 * The script has no broker holiday calendar (the server loads it at start-up), and without one a holiday reads as a
 * missed session - "stale" data. Weekdays absent from the daily candles are taken as the exchange's holidays.
 */
function inferHolidays(series: SourceSeries): number {
  const daily = series.day ?? [];
  if (daily.length < 2) return 0;
  const istDate = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
  const traded = new Set(daily.map((bar) => istDate(bar.timestamp.getTime())));
  const holidays: string[] = [];
  for (let day = Date.parse(`${istDate(daily[0].timestamp.getTime())}T12:00:00Z`); day <= Date.parse(`${istDate(daily.at(-1)!.timestamp.getTime())}T12:00:00Z`); day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    const dow = new Date(day).getUTCDay();
    if (dow !== 0 && dow !== 6 && !traded.has(date)) holidays.push(date);
  }
  applyBrokerCalendar({ holidays, special: new Map() });
  return holidays.length;
}

const pct = (value: number | null, digits = 2) => (value === null ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`);
const num = (value: number | null) => (value === null ? "—" : String(value));
const row = (name: string, m: Metrics) =>
  `  ${name.padEnd(22)} ${String(m.trades).padStart(5)}  ${pct(m.netExpectancyPercent, 3).padStart(9)}  ${num(m.winRatePercent).padStart(6)}  ${pct(m.avgWinPercent).padStart(8)}  ${pct(m.avgLossPercent).padStart(8)}  ${num(m.profitFactor).padStart(5)}  ${pct(-m.maxDrawdownPercent).padStart(8)}  ${String(m.maxConsecutiveLosses).padStart(4)}  ${pct(m.totalNetPercent).padStart(9)}  ${num(m.tradesPer100Sessions).padStart(6)}`;

function print(result: ProfileBacktest): void {
  const label = result.traderType;
  console.log(`\n${label} - primary ${result.profile.primary}, confirmation ${result.profile.confirmation}, entry ${result.profile.entry} (${result.profile.entryStrategy})`);
  console.log(`  ${result.window.from?.slice(0, 16) ?? "—"} .. ${result.window.to?.slice(0, 16) ?? "—"} · ${result.window.decisionPoints} decisions · ${result.window.sessions} sessions · ${result.costs.label} ${result.costs.roundTripPercent}% round trip + ${result.costs.slippagePercent}%/side slippage`);
  console.log(`  ${"engine".padEnd(22)} ${"trades".padStart(5)}  ${"net/trade".padStart(9)}  ${"win%".padStart(6)}  ${"avg win".padStart(8)}  ${"avg loss".padStart(8)}  ${"PF".padStart(5)}  ${"max DD".padStart(8)}  ${"run".padStart(4)}  ${"total".padStart(9)}  ${"/100s".padStart(6)}`);
  console.log(row("MTF (new)", result.engines.MTF));
  console.log(row("Entry signal only", result.engines.SIGNAL_ONLY));
  console.log(row("Primary trend only", result.engines.TREND_ONLY));
  console.log(`  Buy & hold over the window: ${pct(result.buyAndHoldNetPercent)}`);
  for (const { bucket, metrics } of result.byScore) if (metrics.trades) console.log(row(`  ${bucket}`, metrics));
  for (const { regime, metrics } of result.byRegime) if (metrics.trades) console.log(row(`  ${regime}`, metrics));
  const t = result.transitions;
  console.log(`  BUY->WATCH ${t.buyToWatch} · BUY->AVOID ${t.buyToAvoid} · WATCH episodes ${t.watchEpisodes}, ${t.watchToBuy} became BUY (${num(t.watchToBuyPercent)}%)`);
  if (result.walkForward) {
    console.log("  Walk-forward (params chosen on earlier folds only):");
    for (const fold of result.walkForward.folds) console.log(row(`  fold ${fold.fold} ${fold.chosen.slice(0, 13)}`, fold.oos));
    console.log(row("  out-of-sample", result.walkForward.outOfSample));
    console.log(row("  defaults, same folds", result.walkForward.defaultOutOfSample));
  }
  for (const note of result.limitations) console.log(`  ! ${note}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const types = typeof args.type === "string" ? [args.type as TraderType] : (Object.keys(DEFAULT_TIMEFRAME_PROFILES) as TraderType[]);
  for (const type of types) if (!DEFAULT_TIMEFRAME_PROFILES[type]) throw new Error(`Unknown trader type '${type}'`);
  let series: SourceSeries;
  if (typeof args.candles === "string") series = fromFile(args.candles);
  else if (typeof args.symbol === "string") series = await fromDatabase(args.symbol);
  else throw new Error("Pass --symbol=NIFTY (stored candles) or --candles=file.json");

  const coverage = Object.entries(series).map(([interval, bars]) => `${interval} ${bars?.length ?? 0}${bars?.length ? ` (${bars[0].timestamp.toISOString().slice(0, 10)}..${bars.at(-1)!.timestamp.toISOString().slice(0, 10)})` : ""}`);
  const holidays = inferHolidays(series);
  if (!args.json) console.log(`Candles: ${coverage.join(" · ")}\nHolidays inferred from missing weekdays in the daily candles: ${holidays}`);
  const results = types.map((traderType) => backtestProfile(series, { traderType }));
  if (args.json) console.log(JSON.stringify(results, null, 2));
  else results.forEach(print);
  if (typeof args.symbol === "string") (await import("../src/config/database.js")).disconnectDatabase?.();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

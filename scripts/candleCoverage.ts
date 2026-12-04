/**
 * CLI report of how much historical candle data is actually stored per
 * instrument+interval: `npm run candles:coverage [-- --symbol=NIFTY]`.
 * Answers "how much history did we fetch for X" without needing to write
 * ad-hoc SQL - wraps candleRepository.getCoverageSummary().
 */
import { disconnectDatabase } from "../src/config/database.js";
import * as instrumentRepository from "../src/repositories/instrument.repository.js";
import * as candleRepository from "../src/repositories/candle.repository.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, ...rest] = arg.slice(2).split("=");
    args[key] = rest.length > 0 ? rest.join("=") : true;
  }
  return args;
}

function fmtDate(date: Date): string {
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function spanDays(earliest: Date, latest: Date): number {
  return Math.round((latest.getTime() - earliest.getTime()) / (24 * 60 * 60 * 1000));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  try {
    let instrumentId: string | undefined;

    if (typeof args.symbol === "string") {
      const instrument = await instrumentRepository.findBySymbol(args.symbol);
      if (!instrument) {
        console.error(`Symbol '${args.symbol}' not found`);
        process.exitCode = 1;
        return;
      }
      instrumentId = instrument.id;
    }

    const coverage = await candleRepository.getCoverageSummary(instrumentId);

    if (coverage.length === 0) {
      console.log(
        instrumentId
          ? `No candles stored yet for '${args.symbol}' at any interval.`
          : "No candles stored yet for any instrument."
      );
      return;
    }

    const instruments = await instrumentRepository.findByIds([
      ...new Set(coverage.map((row) => row.instrumentId)),
    ]);
    const symbolById = new Map(instruments.map((instrument) => [instrument.id, instrument.symbol]));

    const rows = coverage
      .map((row) => ({
        symbol: symbolById.get(row.instrumentId) ?? row.instrumentId,
        interval: row.interval,
        candles: row.candleCount,
        earliest: fmtDate(row.earliest),
        latest: fmtDate(row.latest),
        spanDays: spanDays(row.earliest, row.latest),
      }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol) || a.interval.localeCompare(b.interval));

    console.table(rows);
    console.log(`${rows.length} instrument+interval pair(s) synced.`);
  } finally {
    await disconnectDatabase();
  }
}

void main();

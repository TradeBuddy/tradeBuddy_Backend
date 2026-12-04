/**
 * CLI entry point for explicit candle backfill/sync: `npm run sync:candles`.
 * Deliberately NOT run automatically on server startup - a 2-year backfill
 * across every instrument is expensive and should be triggered on purpose.
 * The actual logic lives in src/services/candleSync.service.ts, which also
 * powers the periodic incremental-only job in server.ts.
 *
 * Usage:
 *   npm run sync:candles -- --interval=day --symbol=NIFTY
 *   npm run sync:candles -- --interval=5minute --instrument-key="NSE_INDEX|Nifty 50"
 *   npm run sync:candles -- --interval=day --all   (every tracked underlying)
 */
import { disconnectDatabase } from "../src/config/database.js";
import * as connectionRepository from "../src/repositories/connection.repository.js";
import * as instrumentRepository from "../src/repositories/instrument.repository.js";
import { syncHistoricalCandles } from "../src/services/candleSync.service.js";
import { isCandleInterval } from "../src/constants/candleIntervals.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};

  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, ...rest] = arg.slice(2).split("=");
    args[key] = rest.length > 0 ? rest.join("=") : true;
  }

  return args;
}

function usage(): void {
  console.error(
    "Usage: npm run sync:candles -- --interval=day [--symbol=NIFTY | --instrument-key=<key> | --all]"
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const interval = typeof args.interval === "string" ? args.interval : undefined;

  if (!interval || !isCandleInterval(interval)) {
    usage();
    process.exitCode = 1;
    return;
  }

  const connection = await connectionRepository.findAnyConnected();

  if (!connection) {
    console.error("No connected broker found. Connect Upstox first, then re-run this script.");
    process.exitCode = 1;
    await disconnectDatabase();
    return;
  }

  try {
    let instrumentKeys: string[];

    if (args.all) {
      const tracked = await instrumentRepository.findTrackedUnderlyings();
      instrumentKeys = tracked.map((instrument) => instrument.instrumentKey);
    } else if (typeof args.symbol === "string") {
      const instrument = await instrumentRepository.findBySymbol(args.symbol);
      if (!instrument) {
        throw new Error(`Symbol '${args.symbol}' not found`);
      }
      instrumentKeys = [instrument.instrumentKey];
    } else if (typeof args["instrument-key"] === "string") {
      instrumentKeys = [args["instrument-key"]];
    } else {
      usage();
      process.exitCode = 1;
      return;
    }

    console.log(`Syncing ${instrumentKeys.length} instrument(s) at interval '${interval}'...`);

    for (const instrumentKey of instrumentKeys) {
      try {
        const result = await syncHistoricalCandles(instrumentKey, interval, connection.accessToken);
        console.log(
          `  ${result.instrumentKey} [${result.interval}] ${result.mode}: ` +
            `${result.candlesStored} candles stored (${result.chunksFetched} ok / ${result.chunksFailed} failed chunks)`
        );
      } catch (error) {
        console.error(`  ${instrumentKey} failed:`, error);
      }
    }
  } finally {
    await disconnectDatabase();
  }
}

void main();

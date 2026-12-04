/**
 * Closing option quotes for the real-price options backtest (OptionRealCloseQuote) from the command line.
 * Additive: reads MarketSnapshot / the snapshot archive, writes only its own table. OptionDailyQuote is untouched.
 *
 *   npm run options:real-closes                      days whose minute snapshots are still in Postgres
 *   npm run options:real-closes -- --backfill [--from=2026-01-01] [--to=2026-11-25]
 *                                                    also every day in the snapshot JSON archive (one-off, after deploying)
 *   npm run options:real-closes -- --rebuild         redo days already built
 *   npm run options:real-closes -- --stats
 */
import { prisma } from "../src/config/database.js";
import { buildRealCloses, realCloseStats } from "../src/modules/optionsRealBacktest/closeBuilder.js";

const arg = (name: string) => process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const has = (name: string) => process.argv.slice(2).includes(`--${name}`);

async function main(): Promise<void> {
  if (!has("stats")) {
    const built = await buildRealCloses({ archive: has("backfill"), from: arg("from"), to: arg("to"), rebuild: has("rebuild") });
    for (const r of built) console.log(`  ${r.day} [${r.source}] ${r.quotes} quotes, ${r.underlyings} underlyings (${r.fromSpotSnapshot} priced off the spot snapshot, ${r.droppedNoSpot} dropped: no spot within 2 min)`);
    console.log(`✓ Built ${built.length} day(s).`);
  }
  const s = await realCloseStats();
  console.log(`OptionRealCloseQuote: ${s.rows} rows, ${s.days} days (${s.firstDay ?? "-"} .. ${s.lastDay ?? "-"})`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());

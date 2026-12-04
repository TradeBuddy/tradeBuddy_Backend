/**
 * Daily option price history (OptionDailyQuote + monthly JSON files) from the command line. Run on the server, where
 * DATABASE_URL and the archive folders are the real ones.
 *
 *   npm run options:history -- --backfill [--from=2026-01-01] [--to=2026-10-29]
 *       build every day still only in the 1-minute snapshot JSON archive (one-off, after deploying)
 *   npm run options:history -- --daily
 *       what the server's 15:45 job does: build days still in Postgres, move old days to JSON
 *   npm run options:history -- --stats
 *       rows, days and on-disk size of both tiers
 */
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { backfillFromArchive, runOptionHistoryDaily } from "../src/services/optionHistory.service.js";

function arg(name: string): string | undefined {
  return process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
}

async function dirBytes(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const year of await readdir(dir).catch(() => [] as string[])) {
    for (const name of await readdir(join(dir, year)).catch(() => [] as string[])) {
      if (!name.endsWith(".ndjson.gz")) continue;
      files++;
      bytes += (await stat(join(dir, year, name))).size;
    }
  }
  return { files, bytes };
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--backfill")) {
    const results = await backfillFromArchive({ from: arg("from"), to: arg("to") });
    for (const r of results) console.log(`${r.day}  ${r.quotes} quotes, ${r.underlyings} underlyings`);
    console.log(`✓ Backfilled ${results.filter((r) => r.quotes).length} days (${results.reduce((s, r) => s + r.quotes, 0)} quotes).`);
  } else if (args.includes("--daily")) {
    const { built, archived } = await runOptionHistoryDaily();
    for (const r of built) console.log(`${r.day}  ${r.quotes} quotes, ${r.underlyings} underlyings`);
    console.log(`✓ Built ${built.length} days; moved ${archived.rows} rows (${archived.days} days) to JSON.`);
  } else if (args.includes("--stats")) {
    const rows = await prisma.optionDailyQuote.count();
    const days = (await prisma.optionDailyQuote.findMany({ distinct: ["date"], select: { date: true }, orderBy: { date: "asc" } })).map((d) => d.date);
    const tableBytes = Number((await prisma.$queryRaw<Array<{ size: bigint }>>`SELECT pg_total_relation_size('"OptionDailyQuote"') AS size`)[0]?.size ?? 0);
    const history = await dirBytes(resolve(env.optionHistory.dir));
    const minutes = await dirBytes(resolve(env.snapshotArchive.dir));
    console.log(`Postgres OptionDailyQuote: ${rows} rows, ${days.length} days (${days[0] ?? "-"} .. ${days.at(-1) ?? "-"}), ${mb(tableBytes)}`);
    console.log(`Daily JSON files:          ${history.files} files, ${mb(history.bytes)}  (${env.optionHistory.dir})`);
    console.log(`1-minute snapshot archive: ${minutes.files} files, ${mb(minutes.bytes)}  (${env.snapshotArchive.dir})`);
  } else {
    console.error("Usage: npm run options:history -- --backfill [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] | --daily | --stats");
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

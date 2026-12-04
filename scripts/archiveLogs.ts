/**
 * Run the log archive now instead of waiting for the daily 16:30 IST job.
 * Moves RadarAlert and PredictionChangeLog rows older than
 * LOG_ARCHIVE_DB_RETENTION_DAYS (default 30) to gzipped JSON files
 * (see logArchive.service.ts) until nothing is left to archive.
 *
 *   npm run logs:archive
 *   npm run logs:archive -- --retention-days=14
 *
 * Run it while the server is stopped, or at a time the server's own daily job
 * isn't running - two runs at once only duplicate rows in the files (readers
 * de-duplicate by id), they never lose any.
 *
 * Afterwards, give the freed space back to the disk once:
 *   VACUUM FULL "RadarAlert"; VACUUM FULL "PredictionChangeLog";
 */
import { disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { runLogArchive } from "../src/services/logArchive.service.js";

async function main(): Promise<void> {
  const arg = process.argv.slice(2).find((item) => item.startsWith("--retention-days="));
  if (arg) {
    const days = Number(arg.split("=")[1]);
    if (!Number.isInteger(days) || days < 1) throw new Error("--retention-days must be a whole number >= 1");
    (env.logArchive as { dbRetentionDays: number }).dbRetentionDays = days;
  }
  console.log(`Archiving RadarAlert / PredictionChangeLog rows older than ${env.logArchive.dbRetentionDays} day(s) to ${env.logArchive.dir}`);

  const totals = new Map<string, number>();
  for (;;) {
    const result = await runLogArchive();
    for (const table of result.tables) totals.set(table.table, (totals.get(table.table) ?? 0) + table.rowsArchived);
    if (result.done) break;
  }
  for (const [table, rows] of totals) console.log(`  ${table}: ${rows} rows archived`);
  if ([...totals.values()].some((rows) => rows > 0)) {
    console.log('Now run once in psql to give the space back to the disk:  VACUUM FULL "RadarAlert"; VACUUM FULL "PredictionChangeLog";');
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());

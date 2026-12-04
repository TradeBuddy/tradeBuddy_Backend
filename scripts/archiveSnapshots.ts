/**
 * Run the snapshot archive now instead of waiting for the daily 16:00 IST job.
 * Moves MarketSnapshot days older than the retention window to gzipped JSON
 * files (see snapshotArchive.service.ts) until nothing is left to archive.
 *
 *   npm run snapshots:archive                      (uses MARKET_SNAPSHOT_DB_RETENTION_DAYS, default 2)
 *   npm run snapshots:archive -- --retention-days=0  (one-time cleanup: everything before today)
 *   npm run snapshots:archive -- --force           (allow during market hours - not recommended)
 *
 * Afterwards, give the freed space back to the disk once:  VACUUM FULL "MarketSnapshot";
 */
import { disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { archiveBacklogDone, runSnapshotArchive } from "../src/services/snapshotArchive.service.js";
import { isIndianMarketOpen } from "../src/utils/marketHours.js";

function flag(name: string): string | true | undefined {
  const arg = process.argv.slice(2).find((item) => item === `--${name}` || item.startsWith(`--${name}=`));
  if (!arg) return undefined;
  const [, value] = arg.split("=");
  return value ?? true;
}

async function main(): Promise<void> {
  if (isIndianMarketOpen() && !flag("force")) {
    console.error("Market is open - run this after 15:30 IST (or pass --force).");
    process.exitCode = 1;
    return;
  }
  const retention = flag("retention-days");
  const settings = env.snapshotArchive as { dbRetentionDays: number; maxDaysPerRun: number; dir: string };
  if (typeof retention === "string") {
    const days = Number(retention);
    if (!Number.isInteger(days) || days < 0) throw new Error("--retention-days must be a whole number >= 0");
    settings.dbRetentionDays = days;
  }
  console.log(`Archiving snapshot days older than ${settings.dbRetentionDays} day(s) to ${settings.dir}`);

  let totalDays = 0;
  let totalRows = 0;
  for (;;) {
    const result = await runSnapshotArchive();
    if (result.skipped === "ALREADY_RUNNING") {
      console.error("Another archive run is in progress (the server's daily job or another CLI run) - try again when it finishes.");
      process.exitCode = 1;
      return;
    }
    for (const day of result.days) {
      totalDays++;
      totalRows += day.rowsArchived;
      console.log(`  ${day.day}: ${day.rowsArchived} minute rows from ${day.instruments} instruments -> ${day.file ?? "(empty day, no file)"}; ${day.rowsDeleted} DB rows removed`);
    }
    if (archiveBacklogDone(result, settings.maxDaysPerRun)) break;
  }
  console.log(`Done: ${totalDays} day(s), ${totalRows} minute rows archived.`);
  if (totalDays > 0) console.log('Now run once in psql to give the space back to the disk:  VACUUM FULL "MarketSnapshot";');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());

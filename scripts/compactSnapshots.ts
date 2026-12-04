/**
 * ONE-TIME cleanup when MarketSnapshot is huge and the disk is too full for
 * VACUUM FULL. Run after the market closes (15:30 IST):
 *
 *   npm run snapshots:compact
 *
 * 1. Writes every day not yet archived (including today) to gzipped JSON in
 *    SNAPSHOT_ARCHIVE_DIR - read-only, nothing deleted.
 * 2. Keeps each instrument's latest row and TRUNCATEs the rest in one
 *    transaction, which gives the table's disk space back immediately.
 *
 * Afterwards the daily 16:00 IST job keeps the table small on its own.
 */
import { disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { compactSnapshotsToArchive } from "../src/services/snapshotArchive.service.js";

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;

async function main(): Promise<void> {
  console.log(`Compacting MarketSnapshot - archive folder: ${env.snapshotArchive.dir}`);
  const result = await compactSnapshotsToArchive();

  if (result.skipped === "MARKET_OPEN") {
    console.error("Market is open - run this after 15:30 IST.");
    process.exitCode = 1;
    return;
  }
  if (result.skipped === "ALREADY_RUNNING") {
    console.error("Another archive run is in progress - stop it first (ps aux | grep archiveSnapshots).");
    process.exitCode = 1;
    return;
  }
  if (result.skipped === "NOTHING_TO_ARCHIVE") {
    console.log("MarketSnapshot is empty - nothing to do.");
    return;
  }

  if (result.alreadyArchived.length) console.log(`Already archived (left as is): ${result.alreadyArchived.join(", ")}`);
  for (const day of result.days) {
    console.log(`  ${day.day}: ${day.rowsArchived} minute rows from ${day.instruments} instruments -> ${day.file ?? "(no data that day)"}`);
  }
  console.log(`Kept each instrument's latest row: ${result.rowsKept} rows.`);
  console.log(`MarketSnapshot size: ${gb(result.bytesBefore)} -> ${gb(result.bytesAfter)}  (freed ${gb(result.bytesBefore - result.bytesAfter)})`);
  console.log("Done. Check the disk with: df -h /");
}

main()
  .catch((error) => {
    console.error(error);
    console.error("Nothing was truncated - the table is as it was. Paste this error for help.");
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());

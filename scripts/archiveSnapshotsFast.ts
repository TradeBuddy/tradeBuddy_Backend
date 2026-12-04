/**
 * FAST one-time cleanup of a huge MarketSnapshot table on a full disk.
 * Run after the market closes (15:30 IST):
 *
 *   npm run snapshots:archive-fast
 *
 * 1. Streams the whole table ONCE, sequentially, out of Postgres (psql COPY
 *    TO STDOUT - no sorting, no temp files) and writes the per-day gzipped
 *    JSON files, dropping the duplicate rows on the fly. Files are published
 *    only if psql exits successfully and every file's line count checks out.
 * 2. Then compacts: keeps each instrument's latest row and TRUNCATEs the
 *    rest in one transaction - the disk space comes back immediately.
 *
 * Uses DATABASE_URL from .env (password passed via PGPASSWORD, never on the
 * command line). Needs the `psql` client installed.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { disconnectDatabase } from "../src/config/database.js";
import { archiveFromCopyStream, COPY_COLUMNS, compactSnapshotsToArchive } from "../src/services/snapshotArchive.service.js";

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;

const EXPORT_SQL =
  `COPY (SELECT ${COPY_COLUMNS.map((c) => (c === "instrumentKey" ? `i."instrumentKey"` : `m."${c}"`)).join(", ")} ` +
  `FROM "MarketSnapshot" m LEFT JOIN "Instrument" i ON i."id" = m."instrumentId") TO STDOUT`;

function psqlArgs(): { args: string[]; env: NodeJS.ProcessEnv } {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  const url = new URL(raw);
  const args = ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", url.hostname || "localhost", "-p", url.port || "5432", "-d", decodeURIComponent(url.pathname.slice(1))];
  if (url.username) args.push("-U", decodeURIComponent(url.username));
  return { args: [...args, "-c", EXPORT_SQL], env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) } };
}

async function main(): Promise<void> {
  const started = Date.now();
  const { args, env } = psqlArgs();
  console.log("Step 1/2: streaming MarketSnapshot out of Postgres in one pass...");
  const psql = spawn("psql", args, { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<number>((resolve, reject) => {
    psql.on("error", reject);
    psql.on("close", (code) => resolve(code ?? 1));
  });

  const exported = await archiveFromCopyStream(createInterface({ input: psql.stdout, crlfDelay: Infinity }), {
    onProgress: (rows) => console.log(`  ${(rows / 1e6).toFixed(0)}M rows read (${Math.round((Date.now() - started) / 1000)} s)`),
    beforePublish: async () => {
      const code = await exited;
      if (code !== 0) throw new Error(`psql exited with code ${code} - the export is incomplete, no files were kept`);
    },
  });
  if (exported.skipped === "MARKET_OPEN") {
    psql.kill();
    console.error("Market is open - run this after 15:30 IST.");
    process.exitCode = 1;
    return;
  }
  if (exported.skipped === "ALREADY_RUNNING") {
    psql.kill();
    console.error("Another archive run is in progress - stop it first: pkill -f compactSnapshots; pkill -f archiveSnapshots");
    process.exitCode = 1;
    return;
  }

  console.log(`  read ${exported.rowsRead} rows, dropped ${exported.duplicatesDropped} duplicates` +
    (exported.alreadyArchivedRows ? `, ${exported.alreadyArchivedRows} rows of already-archived days skipped` : "") +
    (exported.malformedLines ? `, ${exported.malformedLines} unreadable lines skipped` : ""));
  for (const day of exported.days) console.log(`  ${day.day}: ${day.rowsArchived} minute rows -> ${day.file}`);

  console.log("Step 2/2: keeping each instrument's latest row and truncating the rest...");
  const compacted = await compactSnapshotsToArchive();
  if (compacted.skipped) {
    console.error(`Compaction skipped (${compacted.skipped}) - files are saved; run: npm run snapshots:compact`);
    process.exitCode = 1;
    return;
  }
  console.log(`  kept ${compacted.rowsKept} rows; MarketSnapshot ${gb(compacted.bytesBefore)} -> ${gb(compacted.bytesAfter)} (freed ${gb(compacted.bytesBefore - compacted.bytesAfter)})`);
  console.log(`Done in ${Math.round((Date.now() - started) / 60000)} min. Check the disk: df -h /`);
}

main()
  .catch((error) => {
    console.error(error);
    console.error("Nothing was truncated. Paste this error for help.");
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());

/**
 * Back up everything that can't be regenerated - no server or cloud account needed.
 *
 *   npm run backup                          (copies to BACKUP_DIR from .env)
 *   npm run backup -- --to="/path/to/folder"
 *   npm run backup -- --no-db               (files only, skip the Postgres dump)
 *
 * 1. Copies the storage folders (ticks, snapshot archive, option history,
 *    reports) to <dest>/files. Only new or changed files are copied, so daily
 *    runs are fast. Nothing is ever deleted from the destination.
 * 2. Dumps Postgres with pg_dump (custom format) to <dest>/db and keeps the
 *    newest KEEP_DB_DUMPS dumps. Restore: pg_restore --clean -d <db> <file>.
 *
 * Point BACKUP_DIR at a Google Drive / OneDrive / iCloud / Dropbox synced
 * folder (or an external drive) and you get an off-machine copy for free.
 * Read-only for the app: it never writes to storage/ or the database.
 */
import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { env } from "../src/config/env.js";

const KEEP_DB_DUMPS = 7;

function flag(name: string): string | true | undefined {
  const arg = process.argv.slice(2).find((item) => item === `--${name}` || item.startsWith(`--${name}=`));
  if (!arg) return undefined;
  const value = arg.slice(name.length + 3);
  return arg.includes("=") ? value : true;
}

/** Copies new or changed files (by size and mtime); skips in-progress *.tmp files. */
async function syncDir(from: string, to: string): Promise<{ copied: number; bytes: number }> {
  let copied = 0;
  let bytes = 0;
  let entries;
  try {
    entries = await readdir(from, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { copied, bytes };
    throw error;
  }
  await mkdir(to, { recursive: true });
  for (const entry of entries) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) {
      const sub = await syncDir(src, dst);
      copied += sub.copied;
      bytes += sub.bytes;
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith(".tmp")) continue;
    const srcStat = await stat(src);
    const dstStat = await stat(dst).catch(() => null);
    if (dstStat && dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) continue;
    await copyFile(src, dst);
    copied += 1;
    bytes += srcStat.size;
  }
  return { copied, bytes };
}

function pgDumpArgs(file: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const url = new URL(env.databaseUrl);
  const args = ["--format=custom", "--no-owner", "--file", file, "-h", url.hostname || "localhost", "-p", url.port || "5432"];
  if (url.username) args.push("-U", decodeURIComponent(url.username));
  args.push("-d", decodeURIComponent(url.pathname.slice(1)));
  // Password goes through the environment, never on the command line.
  return { args, env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) } };
}

async function dumpDatabase(dbDir: string): Promise<string> {
  await mkdir(dbDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const file = join(dbDir, `tradebuddy-${stamp}.dump`);
  const tmp = `${file}.tmp`;
  const { args, env: childEnv } = pgDumpArgs(tmp);
  const code = await new Promise<number>((done, fail) => {
    const child = spawn("pg_dump", args, { env: childEnv, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (error) =>
      fail((error as NodeJS.ErrnoException).code === "ENOENT" ? new Error("pg_dump not found - install the PostgreSQL client tools or run with --no-db") : error)
    );
    child.on("close", (exit) => done(exit ?? 1));
  });
  if (code !== 0) {
    await rm(tmp, { force: true });
    throw new Error(`pg_dump exited with code ${code} - no dump was kept`);
  }
  await rename(tmp, file);

  const dumps = (await readdir(dbDir)).filter((name) => /^tradebuddy-.*\.dump$/.test(name)).sort();
  for (const old of dumps.slice(0, Math.max(0, dumps.length - KEEP_DB_DUMPS))) await rm(join(dbDir, old), { force: true });
  return file;
}

const mb = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

async function main(): Promise<void> {
  const target = flag("to");
  const dest = typeof target === "string" && target ? target : process.env.BACKUP_DIR;
  if (!dest) {
    console.error('Set BACKUP_DIR in .env (e.g. a Google Drive or OneDrive folder) or pass --to="/path/to/folder".');
    process.exitCode = 1;
    return;
  }
  const root = resolve(dest);
  console.log(`Backing up to ${root}`);

  const dirs = [env.tickRecording.dir, env.snapshotArchive.dir, env.optionHistory.dir, env.logArchive.dir, env.eodReport.dir];
  for (const dir of dirs) {
    const result = await syncDir(resolve(dir), join(root, "files", basename(dir)));
    console.log(`  ${dir}: ${result.copied} file(s) copied (${mb(result.bytes)})`);
  }

  if (flag("no-db")) {
    console.log("  database: skipped (--no-db)");
  } else {
    const file = await dumpDatabase(join(root, "db"));
    console.log(`  database: ${file} (${mb((await stat(file)).size)})`);
  }
  console.log("Backup done.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

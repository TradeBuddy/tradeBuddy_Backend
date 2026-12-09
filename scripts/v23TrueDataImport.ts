/**
 * V2.3 DATA-01/02/03/05 - TrueData historical import + data coverage report. Research tooling; writes files only
 * (no DB writes, no schema change).
 *
 *   npx tsx --env-file=.env scripts/v23TrueDataImport.ts
 *
 * Import: TRUEDATA_DIR (default storage/truedata/incoming) must hold the vendor CSVs plus contracts.json mapping each
 * file name to its historical contract metadata (exchange, segment, underlying, expiry, strike, optionType, lotSize,
 * tickSize, listedOn). A file without metadata is NOT imported - contract details are never inferred from today's
 * instrument master. Output: storage/datasets/truedata/<datasetVersion>/ (normalised JSONL per contract, provenance.json)
 * and a resumable checkpoint. With no files the status is DATA_BLOCKED.
 *
 * Coverage (DATA-05): every instrument x interval in the Candle table vs the exchange calendar, written to
 * storage/v23/coverage-report.json. Existing data is reported as it is; nothing is trimmed.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/config/database.js";
import { isTradingDay } from "../src/services/exchangeCalendar.js";
import {
  DATA_SOURCE,
  TRUEDATA_PARSER_VERSION,
  barsPerSession,
  contractKey,
  coverageFromDays,
  datasetVersion,
  parseTrueDataCsv,
  pendingFiles,
  sha256,
  validateContract,
  type Checkpoint,
  type ContractMeta,
} from "../src/services/historicalImport/trueDataImport.js";

const ROOT = process.cwd();
const IN_DIR = process.env.TRUEDATA_DIR ?? join(ROOT, "storage/truedata/incoming");
const OUT_ROOT = join(ROOT, "storage/datasets/truedata");
const V23 = join(ROOT, "storage/v23");
mkdirSync(V23, { recursive: true });

function runImport() {
  const files = existsSync(IN_DIR) ? readdirSync(IN_DIR).filter((f) => f.toLowerCase().endsWith(".csv")) : [];
  if (files.length === 0) {
    const status = { status: "DATA_BLOCKED", checkedAt: new Date().toISOString(), inputDir: IN_DIR, parserVersion: TRUEDATA_PARSER_VERSION, reason: "No TrueData CSV files have been received. Import infrastructure is ready; actual-contract-price research cannot run." };
    writeFileSync(join(V23, "truedata-import-status.json"), JSON.stringify(status, null, 2));
    console.log(status.status, "-", status.reason);
    return;
  }
  const metaPath = join(IN_DIR, "contracts.json");
  const metas: Record<string, ContractMeta> = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
  const hashed = files.map((file) => {
    const text = readFileSync(join(IN_DIR, file), "utf8");
    return { file, text, hash: sha256(text) };
  });
  const version = datasetVersion(hashed.map((f) => f.hash));
  const outDir = join(OUT_ROOT, version);
  mkdirSync(outDir, { recursive: true });
  const cpPath = join(OUT_ROOT, "checkpoint.json");
  const checkpoint: Checkpoint = existsSync(cpPath) ? JSON.parse(readFileSync(cpPath, "utf8")) : { datasetVersion: null, processed: {} };
  const todo = pendingFiles(hashed, checkpoint);
  const results: unknown[] = [];
  const skippedNoMeta: string[] = [];
  for (const f of todo) {
    const meta = metas[f.file];
    if (!meta) {
      skippedNoMeta.push(f.file);
      continue;
    }
    const imported = validateContract(meta, parseTrueDataCsv(f.text));
    const key = contractKey(meta).replace(/[:/]/g, "_");
    writeFileSync(join(outDir, `${key}.jsonl`), imported.bars.map((b) => JSON.stringify(b)).join("\n"));
    checkpoint.processed[f.hash] = { file: f.file, contract: imported.contract, at: new Date().toISOString(), accepted: imported.reconciliation.accepted };
    results.push({ file: f.file, hash: f.hash, contract: imported.contract, reconciliation: imported.reconciliation, blockingIssues: imported.issues.filter((i) => i.severity === "BLOCK").length, warnings: imported.issues.filter((i) => i.severity === "WARN").length, issues: imported.issues.slice(0, 200) });
  }
  checkpoint.datasetVersion = version;
  writeFileSync(cpPath, JSON.stringify(checkpoint, null, 2));
  const provenance = { source: DATA_SOURCE, datasetVersion: version, parserVersion: TRUEDATA_PARSER_VERSION, importedAt: new Date().toISOString(), inputDir: IN_DIR, files: hashed.map((f) => ({ file: f.file, sha256: f.hash })), skippedNoMetadata: skippedNoMeta, results, note: "Traded prices only - TrueData historical bid/ask is unavailable; execution costs are research scenarios." };
  writeFileSync(join(outDir, "provenance.json"), JSON.stringify(provenance, null, 2));
  writeFileSync(join(V23, "truedata-import-status.json"), JSON.stringify({ status: skippedNoMeta.length === files.length ? "DATA_BLOCKED" : "IMPORTED", datasetVersion: version, files: files.length, imported: results.length, skippedNoMetadata: skippedNoMeta.length }, null, 2));
  console.log("Imported", results.length, "files into", outDir);
}

async function runCoverage() {
  const rows = await prisma.$queryRaw<Array<{ instrumentId: string; interval: string; d: Date; n: bigint }>>`
    SELECT "instrumentId", "interval", date("timestamp" AT TIME ZONE 'Asia/Kolkata') AS d, count(*) AS n
    FROM "Candle" GROUP BY 1, 2, 3`;
  const instruments = new Map((await prisma.instrument.findMany({ select: { id: true, symbol: true } })).map((i) => [i.id, i.symbol]));
  const groups = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const key = `${r.instrumentId}|${r.interval}`;
    const days = groups.get(key) ?? new Map<string, number>();
    days.set(new Date(r.d).toISOString().slice(0, 10), Number(r.n));
    groups.set(key, days);
  }
  const report = [];
  for (const [key, days] of groups) {
    const [instrumentId, interval] = key.split("|");
    const perSession = barsPerSession(interval);
    if (perSession === null) continue;
    report.push(coverageFromDays(instruments.get(instrumentId) ?? instrumentId, interval, days, perSession, isTradingDay));
  }
  report.sort((a, b) => a.instrument.localeCompare(b.instrument) || a.timeframe.localeCompare(b.timeframe));
  const summary = {
    generatedAt: new Date().toISOString(),
    source: "Candle table (Upstox history + live sync) - NOT TrueData",
    note: "Expected bars = exchange trading days between the first and last stored bar x bars per regular session. Coverage before the first stored bar is not counted - short history shows up as a late 'earliest'.",
    instruments: new Set(report.map((r) => r.instrument)).size,
    rows: report.map((r) => ({ ...r, missingPeriods: r.missingPeriods.slice(0, 50), missingPeriodCount: r.missingPeriods.length })),
  };
  writeFileSync(join(V23, "coverage-report.json"), JSON.stringify(summary, null, 2));
  console.log("Coverage rows:", report.length, "instruments:", summary.instruments);
}

runImport();
await runCoverage();
await prisma.$disconnect();

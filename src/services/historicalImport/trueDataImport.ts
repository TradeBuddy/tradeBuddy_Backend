import { createHash } from "node:crypto";
import { checkCandles, type DqCandle, type DqIssue } from "../dataQuality.js";

/**
 * TrueData historical import - parsing, validation, versioning and provenance (V2.3 DATA-01 / 02 / 03 / 05; added
 * 2026-12-09). Pure apart from the hashing; the script scripts/v23TrueDataImport.ts does the file I/O.
 *
 * Rules: nothing is fabricated or repaired. Missing candles and OI stay missing and are reported. Duplicate rows that
 * agree are dropped and counted; duplicates that disagree are BLOCK issues. Timestamps without an offset are exchange
 * time (IST, +05:30) and are normalised to epoch ms. A bar is accepted for a contract only between its listing date
 * (when known) and its expiry: a contract must have existed at the historical decision time, and today's instrument
 * master is never used to invent historical availability. TrueData historical bid/ask is not available, so these
 * datasets carry traded prices only - execution costs are research scenarios (executionModel SLIPPAGE_SCENARIOS),
 * never synthetic quotes.
 */

export const TRUEDATA_PARSER_VERSION = "td-parse-1.0.0";
export const DATA_SOURCE = "TRUEDATA" as const;

export interface ContractMeta {
  exchange: "NSE" | "BSE";
  segment: "FUT" | "OPT";
  underlying: string;
  /** YYYY-MM-DD. */
  expiry: string;
  strike?: number | null;
  optionType?: "CE" | "PE" | null;
  /** Historical lot size / tick size from the historical contract master (not today's). */
  lotSize: number | null;
  tickSize: number | null;
  /** First trading date when known (historical contract master). */
  listedOn?: string | null;
  /** Vendor symbol / file name. */
  vendorSymbol: string;
}

export const contractKey = (m: ContractMeta) => [m.exchange, m.segment, m.underlying.toUpperCase(), m.expiry, m.segment === "OPT" ? `${m.strike}${m.optionType}` : "FUT"].join(":");

export interface ParsedBar extends DqCandle {
  v: number | null;
  oi: number | null;
}

export interface ParseResult {
  bars: ParsedBar[];
  rowsRead: number;
  rejected: Array<{ line: number; reason: string }>;
}

const HEADER_ALIASES: Record<string, string[]> = {
  timestamp: ["timestamp", "datetime", "date_time", "time_stamp", "ts"],
  date: ["date"],
  time: ["time"],
  open: ["open", "o"],
  high: ["high", "h"],
  low: ["low", "l"],
  close: ["close", "c", "ltp"],
  volume: ["volume", "vol", "v"],
  oi: ["oi", "open_interest", "openinterest"],
};

/** Exchange-time timestamp -> epoch ms. Accepts ISO with an offset, or "YYYY-MM-DD HH:mm[:ss]" / "DD-MM-YYYY HH:mm" as IST. */
export function parseExchangeTime(raw: string): number | null {
  const s = raw.trim().replace(/^"|"$/g, "");
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    const d = s.match(/^(\d{2})-(\d{2})-(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (d) m = [d[0], d[3], d[2], d[1], d[4], d[5], d[6]] as RegExpMatchArray;
  }
  if (!m) return null;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}+05:30`);
  return Number.isFinite(t) ? t : null;
}

/** Parse one vendor CSV. Unparseable rows are rejected with their line number - never guessed. */
export function parseTrueDataCsv(text: string): ParseResult {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) return { bars: [], rowsRead: 0, rejected: [] };
  const header = lines[0].split(",").map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ""));
  const col = (name: string) => header.findIndex((h) => HEADER_ALIASES[name].includes(h));
  const idx = { timestamp: col("timestamp"), date: col("date"), time: col("time"), open: col("open"), high: col("high"), low: col("low"), close: col("close"), volume: col("volume"), oi: col("oi") };
  if ((idx.timestamp < 0 && (idx.date < 0 || idx.time < 0)) || idx.open < 0 || idx.high < 0 || idx.low < 0 || idx.close < 0) {
    return { bars: [], rowsRead: lines.length - 1, rejected: [{ line: 1, reason: `unrecognised header: ${header.join(",")}` }] };
  }
  const bars: ParsedBar[] = [];
  const rejected: ParseResult["rejected"] = [];
  const num = (x: string | undefined) => {
    if (x === undefined || x.trim() === "") return null;
    const n = Number(x.trim().replace(/^"|"$/g, ""));
    return Number.isFinite(n) ? n : NaN;
  };
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(",");
    const t = idx.timestamp >= 0 ? parseExchangeTime(cells[idx.timestamp] ?? "") : parseExchangeTime(`${cells[idx.date]} ${cells[idx.time]}`);
    if (t === null) {
      rejected.push({ line: i + 1, reason: "unparseable timestamp" });
      continue;
    }
    const [o, h, l, c] = [num(cells[idx.open]), num(cells[idx.high]), num(cells[idx.low]), num(cells[idx.close])];
    if ([o, h, l, c].some((x) => x === null || Number.isNaN(x))) {
      rejected.push({ line: i + 1, reason: "missing or non-numeric OHLC" });
      continue;
    }
    const v = idx.volume >= 0 ? num(cells[idx.volume]) : null;
    const oi = idx.oi >= 0 ? num(cells[idx.oi]) : null;
    bars.push({ t, o: o as number, h: h as number, l: l as number, c: c as number, v: v === null || Number.isNaN(v) ? null : v, oi: oi === null || Number.isNaN(oi) ? null : oi });
  }
  return { bars, rowsRead: lines.length - 1, rejected };
}

export interface ContractImport {
  contract: string;
  meta: ContractMeta;
  bars: ParsedBar[];
  issues: DqIssue[];
  reconciliation: { rowsRead: number; rejected: number; duplicatesDropped: number; conflictingDuplicates: number; conflictRowsExcluded: number; outsideContractLife: number; accepted: number; balanced: boolean };
}

const istDate = (t: number) => new Date(t + 19_800_000).toISOString().slice(0, 10);

/** Dedupe, order, check the contract's life and run the DQ checks for one contract's parsed rows. Pure. */
export function validateContract(meta: ContractMeta, parsed: ParseResult, intervalMinutes = 1): ContractImport {
  const sorted = [...parsed.bars].sort((a, b) => a.t - b.t);
  const byTime = new Map<number, ParsedBar[]>();
  for (const bar of sorted) byTime.set(bar.t, [...(byTime.get(bar.t) ?? []), bar]);
  const kept: ParsedBar[] = [];
  let duplicatesDropped = 0;
  let conflictingDuplicates = 0;
  let conflictRowsExcluded = 0;
  const conflictIssues: DqIssue[] = [];
  const same = (a: ParsedBar, b: ParsedBar) => a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v && a.oi === b.oi;
  for (const [t, rows] of byTime) {
    if (rows.every((r) => same(r, rows[0]))) {
      kept.push(rows[0]);
      duplicatesDropped += rows.length - 1;
    } else {
      // Different rows for one timestamp: none is trusted - the vendor must resolve it.
      conflictingDuplicates++;
      conflictRowsExcluded += rows.length;
      conflictIssues.push({ code: "DUPLICATE_BAR", severity: "BLOCK", at: t, detail: `${rows.length} different rows for one timestamp - excluded` });
    }
  }
  const inLife = kept.filter((b) => istDate(b.t) <= meta.expiry && (!meta.listedOn || istDate(b.t) >= meta.listedOn));
  const outsideContractLife = kept.length - inLife.length;
  const key = contractKey(meta);
  const issues = [
    ...conflictIssues,
    ...checkCandles(inLife.map((b) => ({ ...b, instrumentKey: key })), { intervalMinutes, requireOi: true }),
  ];
  if (outsideContractLife > 0) issues.push({ code: "OUTSIDE_SESSION", severity: "BLOCK", at: null, detail: `${outsideContractLife} bar(s) outside the contract's life (${meta.listedOn ?? "?"} .. ${meta.expiry}) were excluded` });
  if (meta.lotSize === null) issues.push({ code: "MISSING_OI", severity: "WARN", at: null, detail: "historical lot size unknown - P&L cannot be sized from this contract" });
  const accepted = inLife.length;
  // Every row read is accounted for exactly once.
  const balanced = parsed.rowsRead === parsed.rejected.length + duplicatesDropped + conflictRowsExcluded + outsideContractLife + accepted;
  return {
    contract: key,
    meta,
    bars: inLife,
    issues,
    reconciliation: { rowsRead: parsed.rowsRead, rejected: parsed.rejected.length, duplicatesDropped, conflictingDuplicates, conflictRowsExcluded, outsideContractLife, accepted, balanced },
  };
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Dataset version: hash of the parser version and the sorted file hashes - same inputs, same version. Pure. */
export function datasetVersion(fileHashes: string[]): string {
  return `td-${sha256([TRUEDATA_PARSER_VERSION, ...[...fileHashes].sort()].join("|")).slice(0, 16)}`;
}

export interface Checkpoint {
  datasetVersion: string | null;
  processed: Record<string, { file: string; contract: string; at: string; accepted: number }>;
}

/** Files whose content hash is already in the checkpoint are skipped (resumable batch import). Pure. */
export function pendingFiles<T extends { hash: string }>(files: T[], checkpoint: Checkpoint): T[] {
  return files.filter((f) => !checkpoint.processed[f.hash]);
}

export interface CoverageRow {
  instrument: string;
  timeframe: string;
  earliest: string | null;
  latest: string | null;
  expected: number;
  available: number;
  coveragePct: number;
  missingPeriods: string[];
}

/**
 * Coverage of one instrument/timeframe: expected bars = trading days in [earliest, latest] x bars per session.
 * `isTradingDay` comes from the exchange calendar. Missing periods are whole trading days with no bars (ranges).
 */
export function coverageRow(instrument: string, timeframe: string, barTimes: number[], barsPerSession: number, isTradingDay: (date: string) => boolean): CoverageRow {
  const days = new Map<string, number>();
  for (const t of barTimes) days.set(istDate(t), (days.get(istDate(t)) ?? 0) + 1);
  return coverageFromDays(instrument, timeframe, days, barsPerSession, isTradingDay);
}

/** Same, from bar counts per IST date (e.g. a GROUP BY over the Candle table). Pure. */
export function coverageFromDays(instrument: string, timeframe: string, days: Map<string, number>, barsPerSession: number, isTradingDay: (date: string) => boolean): CoverageRow {
  if (days.size === 0) return { instrument, timeframe, earliest: null, latest: null, expected: 0, available: 0, coveragePct: 0, missingPeriods: [] };
  const sortedDays = [...days.keys()].sort();
  const earliest = sortedDays[0];
  const latest = sortedDays[sortedDays.length - 1];
  let expected = 0;
  let available = 0;
  const missing: string[] = [];
  let runStart: string | null = null;
  let prevMissing: string | null = null;
  for (let d = new Date(`${earliest}T00:00:00Z`); d.toISOString().slice(0, 10) <= latest; d = new Date(d.getTime() + 86_400_000)) {
    const date = d.toISOString().slice(0, 10);
    if (!isTradingDay(date)) continue;
    expected += barsPerSession;
    available += Math.min(days.get(date) ?? 0, barsPerSession);
    if (!days.has(date)) {
      if (!runStart) runStart = date;
      prevMissing = date;
    } else if (runStart) {
      missing.push(runStart === prevMissing ? runStart : `${runStart}..${prevMissing}`);
      runStart = null;
    }
  }
  if (runStart) missing.push(runStart === prevMissing ? runStart : `${runStart}..${prevMissing}`);
  return { instrument, timeframe, earliest, latest, expected, available, coveragePct: expected ? Math.round((available / expected) * 1000) / 10 : 0, missingPeriods: missing };
}

/** Bars in one regular NSE session (09:15-15:30, 375 minutes) per timeframe; daily = 1. */
export function barsPerSession(interval: string): number | null {
  const m: Record<string, number> = { "1minute": 375, "3minute": 125, "5minute": 75, "15minute": 25, "30minute": 13, "60minute": 7, day: 1, "1day": 1 };
  return m[interval] ?? null;
}

/**
 * Central data-quality checks (Rulebook V2 section 4; added 2026-12-09). Pure: callers pass candles / quotes, get a
 * list of issues back. Nothing is repaired or filled in - a missing value stays missing and is reported.
 *
 * Candle checks: missing bars inside a session, duplicate timestamps, out-of-order or off-grid timestamps, bars outside
 * the session, invalid OHLC (high < max(open, close), low > min(open, close), non-positive prices), negative volume,
 * missing OI (derivatives), OI jumps across a contract change, insufficient indicator warm-up, and an unclosed last bar.
 * Quote checks: stale quote, missing / invalid / crossed bid-ask, excessive spread.
 */

export interface DqCandle {
  /** Bar OPEN time, epoch ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number | null;
  oi?: number | null;
  /** Contract the bar belongs to (derivatives) - OI is never compared across contracts. */
  instrumentKey?: string | null;
}

export type DqIssueCode =
  | "MISSING_BARS" | "DUPLICATE_BAR" | "OUT_OF_ORDER" | "OFF_GRID_TIMESTAMP" | "OUTSIDE_SESSION" | "INVALID_OHLC" | "NON_POSITIVE_PRICE"
  | "NEGATIVE_VOLUME" | "MISSING_OI" | "CONTRACT_CHANGE" | "INSUFFICIENT_WARMUP" | "UNCLOSED_BAR"
  | "STALE_QUOTE" | "MISSING_BID_ASK" | "CROSSED_BOOK" | "WIDE_SPREAD";

export interface DqIssue { code: DqIssueCode; severity: "BLOCK" | "WARN"; at: number | null; detail: string }

export interface CandleCheckOptions {
  intervalMinutes: number;
  /** IST session in minutes after midnight (NSE F&O 09:15-15:30). */
  sessionStart?: number;
  sessionEnd?: number;
  /** Bars needed before the first usable signal (e.g. 200 for SMA200). */
  warmupBars?: number;
  /** Derivatives: OI is expected on every bar. */
  requireOi?: boolean;
  /** "Now" - a bar whose close time is after it is still forming and must not feed a signal. */
  now?: number;
}

const IST_MS = 19_800_000;
const istMinutes = (t: number) => { const d = new Date(t + IST_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const istDay = (t: number) => new Date(t + IST_MS).toISOString().slice(0, 10);

export function checkCandles(bars: DqCandle[], opts: CandleCheckOptions): DqIssue[] {
  const issues: DqIssue[] = [];
  const step = opts.intervalMinutes * 60_000;
  const start = opts.sessionStart ?? 9 * 60 + 15, end = opts.sessionEnd ?? 15 * 60 + 30;
  const intraday = opts.intervalMinutes < 375;
  const add = (code: DqIssueCode, severity: DqIssue["severity"], at: number | null, detail: string) => issues.push({ code, severity, at, detail });

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], prev = bars[i - 1];
    if (![b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0)) add("NON_POSITIVE_PRICE", "BLOCK", b.t, "a price is missing, zero or negative");
    else if (b.h < Math.max(b.o, b.c) || b.l > Math.min(b.o, b.c) || b.h < b.l) add("INVALID_OHLC", "BLOCK", b.t, `O ${b.o} H ${b.h} L ${b.l} C ${b.c}`);
    if (b.v != null && b.v < 0) add("NEGATIVE_VOLUME", "BLOCK", b.t, `volume ${b.v}`);
    if (opts.requireOi && (b.oi == null || !Number.isFinite(b.oi))) add("MISSING_OI", "WARN", b.t, "no open interest on this bar");
    if (intraday) {
      const m = istMinutes(b.t);
      if (m < start || m + opts.intervalMinutes > end) add("OUTSIDE_SESSION", "WARN", b.t, `bar at ${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")} IST is outside the session`);
      else if ((m - start) % opts.intervalMinutes !== 0) add("OFF_GRID_TIMESTAMP", "WARN", b.t, "bar does not start on the session grid");
    }
    if (prev) {
      if (b.t === prev.t) add("DUPLICATE_BAR", "BLOCK", b.t, "two bars share this timestamp");
      else if (b.t < prev.t) add("OUT_OF_ORDER", "BLOCK", b.t, "bar is earlier than the one before it");
      else if (intraday && istDay(b.t) === istDay(prev.t) && b.t - prev.t > step) add("MISSING_BARS", "WARN", prev.t + step, `${Math.round((b.t - prev.t) / step) - 1} bar(s) missing`);
      if (prev.instrumentKey && b.instrumentKey && prev.instrumentKey !== b.instrumentKey) add("CONTRACT_CHANGE", "WARN", b.t, `contract changed ${prev.instrumentKey} -> ${b.instrumentKey}: do not compare OI or price change across it`);
    }
  }
  if (opts.warmupBars && bars.length < opts.warmupBars) add("INSUFFICIENT_WARMUP", "BLOCK", null, `${bars.length} bars, indicators need ${opts.warmupBars}`);
  const last = bars[bars.length - 1];
  if (last && opts.now !== undefined && last.t + step > opts.now) add("UNCLOSED_BAR", "BLOCK", last.t, "the last bar is still forming - signals use closed bars only");
  return issues;
}

/** Bars safe for a signal at `now`: closed bars only (bar open + interval <= now). Never a future bar. Pure. */
export function closedBarsAt<T extends { t: number }>(bars: T[], now: number, intervalMinutes: number): T[] {
  const step = intervalMinutes * 60_000;
  return bars.filter((b) => b.t + step <= now);
}

export interface DqQuote { bid: number | null; ask: number | null; ltp?: number | null; quotedAt: number | null }

export function checkQuote(q: DqQuote, now: number, opts: { maxAgeMs?: number; maxSpreadPct?: number } = {}): DqIssue[] {
  const issues: DqIssue[] = [];
  const maxAge = opts.maxAgeMs ?? 60_000, maxSpread = opts.maxSpreadPct ?? 2;
  if (q.quotedAt == null || now - q.quotedAt > maxAge) issues.push({ code: "STALE_QUOTE", severity: "BLOCK", at: q.quotedAt, detail: q.quotedAt == null ? "no quote time" : `quote is ${Math.round((now - q.quotedAt) / 1000)} s old (max ${maxAge / 1000} s)` });
  if (!(q.bid != null && q.bid > 0 && q.ask != null && q.ask > 0)) issues.push({ code: "MISSING_BID_ASK", severity: "BLOCK", at: q.quotedAt, detail: "no executable bid and ask" });
  else if (q.bid > q.ask) issues.push({ code: "CROSSED_BOOK", severity: "BLOCK", at: q.quotedAt, detail: `bid ${q.bid} above ask ${q.ask}` });
  else {
    const spreadPct = ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 100;
    if (spreadPct > maxSpread) issues.push({ code: "WIDE_SPREAD", severity: "BLOCK", at: q.quotedAt, detail: `spread ${spreadPct.toFixed(2)}% (max ${maxSpread}%)` });
  }
  return issues;
}

/** Share of required inputs present, 0..100. `required` names the inputs a strategy cannot do without. Pure. */
export function coveragePct(inputs: Record<string, unknown>, required?: string[]): { coverage: number; missing: string[]; mandatoryMissing: string[] } {
  const keys = Object.keys(inputs);
  const present = (k: string) => inputs[k] !== null && inputs[k] !== undefined && !(typeof inputs[k] === "number" && !Number.isFinite(inputs[k] as number));
  const missing = keys.filter((k) => !present(k));
  return { coverage: keys.length ? Math.round(((keys.length - missing.length) / keys.length) * 1000) / 10 : 0, missing, mandatoryMissing: (required ?? []).filter((k) => !present(k)) };
}

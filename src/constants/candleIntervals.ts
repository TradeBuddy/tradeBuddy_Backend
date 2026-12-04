/**
 * Canonical candle intervals TradeBuddy supports, mapped to the {unit,
 * interval} path segments Upstox's V3 candle API expects
 * (`/v3/historical-candle/{instrument_key}/{unit}/{interval}/...`).
 *
 * `chunkDays` is NOT just a "keep responses small" convenience - Upstox's
 * V3 API hard-rejects a request that spans too long a range for a given
 * granularity (400 `UDAPI1148 "Invalid date range"`). Verified empirically
 * against the real API (2026-09-11): 30-minute and 1-hour reliably handle
 * 90 days (fail at 180; a full 90-day backfill across 54 real instruments
 * ran with zero failures). 1/5/15-minute are messier - a clean 30-day
 * span usually works, but some specific 29-30 day windows crossing a
 * short month (e.g. 2025-02-08..2025-03-09) still got rejected while the
 * *same length* window one day narrower succeeded, and a *longer* window
 * elsewhere succeeded too - this isn't a clean day-count ceiling, it looks
 * like an internal Upstox partitioning quirk around month boundaries, not
 * something fixable by finding the "exact" number. 25 days leaves real
 * margin under every case observed so far. Do not raise these without
 * re-verifying against the live API - a wrong value doesn't error loudly,
 * it just silently drops part of the backfill (only chunks that happen to
 * land clear of whatever the real constraint is will succeed).
 */
export interface CandleIntervalConfig {
  unit: "minutes" | "hours" | "days" | "weeks" | "months";
  value: string;
  chunkDays: number;
  /** Whether the intraday (still-forming, current-day) endpoint applies to this interval. */
  supportsIntraday: boolean;
}

export const CANDLE_INTERVALS = {
  "1minute": { unit: "minutes", value: "1", chunkDays: 25, supportsIntraday: true },
  "3minute": { unit: "minutes", value: "3", chunkDays: 25, supportsIntraday: true },
  "5minute": { unit: "minutes", value: "5", chunkDays: 25, supportsIntraday: true },
  "15minute": { unit: "minutes", value: "15", chunkDays: 25, supportsIntraday: true },
  "30minute": { unit: "minutes", value: "30", chunkDays: 90, supportsIntraday: true },
  "1hour": { unit: "hours", value: "1", chunkDays: 90, supportsIntraday: true },
  day: { unit: "days", value: "1", chunkDays: 365, supportsIntraday: true },
  week: { unit: "weeks", value: "1", chunkDays: 730, supportsIntraday: false },
  month: { unit: "months", value: "1", chunkDays: 730, supportsIntraday: false },
} as const satisfies Record<string, CandleIntervalConfig>;

export type CandleInterval = keyof typeof CANDLE_INTERVALS;

export function isCandleInterval(value: string): value is CandleInterval {
  return Object.prototype.hasOwnProperty.call(CANDLE_INTERVALS, value);
}

/** Accepts canonical interval names, plus a bare number as shorthand for "{n}minute" (e.g. "5" -> "5minute"). */
export function normalizeCandleInterval(raw: string): CandleInterval | null {
  if (isCandleInterval(raw)) {
    return raw;
  }

  if (/^\d+$/.test(raw)) {
    const alias = `${raw}minute`;
    if (isCandleInterval(alias)) {
      return alias;
    }
  }

  return null;
}

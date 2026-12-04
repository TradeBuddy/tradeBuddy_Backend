import type { Bar } from "../types/futures.types.js";

/**
 * Context filters validated as a pair in the 30 Nov 2026 research (Swing SELL: B04 + B09v, chosen on Jan-Jul, confirmed
 * on Aug-Nov): no high / medium-impact economic event inside the first holding window, and India VIX not up more than
 * a set % over 5 sessions. Pure helpers shared by the live radar and the replay so both apply exactly the same rule.
 */

export interface CalendarEvent { t: number; name: string; markets: string[] }

/** The first high / medium-impact event affecting `underlying` in (t, t + hours], or null. Events must be sorted by t. */
export function eventAhead(events: CalendarEvent[], underlying: string, t: number, hours: number): CalendarEvent | null {
  const end = t + hours * 3_600_000;
  for (const e of events) {
    if (e.t <= t) continue;
    if (e.t > end) break;
    if (e.markets.length === 0 || e.markets.includes("MARKET") || e.markets.includes(underlying)) return e;
  }
  return null;
}

/** India VIX % change over the last 5 CLOSED daily bars (null without 6 bars). */
export function vixChange5d(closedDaily: Bar[]): number | null {
  const n = closedDaily.length;
  if (n < 6) return null;
  const a = closedDaily[n - 6].close, b = closedDaily[n - 1].close;
  return a > 0 ? ((b - a) / a) * 100 : null;
}

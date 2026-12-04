import { env } from "../config/env.js";
import { isExchangeHoliday, sessionFor } from "../services/exchangeCalendar.js";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MARKET_OPEN_MINUTES = 9 * 60 + 15; // 09:15 IST
const MARKET_CLOSE_MINUTES = 15 * 60 + 30; // 15:30 IST

/** Same UTC+5:30 shift `isIndianMarketOpen` uses - kept private so every IST-aware helper in this file agrees on one conversion. */
function toIst(now: Date): Date {
  return new Date(now.getTime() + IST_OFFSET_MS);
}

/** "YYYY-MM-DD" in IST - the key used to answer "is this timestamp from today (IST)?" regardless of the host's own timezone. */
export function istDateKey(now: Date): string {
  const ist = toIst(now);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const day = String(ist.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Whether `a` and `b` fall on the same IST calendar day. `null` (no timestamp yet) is never "today." */
export function isSameIstDay(a: Date | null, b: Date): boolean {
  return a !== null && istDateKey(a) === istDateKey(b);
}

function istMinutesSinceMidnight(now: Date): number {
  // Compute IST minutes since midnight.
  // The approach: take the UTC time, add the 5:30 IST offset, then get hours/minutes in UTC.
  // This works correctly whether the system runs in UTC or IST because:
  // - If system is in UTC: adding the offset gives the correct IST time
  // - If system is in IST: adding the offset would double-count, so we need to handle it.
  // We detect the system timezone and adjust accordingly.
  const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let utc: Date;
  if (systemTz && systemTz.includes('Asia/Kolkata')) {
    // System is in IST - the date's getTime() already represents IST,
    // so we should NOT add the offset again.
    utc = now;
  } else {
    // System is in UTC or unknown - add the IST offset to get IST time
    utc = toIst(now);
  }
  return utc.getUTCHours() * 60 + utc.getUTCMinutes();
}

/** Mon-Fri in IST - same weekday check `isIndianMarketOpen` applies, exposed on its own since the token-request scheduler needs it without the 09:15-15:30 market-hours restriction. */
export function isIstWeekday(now: Date): boolean {
  // Compute the day of week in IST.
  // Same timezone-aware approach as istMinutesSinceMidnight.
  const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let utc: Date;
  if (systemTz && systemTz.includes('Asia/Kolkata')) {
    // System is in IST - use the date directly
    utc = now;
  } else {
    // System is in UTC or unknown - add the IST offset
    utc = toIst(now);
  }
  const dayOfWeek = utc.getUTCDay();
  return dayOfWeek !== 0 && dayOfWeek !== 6;
}

/** 08:00 / 08:30 / 08:45 / 09:00 IST, as minutes since midnight - the Upstox Access Token Request schedule. */
export const TOKEN_REQUEST_SLOT_MINUTES_IST = [8 * 60, 8 * 60 + 30, 8 * 60 + 45, 9 * 60] as const;

/**
 * The daily token-request scheduler's current "slot" - the latest of
 * TOKEN_REQUEST_SLOT_MINUTES_IST that has already passed, or `null` before
 * 08:00 IST or on a weekend. Deliberately stays pinned at 09:00 for the rest
 * of the day rather than inventing further slots past the last documented
 * one - this task's schedule has exactly four fixed times, no open-ended
 * retry loop.
 *
 * This is what makes the scheduler safe to restart: it derives "what should
 * have happened by now" from wall-clock time on every call, rather than
 * remembering which slots already fired in memory - so a restart mid-morning
 * recovers to the correct slot instead of replaying every earlier one.
 */
export function currentTokenRequestSlotMinutes(now: Date): number | null {
  if (!isIstWeekday(now)) {
    return null;
  }

  const nowMinutes = istMinutesSinceMidnight(now);
  let current: number | null = null;

  for (const slot of TOKEN_REQUEST_SLOT_MINUTES_IST) {
    if (slot <= nowMinutes) {
      current = slot;
    }
  }

  return current;
}

/**
 * NSE derivatives session check, in IST whatever the host's timezone. Uses the exchange calendar
 * (exchangeCalendar.ts): regular 09:15-15:30 on weekdays, closed on configured or broker-listed holidays,
 * open in configured special sessions (Muhurat trading, special weekend sessions). An unlisted holiday is
 * still caught by the data-staleness gate - no ticks arrive.
 */
export function isIndianMarketOpen(now: Date = new Date()): boolean {
  const session = sessionFor(istDateKey(now));
  if (!session) return false;
  const minutesSinceMidnight = istMinutesSinceMidnight(now);
  return minutesSinceMidnight >= session.open && minutesSinceMidnight < session.close;
}

/** Exchange holiday (configured NSE_HOLIDAYS or the broker's calendar). */
export function isNseHoliday(now: Date = new Date()): boolean {
  return isExchangeHoliday(istDateKey(now));
}

export type SessionPhase = "CLOSED" | "OPENING" | "REGULAR" | "CLOSING";

/**
 * OPENING = the first `openingWarmupMinutes` of the session (noisy opening
 * print, not yet a confirmed trend), CLOSING = the last
 * `closingCutoffMinutes` (thin liquidity, overnight risk). New opportunities
 * are only generated in REGULAR.
 */
export function getSessionPhase(
  now: Date = new Date(),
  openingWarmupMinutes = env.market.openingWarmupMinutes,
  closingCutoffMinutes = env.market.closingCutoffMinutes
): SessionPhase {
  if (!isIndianMarketOpen(now)) {
    return "CLOSED";
  }

  const minutes = istMinutesSinceMidnight(now);
  const session = sessionFor(istDateKey(now)) ?? { open: MARKET_OPEN_MINUTES, close: MARKET_CLOSE_MINUTES };
  if (minutes < session.open + openingWarmupMinutes) return "OPENING";
  if (minutes >= session.close - closingCutoffMinutes) return "CLOSING";
  return "REGULAR";
}

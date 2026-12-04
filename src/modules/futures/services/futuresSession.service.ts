import { istDateKey } from "../../../utils/marketHours.js";
import { isExchangeHoliday, sessionFor, specialSessionOn } from "../../../services/exchangeCalendar.js";

/**
 * Market Session Engine + Market Data status (spec §5). Session and data are independent: a closed market is not a
 * feed failure, and an open market with old prices is. Everything comes from the exchange calendar (configured
 * NSE_HOLIDAYS / special sessions + the broker's calendar) in IST - nothing hardcoded per day.
 */

export type SessionStatus = "PRE_OPEN" | "MARKET_OPEN" | "SESSION_ENDING" | "MARKET_CLOSED" | "MARKET_HOLIDAY" | "SPECIAL_SESSION";
export type DataStatus = "LIVE" | "FRESH" | "STALE" | "INCOMPLETE" | "HISTORICAL_ONLY" | "FEED_DISCONNECTED" | "INSUFFICIENT_HISTORY" | "UNAVAILABLE";

const IST_MS = 19_800_000;
const PRE_OPEN_MINUTES = 15; // NSE equity / F&O pre-open runs in the 15 minutes before the regular open
const minutesOfDay = (now: number) => Math.floor(((now + IST_MS) % 86_400_000) / 60_000);

export interface SessionInfo {
  status: SessionStatus;
  date: string;
  /** Session open / close today (IST minutes), null when there's no session today. */
  open: number | null;
  close: number | null;
  special: boolean;
  /** True only while orders can trade (open, ending or a special session). */
  tradable: boolean;
  label: string;
}

export function sessionStatus(now = Date.now(), endingMinutes = 15): SessionInfo {
  const date = istDateKey(new Date(now));
  const session = sessionFor(date);
  const special = specialSessionOn(date) !== null;
  const m = minutesOfDay(now);
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (!session) {
    const holiday = day !== 0 && day !== 6 && isExchangeHoliday(date);
    return { status: holiday ? "MARKET_HOLIDAY" : "MARKET_CLOSED", date, open: null, close: null, special: false, tradable: false, label: holiday ? "Exchange holiday" : "Market closed (weekend)" };
  }
  const base = { date, open: session.open, close: session.close, special };
  if (m >= session.open && m < session.close) {
    if (special) return { ...base, status: "SPECIAL_SESSION", tradable: true, label: "Special trading session" };
    if (m >= session.close - endingMinutes) return { ...base, status: "SESSION_ENDING", tradable: true, label: `Session ending (closes ${fmt(session.close)})` };
    return { ...base, status: "MARKET_OPEN", tradable: true, label: "Market open" };
  }
  if (!special && m >= session.open - PRE_OPEN_MINUTES && m < session.open) return { ...base, status: "PRE_OPEN", tradable: false, label: `Pre-open (opens ${fmt(session.open)})` };
  return { ...base, status: "MARKET_CLOSED", tradable: false, label: m < session.open ? `Opens ${fmt(session.open)} today` : "Market closed for the day" };
}

const fmt = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")} IST`;

/**
 * One instrument's data status. Closed market + a quote from earlier = HISTORICAL_ONLY (analysis on the previous
 * session, never actionable), not STALE. Open market + an old quote = STALE (blocks new signals). A failing feed while
 * open = FEED_DISCONNECTED.
 */
export function dataStatusOf(input: { tradable: boolean; hasQuote: boolean; quoteFresh: boolean; feedFailing: boolean; historyOk: boolean; coverageOk: boolean }): DataStatus {
  if (!input.hasQuote) return "UNAVAILABLE";
  if (!input.historyOk) return "INSUFFICIENT_HISTORY";
  if (!input.tradable) return "HISTORICAL_ONLY";
  if (input.feedFailing) return "FEED_DISCONNECTED";
  if (!input.quoteFresh) return "STALE";
  if (!input.coverageOk) return "INCOMPLETE";
  return "LIVE";
}

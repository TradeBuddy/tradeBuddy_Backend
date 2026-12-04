import { env } from "../config/env.js";

/**
 * NSE F&O trading calendar: weekends, exchange holidays and special sessions (Muhurat trading, a special
 * weekend session). Two sources, merged:
 *  - configuration: NSE_HOLIDAYS ("2026-11-09,2026-12-25") and NSE_SPECIAL_SESSIONS ("2026-11-08@18:00-19:15")
 *  - the broker's exchange calendar (Upstox market holidays), loaded with `applyBrokerCalendar`.
 * Lookups are pure over that state; dates are IST calendar dates (YYYY-MM-DD), times IST minutes since midnight.
 */

export interface Session {
  open: number;
  close: number;
}

export const REGULAR_SESSION: Session = { open: 9 * 60 + 15, close: 15 * 60 + 30 };

const broker = { holidays: new Set<string>(), special: new Map<string, Session>(), loadedAt: null as number | null };

const dateList = (value: string) => value.split(",").map((d) => d.trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
const toMinutes = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** "2026-11-08@18:00-19:15,2026-03-01@09:15-15:30" -> special sessions (bad entries are ignored). */
export function parseSpecialSessions(value: string): Map<string, Session> {
  const out = new Map<string, Session>();
  for (const item of value.split(",")) {
    const m = /^\s*(\d{4}-\d{2}-\d{2})@(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\s*$/.exec(item);
    if (!m) continue;
    const open = toMinutes(m[2]);
    const close = toMinutes(m[3]);
    if (open !== null && close !== null && close > open) out.set(m[1], { open, close });
  }
  return out;
}

const configured = () => {
  const listed: unknown = env.market.nseHolidays;
  return {
    holidays: new Set(Array.isArray(listed) ? listed.map(String) : dateList(String(listed ?? ""))),
    special: parseSpecialSessions(env.market.nseSpecialSessions ?? ""),
  };
};

/** No regular F&O session that day (weekend handling is separate). */
export function isExchangeHoliday(date: string): boolean {
  return configured().holidays.has(date) || broker.holidays.has(date);
}

export function specialSessionOn(date: string): Session | null {
  return configured().special.get(date) ?? broker.special.get(date) ?? null;
}

const isWeekend = (date: string) => {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
};

/** The F&O session that day: a special session if one is set, else the regular one on a non-holiday weekday, else none. */
export function sessionFor(date: string): Session | null {
  const special = specialSessionOn(date);
  if (special) return special;
  if (isWeekend(date) || isExchangeHoliday(date)) return null;
  return REGULAR_SESSION;
}

export const isTradingDay = (date: string) => sessionFor(date) !== null;

/** The trading day before `date` (contracts expiring on a holiday move back to it). */
export function previousTradingDay(date: string): string {
  let d = new Date(`${date}T12:00:00Z`);
  for (let i = 0; i < 15; i++) {
    d = new Date(d.getTime() - 86_400_000);
    const key = d.toISOString().slice(0, 10);
    if (isTradingDay(key)) return key;
  }
  return d.toISOString().slice(0, 10);
}

export interface BrokerCalendar {
  holidays: string[];
  special: Map<string, Session>;
}

const IST_MS = 330 * 60_000;
const istParts = (ms: number) => {
  const d = new Date(ms + IST_MS);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
};

/**
 * The broker's holiday list -> F&O holidays and special sessions. Accepts Upstox's market-holidays shape
 * ({ data: [{ date, holiday_type, closed_exchanges: [...], open_exchanges: [{ exchange, start_time, end_time }] }] })
 * and ignores anything it can't read, so a format change never invents a holiday.
 */
export function parseBrokerHolidays(payload: unknown, exchange = "NFO"): BrokerCalendar {
  const rows = Array.isArray((payload as { data?: unknown })?.data) ? ((payload as { data: unknown[] }).data as Array<Record<string, unknown>>) : [];
  const holidays: string[] = [];
  const special = new Map<string, Session>();
  for (const row of rows) {
    const date = typeof row.date === "string" ? row.date.slice(0, 10) : null;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const closed = Array.isArray(row.closed_exchanges) ? (row.closed_exchanges as unknown[]).map(String) : [];
    const open = Array.isArray(row.open_exchanges) ? (row.open_exchanges as Array<Record<string, unknown>>) : [];
    const window = open.find((item) => String(item.exchange) === exchange);
    if (window) {
      const minutes = (value: unknown) => (typeof value === "number" ? istParts(value).minutes : typeof value === "string" ? toMinutes(value) : null);
      const start = minutes(window.start_time);
      const end = minutes(window.end_time);
      // A session on a day that is otherwise closed (weekend / holiday) - Muhurat trading.
      if (start !== null && end !== null && end > start && (closed.includes(exchange) || isWeekend(date) || row.holiday_type === "SPECIAL_TIMING")) special.set(date, { open: start, close: end });
    } else if (closed.includes(exchange)) {
      holidays.push(date);
    }
  }
  return { holidays, special };
}

export function applyBrokerCalendar(calendar: BrokerCalendar, now = Date.now()): void {
  broker.holidays = new Set(calendar.holidays);
  broker.special = new Map(calendar.special);
  broker.loadedAt = now;
}

export function calendarStatus(): { source: "CONFIG" | "CONFIG+BROKER"; brokerLoadedAt: string | null; holidays: number; specialSessions: number } {
  const c = configured();
  return {
    source: broker.loadedAt ? "CONFIG+BROKER" : "CONFIG",
    brokerLoadedAt: broker.loadedAt ? new Date(broker.loadedAt).toISOString() : null,
    holidays: new Set([...c.holidays, ...broker.holidays]).size,
    specialSessions: new Set([...c.special.keys(), ...broker.special.keys()]).size,
  };
}

/** Test hook. */
export function resetBrokerCalendar(): void {
  applyBrokerCalendar({ holidays: [], special: new Map() });
  broker.loadedAt = null;
}

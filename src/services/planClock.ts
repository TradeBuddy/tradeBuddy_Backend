import type { StrategyType } from "../models/strategy.model.js";
import { REGULAR_SESSION, isTradingDay, sessionFor } from "./exchangeCalendar.js";
import type { HoldingPeriod } from "./traderProfile.js";

/**
 * The plan's clock (§46) - pure functions shared by the exit plan (strategyGates)
 * and the lock monitor (lockedTradeRules), so both read the same time stop.
 */

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const BUTTERFLIES = new Set<StrategyType>(["BUTTERFLY", "PUT_BUTTERFLY", "IRON_BUTTERFLY"]);

/** A wall-clock IST time on the IST date of `at`, returned as a UTC ISO string. */
export function istTimeOn(at: number, hours: number, minutes: number): string {
  const ist = new Date(at + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hours, minutes) - IST_OFFSET_MS).toISOString();
}

/** NSE/BSE options expire at 15:30 IST = 10:00 UTC on the expiry date. */
const expiryClose = (expiry: string) => new Date(`${expiry.slice(0, 10)}T10:00:00.000Z`).getTime();
const istDate = (at: number) => new Date(at + IST_OFFSET_MS).toISOString().slice(0, 10);

/**
 * `at` moved to the same IST time on the nearest trading day at or before it: a time stop on a weekend or holiday
 * can't be acted on, and the first moment it can - the next session - may be expiry day itself, the risk the stop
 * exists to avoid ("the day before" a Monday expiry is the Friday). If that's not after `now`, the next trading day.
 */
function onTradingDay(at: number, now = -Infinity): number {
  let back = at;
  for (let i = 0; i < 15 && !isTradingDay(istDate(back)); i++) back -= DAY_MS;
  if (back > now) return back;
  let forward = at;
  for (let i = 0; i < 15 && !isTradingDay(istDate(forward)); i++) forward += DAY_MS;
  return forward;
}
const tradingIso = (at: number, now?: number) => new Date(onTradingDay(at, now)).toISOString();

/**
 * A butterfly's payoff only builds in the final days, so the halfway rule would cut it before it can work:
 * it is reassessed at 15:00 IST two days before expiry instead.
 */
export function butterflyTimeStop(expiry: string): number {
  return onTradingDay(Date.parse(istTimeOn(expiryClose(expiry) - 2 * DAY_MS, 15, 0)));
}

/** §46 time stop, from the moment the position is planned - shared by strategy plans and single-leg locks. */
export function planTimeStop(kind: "DEBIT" | "CREDIT", expiry: string, now: number, strategy?: StrategyType): { timeStopAt: string; timeStopRule: string } {
  const expiryAt = expiryClose(expiry);
  const daysLeft = (expiryAt - now) / DAY_MS;
  if (daysLeft <= 1.5) {
    return { timeStopAt: istTimeOn(Math.min(expiryAt, now + DAY_MS), 14, 45), timeStopRule: "Expiry-day position: close by 14:45 IST regardless of P&L - gamma risk in the final hour is not worth holding." };
  }
  if (kind === "CREDIT") {
    return { timeStopAt: tradingIso(Date.parse(istTimeOn(expiryAt - DAY_MS, 15, 0)), now), timeStopRule: "Close by 15:00 IST on the last trading day before expiry - the last day's gamma risk outweighs the remaining premium." };
  }
  if (strategy && BUTTERFLIES.has(strategy)) {
    return { timeStopAt: new Date(butterflyTimeStop(expiry)).toISOString(), timeStopRule: "Butterfly: if less than half the target has been reached by 15:00 IST two days before expiry, exit - its payoff builds only in the final days, so it is not judged at the halfway point." };
  }
  return { timeStopAt: tradingIso(Date.parse(istTimeOn(now + (expiryAt - now) / 2, 15, 0)), now), timeStopRule: "If less than half the target has been reached by the halfway point to expiry, exit and reassess - the expected move hasn't developed and decay accelerates." };
}

/** An intraday position is squared off by 15:15 IST - before the broker's own auto square-off around 15:20. */
const SQUARE_OFF = { hours: 15, minutes: 15 };

/** The start of the session a position planned at `now` trades in: now during a session, else the next open. */
function sessionStart(now: number): number {
  for (let day = 0; day < 15; day++) {
    const date = istDate(now + day * DAY_MS);
    const session = isTradingDay(date) ? sessionFor(date) ?? REGULAR_SESSION : null;
    if (!session) continue;
    const open = Date.parse(istTimeOn(now + day * DAY_MS, Math.floor(session.open / 60), session.open % 60));
    const close = Date.parse(istTimeOn(now + day * DAY_MS, Math.floor(session.close / 60), session.close % 60));
    if (now < close) return Math.max(now, open);
  }
  return now;
}

/**
 * The trader type's holding period (traderProfile HOLDING_PERIODS) as the plan's clock, when it ends before the
 * plan's own time stop `base`:
 *
 *  - INTRADAY: a scalp is closed within its minutes of the session, an intraday trade by 15:15 IST that session.
 *    Both are hard - the position is closed whatever the P&L (booked in profit, cut in loss); neither is carried
 *    overnight.
 *  - SWING: reassessed at 15:00 IST on the hold's last day by the plan's usual rule (a debit position below half
 *    its target exits; a credit position is closed).
 *
 * Null when the hold outlasts the plan's clock - to-expiry types keep the plan's own time stop.
 */
export function holdingTimeStop(period: HoldingPeriod, kind: "DEBIT" | "CREDIT", now: number, base: string): { timeStopAt: string; timeStopRule: string; timeStopHard: boolean } | null {
  const baseAt = Date.parse(base);
  if (period.model === "INTRADAY") {
    const start = sessionStart(now);
    const squareOff = Date.parse(istTimeOn(start, SQUARE_OFF.hours, SQUARE_OFF.minutes));
    const at = period.minutes !== null ? Math.min(start + period.minutes * 60_000, squareOff) : squareOff;
    if (!(at < baseAt)) return null;
    return {
      timeStopAt: new Date(at).toISOString(),
      timeStopRule:
        period.minutes !== null
          ? `Scalp: close within ${period.minutes} minutes of entry, by 15:15 IST at the latest - book a profit or cut a loss; the setup is read for minutes, not held.`
          : "Intraday: square off by 15:15 IST - book a profit or cut a loss; an intraday position is not carried overnight.",
      timeStopHard: true,
    };
  }
  if (period.model === "SWING" && period.days !== null) {
    const at = onTradingDay(Date.parse(istTimeOn(now + period.days * DAY_MS, 15, 0)), now);
    if (!(at < baseAt)) return null;
    return {
      timeStopAt: new Date(at).toISOString(),
      timeStopRule:
        kind === "CREDIT"
          ? `Close by 15:00 IST on the last day of your ${period.days}-day holding period.`
          : `Your ${period.days}-day holding period ends then: if less than half the target has been reached, exit and reassess.`,
      timeStopHard: false,
    };
  }
  return null;
}

import type { EventRiskLevel, MarketEventCategory } from "../models/marketEvent.model.js";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import { EVENT_MATERIALITY_MULTIPLE } from "./strategyGates.js";

/**
 * Event impact engine: an upcoming event's risk level from what the market actually did the last times the same event
 * happened, instead of the calendar's importance flag. For each past occurrence it takes NIFTY's absolute
 * close-to-close move on the session that reacted to it (the next session for a release after NSE's close - a 19:30 IST
 * US print moves the next morning) and compares the average with an ordinary session's.
 *
 * 2 Nov 2026: the calendar flagged the US ISM Manufacturing PMI "high importance" and it held every radar setup at
 * WATCH all day. Measured, an event like that rates by its real footprint on Indian markets.
 */

/** Average event-session move at least this multiple of an ordinary session's = HIGH (holds new setups until it passes). */
export const IMPACT_HIGH_MULTIPLE = 1.5;
/**
 * HIGH also needs the event-session average to sit this many standard errors above an ordinary session's - HIGH freezes
 * every new setup, so one lucky year must not earn it (a year of data put US PPI at 1.74x from 12 releases).
 */
export const IMPACT_HIGH_MIN_T = 2;
/** At least this multiple = MEDIUM (event risk, no freeze); below = LOW. The materiality bar the event gates already use. */
export const IMPACT_MEDIUM_MULTIPLE = EVENT_MATERIALITY_MULTIPLE;
/** Fewer past occurrences than this and the calendar's own rating stands. */
export const MIN_EVENT_SAMPLES = 6;
/** Rare structural risks: measured history (few, mostly calm, occurrences) never rates them below the calendar. */
const NEVER_DOWNGRADE: ReadonlySet<MarketEventCategory> = new Set(["RBI_POLICY", "UNION_BUDGET", "ELECTIONS", "GEOPOLITICAL"]);
const BENCHMARK = "NIFTY";
const NSE_CLOSE_MINUTES = 15 * 60 + 30;
const RANK: Record<EventRiskLevel, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

export interface EventImpact {
  level: EventRiskLevel;
  /** Average event-session move / average ordinary-session move. */
  ratio: number;
  /** (event average - ordinary average) / standard error of the event average. */
  tStat: number;
  eventMovePercent: number;
  normalMovePercent: number;
  samples: number;
}

/** The IST trading date whose close-to-close move reflects an event: its own date, or the next when it lands after NSE's close. Pure. */
export function reactionDateFor(start: Date): { date: string; after: boolean } {
  const ist = new Date(start.getTime() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return { date: istDateKey(start), after: minutes >= NSE_CLOSE_MINUTES };
}

/** Absolute % close-to-close moves on each event's reaction session, one per trading day. Pure. */
export function eventSessionMoves(starts: Date[], closesByDate: Map<string, number>): number[] {
  const days = [...closesByDate.keys()].sort();
  const seen = new Set<string>();
  const moves: number[] = [];
  for (const start of starts) {
    const { date, after } = reactionDateFor(start);
    const index = days.findIndex((day) => (after ? day > date : day >= date));
    if (index <= 0 || seen.has(days[index])) continue;
    seen.add(days[index]);
    const before = closesByDate.get(days[index - 1]) as number;
    const close = closesByDate.get(days[index]) as number;
    if (before > 0 && close > 0) moves.push(Math.abs(close / before - 1) * 100);
  }
  return moves;
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const round2 = (value: number) => Math.round(value * 100) / 100;

/** The measured level, or null without enough history. Mean, not median: a release that is calm most months but violent in some is risky. Pure. */
export function rateImpact(eventMoves: number[], normalMoves: number[]): EventImpact | null {
  if (eventMoves.length < MIN_EVENT_SAMPLES || normalMoves.length < 60) return null;
  const eventMovePercent = mean(eventMoves);
  const normalMovePercent = mean(normalMoves);
  if (!(normalMovePercent > 0)) return null;
  const ratio = eventMovePercent / normalMovePercent;
  const sd = Math.sqrt(eventMoves.reduce((sum, move) => sum + (move - eventMovePercent) ** 2, 0) / (eventMoves.length - 1));
  const tStat = sd > 0 ? (eventMovePercent - normalMovePercent) / (sd / Math.sqrt(eventMoves.length)) : 0;
  const level: EventRiskLevel =
    ratio >= IMPACT_HIGH_MULTIPLE && tStat >= IMPACT_HIGH_MIN_T ? "HIGH" : ratio >= IMPACT_MEDIUM_MULTIPLE ? "MEDIUM" : "LOW";
  return { level, ratio: round2(ratio), tStat: round2(tStat), eventMovePercent: round2(eventMovePercent), normalMovePercent: round2(normalMovePercent), samples: eventMoves.length };
}

const LEVELS: EventRiskLevel[] = ["LOW", "MEDIUM", "HIGH"];

/**
 * The level to store: the measured one when there is enough history, else the calendar's. A measurement may raise a
 * level freely but lower it by one step at most (a year is ~12 releases - US CPI measured LOW on NIFTY, kept MEDIUM),
 * and never lowers a structural risk (RBI, Budget, elections, geopolitics). Pure.
 */
export function finalRiskLevel(calendar: EventRiskLevel, category: MarketEventCategory, measured: EventImpact | null): EventRiskLevel {
  if (!measured || RANK[measured.level] >= RANK[calendar]) return measured?.level ?? calendar;
  if (NEVER_DOWNGRADE.has(category)) return calendar;
  return LEVELS[Math.max(RANK[measured.level], RANK[calendar] - 1)];
}

export function describeImpact(impact: EventImpact): string {
  return `Measured impact: NIFTY moved ${impact.eventMovePercent}% on average after the last ${impact.samples} releases vs ${impact.normalMovePercent}% on an ordinary session (${impact.ratio}x, t ${impact.tStat}) - ${impact.level}.`;
}

/** Measured impact per event name (upcoming events), from stored past occurrences and NIFTY's daily closes. */
export async function measureEventImpacts(names: string[], now = new Date()): Promise<Map<string, EventImpact | null>> {
  const out = new Map<string, EventImpact | null>();
  if (names.length === 0) return out;
  try {
    const nifty = await instrumentRepository.findBySymbol(BENCHMARK);
    if (!nifty) return out;
    const candles = await candleRepository.findRange(nifty.id, "day", new Date(now.getTime() - 800 * 86_400_000), now);
    const closes = new Map(candles.map((candle) => [istDateKey(candle.timestamp), Number(candle.close)]));
    const days = [...closes.keys()].sort();
    const normal: number[] = [];
    for (let i = 1; i < days.length; i++) {
      const before = closes.get(days[i - 1]) as number;
      const close = closes.get(days[i]) as number;
      if (before > 0 && close > 0) normal.push(Math.abs(close / before - 1) * 100);
    }
    for (const name of new Set(names)) {
      const past = await marketEventRepository.findPastByName(name, now);
      out.set(name, rateImpact(eventSessionMoves(past.map((event) => event.startDate), closes), normal));
    }
  } catch (error) {
    logger.warn({ error }, "Event impact measurement unavailable - calendar ratings stand");
  }
  return out;
}

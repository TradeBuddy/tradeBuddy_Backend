import type { MarketEvent } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import type { OptionChainRowDto } from "../models/optionChain.model.js";
import { eventImpliedMovePercent, impliedStraddleMovePercent, ordinaryDailyMovePercent, type EventMoveDto } from "./strategyGates.js";

/**
 * Event move engine (§22): how far this underlying actually moved on past
 * events of the same category, next to how far the options price the
 * upcoming one. Never assumes a direction.
 */

/** Pure: absolute close-to-close move (%) on each event day from daily closes keyed by IST date. */
export function historicalEventMoves(eventDates: string[], closesByDate: Map<string, number>): number[] {
  const days = [...closesByDate.keys()].sort();
  const moves: number[] = [];
  for (const date of eventDates) {
    // Event after the close lands on the next session.
    const index = days.findIndex((day) => day >= date);
    if (index <= 0) continue;
    const before = closesByDate.get(days[index - 1]) as number;
    const after = closesByDate.get(days[index]) as number;
    if (before > 0 && after > 0) moves.push(Math.abs(after / before - 1) * 100);
  }
  return moves;
}

const cache = new Map<string, { value: EventMoveDto; at: number }>();
const TTL_MS = 30 * 60_000;

export async function getEventMove(
  underlyingSymbol: string,
  event: Pick<MarketEvent, "name" | "category" | "startDate">,
  rows: OptionChainRowDto[],
  spot: number,
  context: { realizedVol: number | null; daysToExpiry: number }
): Promise<EventMoveDto> {
  const totalImpliedMovePercent = impliedStraddleMovePercent(rows, spot);
  // Compare like with like: the event's own priced move, not the whole expiry's.
  const impliedMovePercent = eventImpliedMovePercent(totalImpliedMovePercent, context.realizedVol, context.daysToExpiry);
  const key = `${underlyingSymbol}:${event.category}`;
  const cached = cache.get(key);
  const base = cached && Date.now() - cached.at < TTL_MS ? cached.value : await load(underlyingSymbol, event);
  if (!cached || Date.now() - cached.at >= TTL_MS) cache.set(key, { value: base, at: Date.now() });
  return { ...base, event: event.name, impliedMovePercent, totalImpliedMovePercent, ordinaryDailyMovePercent: ordinaryDailyMovePercent(context.realizedVol) };
}

async function load(underlyingSymbol: string, event: Pick<MarketEvent, "name" | "category" | "startDate">): Promise<EventMoveDto> {
  const empty: EventMoveDto = { event: event.name, impliedMovePercent: null, historicalMovePercent: null, historicalMaxPercent: null, sample: 0 };
  try {
    const past = await marketEventRepository.findPastByCategory(event.category, new Date());
    const instrument = await instrumentRepository.findBySymbol(underlyingSymbol);
    if (!instrument || past.length === 0) return empty;
    const from = new Date(Math.min(...past.map((item) => item.startDate.getTime())) - 10 * 86_400_000);
    const candles = await candleRepository.findRange(instrument.id, "day", from, new Date());
    const closes = new Map(candles.map((candle) => [istDateKey(candle.timestamp), Number(candle.close)]));
    const moves = historicalEventMoves(past.map((item) => istDateKey(item.startDate)), closes);
    if (!moves.length) return empty;
    return {
      event: event.name,
      impliedMovePercent: null,
      historicalMovePercent: Math.round((moves.reduce((a, b) => a + b, 0) / moves.length) * 100) / 100,
      historicalMaxPercent: Math.round(Math.max(...moves) * 100) / 100,
      sample: moves.length,
    };
  } catch (error) {
    logger.warn({ error, underlyingSymbol }, "Event move history unavailable");
    return empty;
  }
}

export function clearEventMoveCache(): void {
  cache.clear();
}

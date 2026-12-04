import type { Candle, Instrument } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import { toLots } from "../utils/quantity.js";
import {
  CANDLE_INTERVALS,
  normalizeCandleInterval,
  type CandleInterval,
} from "../constants/candleIntervals.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import { syncHistoricalCandles } from "./candleSync.service.js";
import type { CandleDto, CandleQuery } from "../models/candle.model.js";

// Guards against firing a duplicate backfill for the same instrument+
// interval while one is already in flight - e.g. the frontend polling
// every few seconds, or two users opening the same symbol at once.
// Same "on-demand, dedupe repeat calls" shape as
// marketService.ensureSubscribed for option legs.
const inFlightLazySyncs = new Set<string>();

function triggerLazySync(instrumentKey: string, interval: CandleInterval): void {
  const key = `${instrumentKey}:${interval}`;

  if (inFlightLazySyncs.has(key)) {
    return;
  }

  inFlightLazySyncs.add(key);

  void (async () => {
    try {
      const connection = await connectionRepository.findAnyConnected();

      if (!connection) {
        logger.warn({ instrumentKey, interval }, "Skipping lazy candle sync - no connected broker");
        return;
      }

      // Bounded lookback for an on-demand sync - someone just opened a
      // chart, they need it to render soon, not a full multi-year
      // backfill of (potentially) minute-level data. chunkDays already
      // encodes a sensible "how much of this interval is worth fetching
      // quickly" per granularity (30d for 1m/5m, 90d for 15m/30m/1h, a
      // full year+ for day/week/month).
      await syncHistoricalCandles(instrumentKey, interval, connection.accessToken, {
        maxLookbackDays: CANDLE_INTERVALS[interval].chunkDays,
      });
    } catch (error) {
      logger.error({ error, instrumentKey, interval }, "Lazy candle sync failed");
    } finally {
      inFlightLazySyncs.delete(key);
    }
  })();
}

function toCandleDto(candle: Candle, instrument: Instrument): CandleDto {
  const isDerivative = instrument.instrumentType === "OPTION" || instrument.instrumentType === "FUTURE";
  const rawOi = candle.openInterest !== null ? Number(candle.openInterest) : null;

  return {
    timestamp: candle.timestamp.toISOString(),
    open: Number(candle.open),
    high: Number(candle.high),
    low: Number(candle.low),
    close: Number(candle.close),
    volume: Number(candle.volume),
    // Same convention as live ticks: OI only means something for
    // derivatives, and stored in lots (not raw quantity) to match what
    // every retail platform displays.
    openInterest: isDerivative ? toLots(rawOi, instrument.lotSize) : null,
  };
}

/**
 * The most history the user-facing read returns for an interval: minute
 * bars stay at env.candle.userMaxDays, while hourly/daily/weekly/monthly
 * get their own (longer) ceilings - a 1D or 1W chart needs months of bars
 * before an indicator or buy/sell strategy can say anything.
 */
export function userMaxDaysFor(interval: CandleInterval): number {
  switch (interval) {
    case "1hour":
      return env.candle.userMaxDaysHourly;
    case "day":
      return env.candle.userMaxDaysDaily;
    case "week":
    case "month":
      return env.candle.userMaxDaysWeekly;
    default:
      return env.candle.userMaxDays;
  }
}

/**
 * User-facing candle read. Always capped at userMaxDaysFor(interval),
 * regardless of what's requested or how much history (up to ~2 years) is
 * actually stored - anything older exists for server-side use only and
 * is never returned here. Filtering happens at the database level
 * (candleRepository.findRange), not by loading everything into memory.
 */
export async function getCandles(query: CandleQuery): Promise<CandleDto[]> {
  const interval = normalizeCandleInterval(query.interval);

  if (!interval) {
    throw new BadRequestError(`Unsupported candle interval: ${query.interval}`);
  }

  const instrument = await instrumentRepository.findByInstrumentKey(query.instrumentKey);

  if (!instrument) {
    throw new NotFoundError(`Instrument '${query.instrumentKey}' not found`);
  }

  const maxDays = userMaxDaysFor(interval);

  if (query.days !== undefined && (!Number.isFinite(query.days) || query.days <= 0)) {
    throw new BadRequestError("days must be a positive number");
  }

  const days = query.days ? Math.min(query.days, maxDays) : maxDays;

  const to = new Date();
  const from = new Date(to);
  from.setUTCDate(from.getUTCDate() - days);

  try {
    const candles = await candleRepository.findRange(instrument.id, interval, from, to);

    // Empty result: this instrument+interval may simply have never been
    // synced (nobody's viewed it yet). Kick off a backfill in the
    // background - not awaited, so this request still returns promptly -
    // so the next request (the frontend polls briefly for exactly this
    // case) has real data instead of requiring someone to run the CLI
    // backfill by hand first. Doesn't fire for an instrument that IS
    // synced but genuinely has nothing in the requested window.
    if (candles.length === 0) {
      const latest = await candleRepository.findLatestTimestamp(instrument.id, interval);
      if (!latest) {
        triggerLazySync(instrument.instrumentKey, interval);
      }
    }

    return candles.map((candle) => toCandleDto(candle, instrument));
  } catch (error) {
    logger.error({ error, query }, "Failed to fetch candles");
    throw error;
  }
}

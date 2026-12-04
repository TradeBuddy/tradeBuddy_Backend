import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import * as candleRepository from "../repositories/candle.repository.js";

/**
 * Time-of-day baselines (rulebook Part 53): today's cumulative volume and
 * realized range are only meaningful against what previous sessions had
 * done *by the same time of day* - 09:16 volume against a full-day average
 * always looks tiny, 15:00 volume always looks huge.
 */
const SESSION_OPEN_MINUTES = 9 * 60 + 15;
const BUCKET_MINUTES = 15;
const LOOKBACK_DAYS = 21;
const MIN_SESSIONS = 5;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export interface IntradayCandle {
  timestamp: Date;
  high: number;
  low: number;
  open: number;
  volume: number;
}

export interface IntradayBaseline {
  /** Median cumulative volume previous sessions had traded by this time. Null for instruments without volume (indices) or too little history. */
  cumulativeVolume: number | null;
  /** Median (high - low) / open previous sessions had reached by this time, %. */
  rangePercent: number | null;
  sessions: number;
}

/** Minutes since 09:15 IST. */
export function minuteOfSession(at: Date): number {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() - SESSION_OPEN_MINUTES;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Pure: from past sessions' 15-minute candles, what had a typical session
 * done by `minute` (minutes since the open)? Only candles that *closed* by
 * that minute count - no peeking at the rest of those sessions either.
 */
export function computeBaseline(candles: IntradayCandle[], minute: number): IntradayBaseline {
  const bySession = new Map<string, IntradayCandle[]>();
  for (const candle of candles) {
    const key = istDateKey(candle.timestamp);
    const list = bySession.get(key) ?? [];
    list.push(candle);
    bySession.set(key, list);
  }

  const volumes: number[] = [];
  const ranges: number[] = [];
  for (const sessionCandles of bySession.values()) {
    const upToNow = sessionCandles.filter((candle) => minuteOfSession(candle.timestamp) + BUCKET_MINUTES <= Math.max(BUCKET_MINUTES, minute));
    if (upToNow.length === 0) continue;
    volumes.push(upToNow.reduce((sum, candle) => sum + candle.volume, 0));
    const open = upToNow[0].open;
    if (open > 0) {
      const high = Math.max(...upToNow.map((candle) => candle.high));
      const low = Math.min(...upToNow.map((candle) => candle.low));
      ranges.push(((high - low) / open) * 100);
    }
  }

  const sessions = bySession.size;
  if (sessions < MIN_SESSIONS) return { cumulativeVolume: null, rangePercent: null, sessions };
  const volumeBaseline = median(volumes);
  return {
    cumulativeVolume: volumeBaseline && volumeBaseline > 0 ? volumeBaseline : null,
    rangePercent: median(ranges),
    sessions,
  };
}

const cache = new Map<string, { bucket: string; baseline: IntradayBaseline }>();

export async function getIntradayBaseline(instrumentId: string, now = new Date()): Promise<IntradayBaseline> {
  const minute = minuteOfSession(now);
  const bucket = `${istDateKey(now)}:${Math.floor(minute / BUCKET_MINUTES)}`;
  const cached = cache.get(instrumentId);
  if (cached?.bucket === bucket) return cached.baseline;

  try {
    // Previous sessions only - today's own candles would compare today with itself.
    const todayStartIst = new Date(`${istDateKey(now)}T00:00:00+05:30`);
    const candles = await candleRepository.findRange(instrumentId, "15minute", new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000), new Date(todayStartIst.getTime() - 1));
    const baseline = computeBaseline(
      candles.map((candle) => ({ timestamp: candle.timestamp, high: Number(candle.high), low: Number(candle.low), open: Number(candle.open), volume: Number(candle.volume) })),
      minute
    );
    cache.set(instrumentId, { bucket, baseline });
    return baseline;
  } catch (error) {
    logger.warn({ error, instrumentId }, "Failed to compute intraday baseline - treating as unavailable");
    return { cumulativeVolume: null, rangePercent: null, sessions: 0 };
  }
}

import { logger } from "../utils/logger.js";
import { istDateKey, isIndianMarketOpen } from "../utils/marketHours.js";
import * as dailyIvRepository from "../repositories/dailyIv.repository.js";
import { isSchemaCurrent } from "./schemaState.js";

/**
 * Daily ATM IV history per underlying (rulebook §5 "IV percentile / IV
 * rank"). The radar scan feeds live readings; the last reading of each IST
 * session is the day's value. Writes are throttled per symbol.
 */
const WRITE_EVERY_MS = 10 * 60_000;
const lastWrite = new Map<string, number>();

export function recordIv(underlyingSymbol: string, atmIv: number | null, now = Date.now()): void {
  if (!atmIv || !(atmIv > 0) || atmIv > 5 || !isIndianMarketOpen(new Date(now)) || !isSchemaCurrent()) return;
  const key = underlyingSymbol.toUpperCase();
  if (now - (lastWrite.get(key) ?? 0) < WRITE_EVERY_MS) return;
  lastWrite.set(key, now);
  void dailyIvRepository.upsert(key, istDateKey(new Date(now)), atmIv).catch((error) => logger.debug({ error, key }, "Daily IV write skipped"));
}

/** ~1 year of daily ATM IV (decimal, oldest first); empty when none is stored yet. */
export async function getIvHistory(underlyingSymbol: string, now = new Date()): Promise<number[]> {
  if (!isSchemaCurrent()) return [];
  try {
    const from = istDateKey(new Date(now.getTime() - 400 * 86_400_000));
    return (await dailyIvRepository.findSince(underlyingSymbol.toUpperCase(), from)).map((row) => row.atmIv);
  } catch (error) {
    logger.debug({ error, underlyingSymbol }, "IV history unavailable");
    return [];
  }
}

/** Test hook. */
export function resetIvRecorder(): void {
  lastWrite.clear();
}

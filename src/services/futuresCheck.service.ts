import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketService from "./market.service.js";

/**
 * §3 "futures price where applicable" / "data sources disagree": the
 * nearest future should trade at spot plus carry. A basis far outside
 * carry +/- tolerance means the spot feed or the future is wrong (stale
 * index print, bad tick) - nothing is traded on it.
 */
export interface FuturesCheck {
  ok: boolean;
  futurePrice: number | null;
  basisPercent: number | null;
  expectedCarryPercent: number | null;
  detail: string;
}

/** Pure: is this future consistent with spot + carry? */
export function checkBasis(spot: number, futurePrice: number, daysToExpiry: number, rate = env.market.riskFreeRate, tolerancePercent = env.strategy.futuresBasisTolerancePercent): FuturesCheck {
  const basisPercent = (futurePrice / spot - 1) * 100;
  const carry = (Math.exp(rate * Math.max(0, daysToExpiry) / 365) - 1) * 100;
  const off = Math.abs(basisPercent - carry);
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return {
    ok: off <= tolerancePercent,
    futurePrice,
    basisPercent: round(basisPercent),
    expectedCarryPercent: round(carry),
    detail: `future ${futurePrice} vs spot ${spot}: basis ${round(basisPercent)}% vs expected carry ${round(carry)}%`,
  };
}

const futureKeyCache = new Map<string, { key: string | null; expiry: Date | null; at: number }>();

/** Live cross-check; unknown (no future listed / no fresh tick) passes - the parity check still runs. */
export async function checkFuturesAgainstSpot(underlyingSymbol: string, spot: number, now = Date.now()): Promise<FuturesCheck | null> {
  try {
    let cached = futureKeyCache.get(underlyingSymbol);
    if (!cached || now - cached.at > 10 * 60_000) {
      const future = await instrumentRepository.findNearestFuture(underlyingSymbol, new Date(now));
      cached = { key: future?.instrumentKey ?? null, expiry: future?.expiry ?? null, at: now };
      futureKeyCache.set(underlyingSymbol, cached);
      if (cached.key) marketService.ensureSubscribed([cached.key], { pinned: true });
    }
    if (!cached.key || !cached.expiry) return null;
    const tick = marketService.getCurrentTick(cached.key);
    if (!tick || !(tick.ltp > 0) || now - tick.capturedAt.getTime() > env.market.underlyingMaxAgeMs * 4) return null;
    return checkBasis(spot, tick.ltp, (cached.expiry.getTime() - now) / 86_400_000);
  } catch (error) {
    logger.debug({ error, underlyingSymbol }, "Futures cross-check unavailable");
    return null;
  }
}

import { FuturesPositionDirection } from "../types/futures.types.js";

/**
 * Futures core calculations (spec §10). Pure functions; no I/O, no clock unless passed in.
 *
 * Conventions:
 * - Every function returns `null` instead of a number when an input is missing or non-finite, a denominator is zero,
 *   or the result would be meaningless (e.g. expiry already passed). Nothing is defaulted or clamped silently.
 * - Percentages are in percent units (1.5 = 1.5%), not fractions, unless the name says otherwise.
 * - Results are IEEE-754 doubles, unrounded. Round only for display; money is rounded to paise at the edge
 *   (`roundMoney`) so sums of rounded legs never drift from the stored total.
 */

const MS_PER_DAY = 86_400_000;

export const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** a / b, or null when either is missing/non-finite or b is 0. */
export function safeDiv(a: number | null | undefined, b: number | null | undefined): number | null {
  if (!isNum(a) || !isNum(b) || b === 0) return null;
  const out = a / b;
  return Number.isFinite(out) ? out : null;
}

/** Rounds to paise (2 decimals) with half-away-from-zero, correcting binary drift (1.005 -> 1.01). */
export function roundMoney(value: number): number {
  return Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * 100) / 100;
}

// --- price, return, OI ---------------------------------------------------------------------------------------------

export function priceChange(current: number | null, reference: number | null): number | null {
  return isNum(current) && isNum(reference) ? current - reference : null;
}

export function priceChangePct(current: number | null, reference: number | null): number | null {
  const ratio = safeDiv(priceChange(current, reference), reference);
  return ratio === null ? null : 100 * ratio;
}

/** ln(current / previous); null for non-positive prices. */
export function logReturn(current: number | null, previous: number | null): number | null {
  if (!isNum(current) || !isNum(previous) || current <= 0 || previous <= 0) return null;
  return Math.log(current / previous);
}

export function oiChange(current: number | null, previous: number | null): number | null {
  return isNum(current) && isNum(previous) ? current - previous : null;
}

export function oiChangePct(current: number | null, previous: number | null): number | null {
  const ratio = safeDiv(oiChange(current, previous), previous);
  return ratio === null ? null : 100 * ratio;
}

/** Change of the OI change rate between two consecutive windows (percentage points). */
export function oiAcceleration(currentOiChangePct: number | null, previousOiChangePct: number | null): number | null {
  return isNum(currentOiChangePct) && isNum(previousOiChangePct) ? currentOiChangePct - previousOiChangePct : null;
}

export function priceAcceleration(currentReturn: number | null, previousReturn: number | null): number | null {
  return isNum(currentReturn) && isNum(previousReturn) ? currentReturn - previousReturn : null;
}

/** Price movement in ATR units. */
export function normalisedMovement(priceMovement: number | null, atr: number | null): number | null {
  return isNum(atr) && atr > 0 ? safeDiv(priceMovement, atr) : null;
}

export function gapPct(sessionOpen: number | null, previousClose: number | null): number | null {
  return priceChangePct(sessionOpen, previousClose);
}

// --- basis, fair value, spreads -----------------------------------------------------------------------------------

export function basis(futuresPrice: number | null, spotPrice: number | null): number | null {
  return isNum(futuresPrice) && isNum(spotPrice) ? futuresPrice - spotPrice : null;
}

export function basisPct(futuresPrice: number | null, spotPrice: number | null): number | null {
  const ratio = safeDiv(basis(futuresPrice, spotPrice), spotPrice);
  return ratio === null ? null : 100 * ratio;
}

/** 100 * (F/S - 1) * 365 / calendar days to expiry. Null on expiry day or after (days <= 0). */
export function annualisedBasisPct(futuresPrice: number | null, spotPrice: number | null, calendarDaysToExpiry: number | null): number | null {
  if (!isNum(calendarDaysToExpiry) || calendarDaysToExpiry <= 0) return null;
  const ratio = safeDiv(futuresPrice, spotPrice);
  return ratio === null ? null : (100 * (ratio - 1) * 365) / calendarDaysToExpiry;
}

/**
 * Cost-of-carry fair value S * e^((r - q) * T). r and q are annual continuously-compounded rates as fractions
 * (0.065 = 6.5%); T in years. For stock futures q should be the dividend yield expected before expiry
 * (point-in-time, not hindsight); pass 0 when unknown and treat the result as an upper-bound estimate.
 */
export function fairValue(spotPrice: number | null, riskFreeRate: number | null, dividendYield: number | null, tYears: number | null): number | null {
  if (!isNum(spotPrice) || !isNum(riskFreeRate) || !isNum(dividendYield) || !isNum(tYears) || spotPrice <= 0 || tYears < 0) return null;
  return spotPrice * Math.exp((riskFreeRate - dividendYield) * tYears);
}

export function fairValueDeviation(futuresPrice: number | null, fair: number | null): number | null {
  return isNum(futuresPrice) && isNum(fair) ? futuresPrice - fair : null;
}

export function fairValueDeviationPct(futuresPrice: number | null, fair: number | null): number | null {
  const ratio = safeDiv(fairValueDeviation(futuresPrice, fair), fair);
  return ratio === null ? null : 100 * ratio;
}

export function calendarSpread(deferredFuturePrice: number | null, nearFuturePrice: number | null): number | null {
  return isNum(deferredFuturePrice) && isNum(nearFuturePrice) ? deferredFuturePrice - nearFuturePrice : null;
}

/** Futures return minus spot return over the same window (percentage points when given percent returns). */
export function spotFuturesDivergence(futuresReturn: number | null, spotReturn: number | null): number | null {
  return isNum(futuresReturn) && isNum(spotReturn) ? futuresReturn - spotReturn : null;
}

export function relativeStrength(instrumentReturn: number | null, benchmarkReturn: number | null): number | null {
  return isNum(instrumentReturn) && isNum(benchmarkReturn) ? instrumentReturn - benchmarkReturn : null;
}

/** 100 * deferred-month OI / total OI of the contracts considered. */
export function rolloverPct(deferredContractOi: number | null, totalRelevantContractOi: number | null): number | null {
  if (!isNum(deferredContractOi) || deferredContractOi < 0) return null;
  const ratio = safeDiv(deferredContractOi, totalRelevantContractOi);
  return ratio === null ? null : 100 * ratio;
}

// --- liquidity ----------------------------------------------------------------------------------------------------

export function midPrice(bestBid: number | null, bestAsk: number | null): number | null {
  if (!isNum(bestBid) || !isNum(bestAsk) || bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) return null;
  return (bestBid + bestAsk) / 2;
}

/** 100 * (ask - bid) / mid. Null for a missing side or a crossed book. */
export function spreadPct(bestBid: number | null, bestAsk: number | null): number | null {
  const mid = midPrice(bestBid, bestAsk);
  const ratio = safeDiv(mid === null ? null : bestAsk! - bestBid!, mid);
  return ratio === null ? null : 100 * ratio;
}

/** (bidQty - askQty) / (bidQty + askQty), in [-1, 1]. A noisy feature, not evidence of direction on its own. */
export function orderBookImbalance(bidQuantity: number | null, askQuantity: number | null): number | null {
  if (!isNum(bidQuantity) || !isNum(askQuantity) || bidQuantity < 0 || askQuantity < 0) return null;
  return safeDiv(bidQuantity - askQuantity, bidQuantity + askQuantity);
}

/** Current comparable volume / historical comparable average volume. */
export function relativeVolume(currentComparableVolume: number | null, historicalComparableAverage: number | null): number | null {
  if (!isNum(currentComparableVolume) || currentComparableVolume < 0) return null;
  return isNum(historicalComparableAverage) && historicalComparableAverage > 0 ? currentComparableVolume / historicalComparableAverage : null;
}

// --- statistics ---------------------------------------------------------------------------------------------------

export function mean(values: number[]): number | null {
  if (values.length === 0 || !values.every(isNum)) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Standard deviation. `sample` (n-1) by default; population (n) when sample = false. */
export function standardDeviation(values: number[], sample = true): number | null {
  const m = mean(values);
  const n = values.length;
  if (m === null || (sample ? n < 2 : n < 1)) return null;
  const sumSq = values.reduce((sum, value) => sum + (value - m) ** 2, 0);
  return Math.sqrt(sumSq / (sample ? n - 1 : n));
}

/** (current - mean) / std over the window (sample std). Null when the window has no dispersion. */
export function zScore(current: number | null, window: number[]): number | null {
  if (!isNum(current)) return null;
  const m = mean(window);
  const sd = standardDeviation(window);
  return m === null || sd === null || sd === 0 ? null : (current - m) / sd;
}

/** Sample std of log returns x sqrt(periods per year), as a fraction (0.18 = 18% annualised). */
export function realisedVolatility(logReturns: number[], periodsPerYear: number): number | null {
  if (!isNum(periodsPerYear) || periodsPerYear <= 0) return null;
  const sd = standardDeviation(logReturns);
  return sd === null ? null : sd * Math.sqrt(periodsPerYear);
}

// --- position, P&L, leverage --------------------------------------------------------------------------------------

/** LotSize x lots. Both must be positive integers - futures trade in whole lots only. */
export function quantity(lotSize: number | null, numberOfLots: number | null): number | null {
  if (!Number.isInteger(lotSize) || !Number.isInteger(numberOfLots) || lotSize! <= 0 || numberOfLots! <= 0) return null;
  return lotSize! * numberOfLots!;
}

export function notionalExposure(futuresPrice: number | null, qty: number | null): number | null {
  return isNum(futuresPrice) && isNum(qty) && futuresPrice > 0 && qty > 0 ? futuresPrice * qty : null;
}

/** LONG: (exit - entry) x qty. SHORT: (entry - exit) x qty. */
export function grossPnl(direction: FuturesPositionDirection, entryPrice: number | null, exitPrice: number | null, qty: number | null): number | null {
  if (!isNum(entryPrice) || !isNum(exitPrice) || !isNum(qty) || qty <= 0) return null;
  return direction === FuturesPositionDirection.LONG ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty;
}

export interface Charges {
  brokerage: number;
  taxes: number;
  otherCharges: number;
  /** Spread/slippage cost NOT already reflected in the fill prices used for gross P&L. 0 when fills are executable prices. */
  executionCostsNotInFills: number;
}

/** Gross P&L minus every cost. Any missing cost component -> null (never treated as zero). */
export function netPnl(gross: number | null, charges: Partial<Charges>): number | null {
  const parts = [charges.brokerage, charges.taxes, charges.otherCharges, charges.executionCostsNotInFills];
  if (!isNum(gross) || !parts.every(isNum)) return null;
  return gross - (parts as number[]).reduce((sum, value) => sum + value, 0);
}

export function effectiveLeverage(grossNotionalExposure: number | null, accountEquity: number | null): number | null {
  return isNum(accountEquity) && accountEquity > 0 && isNum(grossNotionalExposure) && grossNotionalExposure >= 0 ? grossNotionalExposure / accountEquity : null;
}

/**
 * Maximum favourable / adverse excursion in price points (spec §10):
 * LONG  MFE = highest - entry,  MAE = entry - lowest
 * SHORT MFE = entry - lowest,   MAE = highest - entry
 * Floored at 0: an excursion that never went in that direction is 0, not negative.
 */
export function excursions(direction: FuturesPositionDirection, entryPrice: number | null, highestDuringTrade: number | null, lowestDuringTrade: number | null): { mfe: number; mae: number } | null {
  if (!isNum(entryPrice) || !isNum(highestDuringTrade) || !isNum(lowestDuringTrade) || highestDuringTrade < lowestDuringTrade) return null;
  const long = direction === FuturesPositionDirection.LONG;
  const mfe = long ? highestDuringTrade - entryPrice : entryPrice - lowestDuringTrade;
  const mae = long ? entryPrice - lowestDuringTrade : highestDuringTrade - entryPrice;
  return { mfe: Math.max(0, mfe), mae: Math.max(0, mae) };
}

// --- time, freshness ----------------------------------------------------------------------------------------------

/**
 * Calendar days from `now` to the expiry instant, fractional. Null for an invalid date; negative once expired
 * (callers decide - an expired contract must be rejected, not clamped to 0).
 */
export function calendarDaysToExpiry(now: number, expiry: Date | number | null): number | null {
  const expiryMs = expiry instanceof Date ? expiry.getTime() : expiry;
  if (!isNum(now) || !isNum(expiryMs)) return null;
  return (expiryMs - now) / MS_PER_DAY;
}

/** Years to expiry for fair value (calendar days / 365); null when expired or invalid. */
export function yearsToExpiry(now: number, expiry: Date | number | null): number | null {
  const days = calendarDaysToExpiry(now, expiry);
  return days === null || days < 0 ? null : days / 365;
}

/** Age of a quote in ms; null when the timestamp is missing or in the future beyond `clockSkewMs`. */
export function quoteAgeMs(now: number, exchangeTimestamp: number | null, clockSkewMs = 1_000): number | null {
  if (!isNum(now) || !isNum(exchangeTimestamp)) return null;
  const age = now - exchangeTimestamp;
  if (age < -clockSkewMs) return null;
  return Math.max(0, age);
}

export function isFresh(now: number, exchangeTimestamp: number | null, maxAgeMs: number): boolean {
  const age = quoteAgeMs(now, exchangeTimestamp);
  return age !== null && age <= maxAgeMs;
}

/** Whether two observations (e.g. futures and spot ticks) are close enough in time to be compared. */
export function timestampsAligned(a: number | null, b: number | null, toleranceMs: number): boolean {
  return isNum(a) && isNum(b) && Math.abs(a - b) <= toleranceMs;
}

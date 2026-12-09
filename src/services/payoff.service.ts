import { exactExpiryPayoff } from "./exactPayoff.js";
import { env } from "../config/env.js";
import { blackScholes, normPdf } from "../utils/blackScholes.js";
import { legPricingInputs } from "./pricingInputs.js";
import { derivativeChargeRates } from "./executionModel.js";
import type {
  ExpectedMoveDto,
  NetGreeksDto,
  PayoffCurvePointDto,
  PayoffDto,
  StressScenarioDto,
  StrategyLegDto,
  StrategyType,
} from "../models/strategy.model.js";

const MS_PER_YEAR = 365 * 86_400_000;

/** Parses date-only "YYYY-MM-DD" expiries as 15:30 IST (10:00:00Z), matching NSE/BSE F&O expiry close. */
export function parseExpiryMs(expiry: string): number {
  return /^\d{4}-\d{2}-\d{2}$/.test(expiry) ? Date.parse(`${expiry}T10:00:00.000Z`) : Date.parse(expiry);
}

/**
 * The price this leg would actually trade at - the ask for a buy, the bid
 * for a sell (set by strategy.service's buildLeg). Falls back to LTP only
 * for legs built before that existed (e.g. old snapshots).
 */
export function entryPrice(leg: StrategyLegDto): number {
  return leg.entryPrice ?? leg.ltp;
}

/**
 * NSE F&O option charges for opening AND closing every leg (the exit is
 * approximated at the entry price) - PRD §11 "estimated transaction costs".
 * Rates come from env.charges so they can be kept current without a deploy.
 */
export interface ChargesBreakdown {
  brokerage: number;
  stt: number;
  exchange: number;
  sebi: number;
  gst: number;
  stampDuty: number;
  /** Depository charge on selling delivery shares - only present when a delivery stock leg is in the trade. */
  dp?: number;
  total: number;
}

/**
 * The same round-trip charges as estimateTransactionCost, split by component (brokerage, STT, exchange, SEBI, GST,
 * stamp duty, and DP for delivery stock). Option legs use the F&O rates; a stock (EQ) leg uses cash-equity rates - a
 * BUY is held as delivery (STT both sides + DP on the sell), a SELL-first leg is an intraday short.
 */
export function transactionCostBreakdown(
  legs: StrategyLegDto[],
  lotSize: number,
  options?: { tradeDate?: string; exchange?: string | null; bseExchangeTxnPercent?: number }
): ChargesBreakdown {
  const c = env.charges;
  const out = { brokerage: 0, stt: 0, exchange: 0, sebi: 0, gst: 0, stampDuty: 0, dp: 0 };
  const fnoTickets = new Map<string, { action: "BUY" | "SELL"; turnover: number; exchange: string | null }>();
  const eqTickets = new Map<string, { action: "BUY" | "SELL"; turnover: number; delivery: boolean }>();

  const fnoSide = (action: "BUY" | "SELL", turnover: number, exchange: string | null) => {
    const rates = options?.tradeDate
      ? derivativeChargeRates({
          kind: "OPTION",
          tradeDate: options.tradeDate,
          exchange: exchange ?? options.exchange,
          base: c,
          bseExchangeTxnPercent: options.bseExchangeTxnPercent,
        })
      : { ...c, exchangeTxnPercent: c.exchangeTxnPercent, sttSellPercent: c.sttSellPercent };
    const exchangeTxn = (turnover * rates.exchangeTxnPercent) / 100;
    const sebi = (turnover * rates.sebiFeePercent) / 100;
    out.brokerage += rates.brokeragePerOrder;
    out.exchange += exchangeTxn;
    out.sebi += sebi;
    out.gst += ((rates.brokeragePerOrder + exchangeTxn + sebi) * rates.gstPercent) / 100;
    if (action === "SELL") out.stt += (turnover * rates.sttSellPercent) / 100;
    else out.stampDuty += (turnover * rates.stampDutyBuyPercent) / 100;
  };
  const equitySide = (action: "BUY" | "SELL", turnover: number, delivery: boolean) => {
    const rates = delivery ? c.equityDelivery : c.equityIntraday;
    const brokerage = Math.min(rates.brokeragePerOrder, (turnover * rates.brokerageMaxPercent) / 100);
    const exchangeTxn = (turnover * rates.exchangeTxnPercent) / 100;
    const sebi = (turnover * c.sebiFeePercent) / 100;
    const dp = delivery && action === "SELL" ? c.equityDelivery.dpChargePerSell : 0;
    out.brokerage += brokerage;
    out.exchange += exchangeTxn;
    out.sebi += sebi;
    out.dp += dp;
    out.gst += ((brokerage + exchangeTxn + sebi + dp) * c.gstPercent) / 100;
    if (delivery) out.stt += (turnover * c.equityDelivery.sttPercent) / 100;
    else if (action === "SELL") out.stt += (turnover * c.equityIntraday.sttSellPercent) / 100;
    if (action === "BUY") out.stampDuty += (turnover * rates.stampDutyBuyPercent) / 100;
  };

  // Group identical (instrumentKey, action) legs into one order ticket so 2-lot ratio/butterfly strikes pay 1 brokerage ticket.
  for (const leg of legs) {
    if (leg.existingPosition) continue;
    const turnover = entryPrice(leg) * lotSize;
    const ticketKey = `${leg.instrumentKey}|${leg.action}`;
    if (leg.optionType === "EQ") {
      const prev = eqTickets.get(ticketKey);
      eqTickets.set(ticketKey, { action: leg.action, turnover: (prev?.turnover ?? 0) + turnover, delivery: leg.action === "BUY" });
    } else {
      const exch = options?.exchange ?? (leg.instrumentKey.includes("|") ? leg.instrumentKey.split("|")[0] : null);
      const prev = fnoTickets.get(ticketKey);
      fnoTickets.set(ticketKey, { action: leg.action, turnover: (prev?.turnover ?? 0) + turnover, exchange: exch });
    }
  }
  for (const ticket of eqTickets.values()) {
    const closing = ticket.action === "BUY" ? "SELL" : "BUY";
    equitySide(ticket.action, ticket.turnover, ticket.delivery);
    equitySide(closing, ticket.turnover, ticket.delivery);
  }
  for (const ticket of fnoTickets.values()) {
    const closing = ticket.action === "BUY" ? "SELL" : "BUY";
    fnoSide(ticket.action, ticket.turnover, ticket.exchange);
    fnoSide(closing, ticket.turnover, ticket.exchange);
  }
  const r = (x: number) => Math.round(x * 100) / 100;
  const parts = { brokerage: r(out.brokerage), stt: r(out.stt), exchange: r(out.exchange), sebi: r(out.sebi), gst: r(out.gst), stampDuty: r(out.stampDuty) };
  const total = r(out.brokerage + out.stt + out.exchange + out.sebi + out.gst + out.stampDuty + out.dp);
  return out.dp > 0 ? { ...parts, dp: r(out.dp), total } : { ...parts, total };
}

export function estimateTransactionCost(legs: StrategyLegDto[], lotSize: number): number {
  return transactionCostBreakdown(legs, lotSize).total;
}

/**
 * PRD §11: "Capital required." Every defined-risk strategy already has a
 * capped max loss - using that capped loss as the margin proxy errs
 * conservatively high, since real SPAN + exposure margin for a
 * defined-risk spread is usually somewhat less than its worst-case loss.
 */
function estimateMarginRequired(maxLoss: number, netPremium: number): number {
  return Math.round(Math.max(maxLoss, Math.abs(netPremium)) * 100) / 100;
}

function findLeg(
  legs: StrategyLegDto[],
  action: "BUY" | "SELL",
  optionType: "CE" | "PE"
): StrategyLegDto {
  const leg = legs.find((candidate) => candidate.action === action && candidate.optionType === optionType);

  if (!leg) {
    throw new Error(`Expected a ${action} ${optionType} leg but found none`);
  }

  return leg;
}

/** All CE (butterfly is built as a call butterfly) - distinguishes wings from the doubled ATM short by strike, not position. */
function butterflyStrikes(legs: StrategyLegDto[]): { lower: StrategyLegDto; atm: StrategyLegDto; upper: StrategyLegDto } {
  const sorted = [...legs].sort((a, b) => a.strike - b.strike);
  const lower = sorted[0];
  const upper = sorted[sorted.length - 1];
  const atm = sorted.find((leg) => leg.strike !== lower.strike && leg.strike !== upper.strike) ?? sorted[1];

  return { lower, atm, upper };
}

export interface GreeksContext {
  spot: number;
  /** Used for any leg that has no IV of its own. */
  fallbackIv?: number | null;
  now?: number;
  rate?: number;
}

function yearsToExpiry(expiry: string, now: number): number {
  return Math.max(0, (new Date(expiry).getTime() - now) / MS_PER_YEAR);
}

/**
 * Net Greeks across all legs. Each leg uses the feed's Greeks when present,
 * otherwise Black-Scholes Greeks from the leg's own IV (or the chain's ATM IV).
 * If a leg has neither, the position's Greeks are genuinely unknown and this
 * returns undefined - it never substitutes invented constants.
 */
export function computeNetGreeks(legs: StrategyLegDto[], lotSize: number, context?: GreeksContext): NetGreeksDto | undefined {
  const total = { delta: 0, gamma: 0, theta: 0, vega: 0, rho: 0 };
  let feedLegs = 0;
  let modelLegs = 0;

  for (const leg of legs) {
    const sign = leg.action === "BUY" ? 1 : -1;
    const hasFeed = leg.delta != null && leg.gamma != null && leg.theta != null && leg.vega != null;
    let greeks: { delta: number; gamma: number; theta: number; vega: number; rho: number } | null = null;

    if (leg.optionType === "EQ") {
      // A share: delta 1, no convexity, no decay, no vol exposure.
      greeks = { delta: 1, gamma: 0, theta: 0, vega: 0, rho: 0 };
    } else if (hasFeed) {
      greeks = { delta: leg.delta!, gamma: leg.gamma!, theta: leg.theta!, vega: leg.vega!, rho: leg.rho ?? 0 };
      feedLegs++;
    } else if (context) {
      const iv = leg.iv ?? context.fallbackIv ?? null;
      const legYears = yearsToExpiry(leg.expiry, context.now ?? Date.now());
      const pi = legPricingInputs(leg, context.now ?? Date.now(), legYears);
      const model = iv
        ? blackScholes({
            optionType: leg.optionType as "CE" | "PE",
            spot: context.spot,
            strike: leg.strike,
            timeYears: legYears,
            iv,
            rate: context.rate ?? pi.rate,
            dividendYield: pi.dividendYield,
          })
        : null;
      if (model) {
        greeks = model;
        modelLegs++;
      }
    }

    if (!greeks) {
      return undefined;
    }

    total.delta += sign * greeks.delta * lotSize;
    total.gamma += sign * greeks.gamma * lotSize;
    total.theta += sign * greeks.theta * lotSize;
    total.vega += sign * greeks.vega * lotSize;
    total.rho += sign * greeks.rho * lotSize;
  }

  return {
    delta: Math.round(total.delta * 100) / 100,
    gamma: Math.round(total.gamma * 10000) / 10000,
    theta: Math.round(total.theta * 100) / 100,
    vega: Math.round(total.vega * 100) / 100,
    rho: Math.round(total.rho * 100) / 100,
    source: modelLegs === 0 ? "FEED" : feedLegs === 0 ? "MODEL" : "MIXED",
  };
}

/** The earliest option leg expiry - the date every payoff figure is evaluated at (shares don't expire). */
function evaluationTime(legs: StrategyLegDto[]): number {
  const optionLegs = legs.filter((leg) => leg.optionType !== "EQ");
  return Math.min(...(optionLegs.length > 0 ? optionLegs : legs).map((leg) => new Date(leg.expiry).getTime()));
}

/**
 * P&L at the earliest leg expiry, for the underlying at `spotPrice`. Legs
 * expiring then are worth intrinsic value; a leg that is still alive (the
 * back month of a calendar) is repriced with Black-Scholes from its own IV -
 * pricing it at intrinsic would throw away all its remaining time value.
 */
export function evaluatePnLAtPrice(
  _strategy: StrategyType,
  legs: StrategyLegDto[],
  spotPrice: number,
  lotSize: number,
  rate?: number
): number {
  const evalAt = legs.length > 0 ? evaluationTime(legs) : Date.now();
  let totalPnL = 0;

  for (const leg of legs) {
    const optionType = leg.optionType;
    let value: number;
    if (optionType === "EQ") {
      value = spotPrice;
    } else {
      const remainingYears = Math.max(0, (new Date(leg.expiry).getTime() - evalAt) / MS_PER_YEAR);
      const intrinsic = optionType === "CE" ? Math.max(0, spotPrice - leg.strike) : Math.max(0, leg.strike - spotPrice);
      const pi = remainingYears > 0 && leg.iv ? legPricingInputs(leg, evalAt, remainingYears) : null;
      value =
        pi && leg.iv
          ? blackScholes({ optionType, spot: spotPrice, strike: leg.strike, timeYears: remainingYears, iv: leg.iv, rate: rate ?? pi.rate, dividendYield: pi.dividendYield })?.price ?? intrinsic
          : intrinsic;
    }

    const price = entryPrice(leg);
    totalPnL += leg.action === "BUY" ? (value - price) * lotSize : (price - value) * lotSize;
  }

  return Math.round(totalPnL * 100) / 100;
}

/**
 * Generates an array of underlying price -> PnL coordinate points across +-6% range for chart rendering
 */
export function generatePayoffCurve(
  strategy: StrategyType,
  legs: StrategyLegDto[],
  currentSpot: number,
  lotSize: number,
  steps = 50
): PayoffCurvePointDto[] {
  const rangePercent = 0.06; // +- 6%
  const minPrice = Math.floor(currentSpot * (1 - rangePercent));
  const maxPrice = Math.ceil(currentSpot * (1 + rangePercent));
  const stepSize = (maxPrice - minPrice) / steps;

  const points: PayoffCurvePointDto[] = [];

  for (let i = 0; i <= steps; i++) {
    const price = Math.round((minPrice + i * stepSize) * 10) / 10;
    const pnl = evaluatePnLAtPrice(strategy, legs, price, lotSize);
    points.push({ underlyingPrice: price, pnl });
  }

  return points;
}

/**
 * Probability that the position is profitable at the earliest expiry, under
 * a lognormal distribution of the underlying from the ATM IV - integrates the
 * real payoff over the distribution rather than using per-strategy constants.
 * Null when IV or time to expiry isn't available (no guessed number).
 */
export function estimateProbabilityOfProfit(
  strategy: StrategyType,
  legs: StrategyLegDto[],
  currentSpot: number,
  iv: number | null,
  now = Date.now()
): number | null {
  if (!iv || iv <= 0 || !(currentSpot > 0) || legs.length === 0) return null;
  const timeYears = (evaluationTime(legs) - now) / MS_PER_YEAR;
  if (timeYears <= 0) return null;

  const sigmaT = iv * Math.sqrt(timeYears);
  const dz = 0.02;
  let probability = 0;

  for (let z = -6; z <= 6; z += dz) {
    const price = currentSpot * Math.exp(-0.5 * sigmaT * sigmaT + sigmaT * z);
    if (evaluatePnLAtPrice(strategy, legs, price, 1) > 0) {
      probability += normPdf(z) * dz;
    }
  }

  return Math.round(Math.min(1, probability) * 1000) / 10;
}

/**
 * PRD §10: "expected move" - the standard 1-standard-deviation options-market
 * estimate of how far the underlying is likely to move by expiry, from ATM
 * IV: spot * IV * sqrt(daysToExpiry / 365) (the classic lognormal
 * approximation - deterministic, no drift assumption, no AI). Null when IV
 * or a usable expiry window wasn't available, rather than guessing.
 */
export function computeExpectedMove(spot: number, averageIv: number | null, daysToExpiry: number): ExpectedMoveDto | null {
  if (averageIv === null || averageIv <= 0 || daysToExpiry <= 0 || spot <= 0) {
    return null;
  }

  const points = spot * averageIv * Math.sqrt(daysToExpiry / 365);

  return {
    points: Math.round(points * 100) / 100,
    percent: Math.round((points / spot) * 10000) / 100,
    lowerBound: Math.round((spot - points) * 100) / 100,
    upperBound: Math.round((spot + points) * 100) / 100,
  };
}

interface CoreStrategyPayoff {
  /** null = theoretically unlimited (SHORT_STRADDLE/SHORT_STRANGLE). */
  maxLoss: number | null;
  maxProfit: number | null;
  breakevens: number[];
}

/**
 * Numerical payoff scan for structures with no closed form (a calendar's
 * back leg is still alive at the front expiry). Breakevens are the sign
 * changes of the P&L curve, linearly interpolated.
 */
function numericPayoff(strategy: StrategyType, legs: StrategyLegDto[], lotSize: number, spot: number, low = spot * 0.6, high = spot * 1.4): CoreStrategyPayoff {
  const steps = 800;
  const step = (high - low) / steps;
  let maxProfit = -Infinity;
  let minPnl = Infinity;
  const breakevens: number[] = [];
  let prev: { price: number; pnl: number } | null = null;

  // Expiry payoffs are piecewise-linear with kinks exactly at the strikes,
  // so extremes sit on strikes - always evaluate those exactly, on top of
  // the uniform grid, rather than hoping a grid point lands on them.
  const strikes = legs.filter((leg) => leg.optionType !== "EQ" && leg.strike >= low && leg.strike <= high).map((leg) => leg.strike);
  const prices = [...new Set([...Array.from({ length: steps + 1 }, (_, i) => low + i * step), ...strikes])].sort((a, b) => a - b);

  for (const price of prices) {
    const pnl = evaluatePnLAtPrice(strategy, legs, price, lotSize);
    maxProfit = Math.max(maxProfit, pnl);
    minPnl = Math.min(minPnl, pnl);
    if (prev && Math.sign(prev.pnl) !== Math.sign(pnl) && pnl !== 0) {
      const crossing = prev.price + ((0 - prev.pnl) * (price - prev.price)) / (pnl - prev.pnl);
      breakevens.push(Math.round(crossing * 100) / 100);
    }
    prev = { price, pnl };
  }

  return {
    maxProfit: Math.max(0, Math.round(maxProfit * 100) / 100),
    maxLoss: Math.max(0, Math.round(-minPnl * 100) / 100),
    breakevens,
  };
}

/**
 * First-principles payoff for any leg mix (ratio spreads, backspreads,
 * diagonals, share-based overlays): scans the whole plausible price range
 * down to ~0 and up to 3x spot, and classifies a side as unlimited when the
 * P&L is still moving at a full share's rate at the top of that range -
 * i.e. uncovered short calls (unlimited loss) or net long calls (unlimited
 * profit). A put-side tail is bounded by zero, so it's always measured.
 */
/** True when every option leg settles at the same expiry (the exact piecewise-linear analysis applies). */
export function isSameExpiry(legs: StrategyLegDto[]): boolean {
  const expiries = new Set(legs.filter((leg) => leg.optionType !== "EQ").map((leg) => parseExpiryMs(leg.expiry)));
  return expiries.size <= 1;
}

/** V2.3 OPT-02: exact payoff of a same-expiry structure (one lot per leg row, as the builders emit). */
export function exactPayoffFor(legs: StrategyLegDto[], lotSize: number) {
  return exactExpiryPayoff(legs.map((leg) => ({ action: leg.action, optionType: leg.optionType, strike: leg.strike, price: entryPrice(leg), units: lotSize })));
}

function genericPayoff(strategy: StrategyType, legs: StrategyLegDto[], lotSize: number, spot: number): CoreStrategyPayoff {
  // V2.3 OPT-02: a same-expiry structure is piecewise-linear at expiry - solve it exactly (strike breakpoints + the
  // slope above the top strike) instead of scanning a finite grid. Only a multi-expiry structure falls through to the
  // model scan below, whose result is a scenario estimate, not a proven bound.
  if (legs.length > 0 && isSameExpiry(legs)) {
    const exact = exactPayoffFor(legs, lotSize);
    return { maxLoss: exact.maxLoss, maxProfit: exact.maxProfit, breakevens: exact.breakevens };
  }
  // Low end is exactly 0: a put-side tail (e.g. a put ratio spread's extra short put) is worst when the underlying
  // goes to zero, and stopping at 0.1% of spot understated that loss (Rulebook V2 audit, 2026-12-09).
  const scan = numericPayoff(strategy, legs, lotSize, spot, 0, spot * 3);
  const top = spot * 3;
  const slopePerShare =
    (evaluatePnLAtPrice(strategy, legs, top * 1.01, lotSize) - evaluatePnLAtPrice(strategy, legs, top, lotSize)) / (top * 0.01) / Math.max(1, lotSize);

  return {
    breakevens: scan.breakevens,
    maxLoss: slopePerShare <= -0.5 ? null : scan.maxLoss,
    maxProfit: slopePerShare >= 0.5 ? null : scan.maxProfit,
  };
}

function computeCorePayoff(strategy: StrategyType, legs: StrategyLegDto[], lotSize: number, spot: number): CoreStrategyPayoff {
  const px = entryPrice;

  switch (strategy) {
    case "LONG_CALL": {
      const leg = findLeg(legs, "BUY", "CE");
      const premium = px(leg);
      return { maxLoss: premium * lotSize, maxProfit: null, breakevens: [leg.strike + premium] };
    }

    case "LONG_PUT": {
      const leg = findLeg(legs, "BUY", "PE");
      const premium = px(leg);
      return {
        maxLoss: premium * lotSize,
        maxProfit: Math.max(0, leg.strike - premium) * lotSize,
        breakevens: [leg.strike - premium],
      };
    }

    case "BULL_CALL_SPREAD": {
      const buyLeg = findLeg(legs, "BUY", "CE");
      const sellLeg = findLeg(legs, "SELL", "CE");
      const netDebit = px(buyLeg) - px(sellLeg);
      return {
        maxLoss: Math.max(0, netDebit) * lotSize,
        maxProfit: Math.max(0, sellLeg.strike - buyLeg.strike - netDebit) * lotSize,
        breakevens: [buyLeg.strike + netDebit],
      };
    }

    case "BEAR_PUT_SPREAD": {
      const buyLeg = findLeg(legs, "BUY", "PE");
      const sellLeg = findLeg(legs, "SELL", "PE");
      const netDebit = px(buyLeg) - px(sellLeg);
      return {
        maxLoss: Math.max(0, netDebit) * lotSize,
        maxProfit: Math.max(0, buyLeg.strike - sellLeg.strike - netDebit) * lotSize,
        breakevens: [buyLeg.strike - netDebit],
      };
    }

    case "BULL_PUT_SPREAD": {
      // Credit spread: Sell higher strike PE, Buy lower strike PE (protective OTM)
      const sellLeg = findLeg(legs, "SELL", "PE");
      const buyLeg = findLeg(legs, "BUY", "PE");
      const netCredit = px(sellLeg) - px(buyLeg);
      const spreadWidth = sellLeg.strike - buyLeg.strike;
      return {
        maxProfit: Math.max(0, netCredit) * lotSize,
        maxLoss: Math.max(0, spreadWidth - netCredit) * lotSize,
        breakevens: [sellLeg.strike - netCredit],
      };
    }

    case "BEAR_CALL_SPREAD": {
      // Credit spread: Sell lower strike CE, Buy higher strike CE (protective OTM)
      const sellLeg = findLeg(legs, "SELL", "CE");
      const buyLeg = findLeg(legs, "BUY", "CE");
      const netCredit = px(sellLeg) - px(buyLeg);
      const spreadWidth = buyLeg.strike - sellLeg.strike;
      return {
        maxProfit: Math.max(0, netCredit) * lotSize,
        maxLoss: Math.max(0, spreadWidth - netCredit) * lotSize,
        breakevens: [sellLeg.strike + netCredit],
      };
    }

    case "LONG_STRADDLE": {
      const callLeg = findLeg(legs, "BUY", "CE");
      const putLeg = findLeg(legs, "BUY", "PE");
      const netDebit = px(callLeg) + px(putLeg);
      return {
        maxLoss: netDebit * lotSize,
        maxProfit: null,
        breakevens: [callLeg.strike - netDebit, callLeg.strike + netDebit],
      };
    }

    case "LONG_STRANGLE": {
      const callLeg = findLeg(legs, "BUY", "CE");
      const putLeg = findLeg(legs, "BUY", "PE");
      const netDebit = px(callLeg) + px(putLeg);
      return {
        maxLoss: netDebit * lotSize,
        maxProfit: null,
        breakevens: [putLeg.strike - netDebit, callLeg.strike + netDebit],
      };
    }

    case "SHORT_STRADDLE": {
      // PRD §8 footnote: unlimited-risk structure - both legs are naked
      // shorts, so maxLoss is theoretically uncapped (null).
      const callLeg = findLeg(legs, "SELL", "CE");
      const putLeg = findLeg(legs, "SELL", "PE");
      const netCredit = px(callLeg) + px(putLeg);
      return {
        maxLoss: null,
        maxProfit: netCredit * lotSize,
        breakevens: [callLeg.strike - netCredit, callLeg.strike + netCredit],
      };
    }

    case "SHORT_STRANGLE": {
      const callLeg = findLeg(legs, "SELL", "CE");
      const putLeg = findLeg(legs, "SELL", "PE");
      const netCredit = px(callLeg) + px(putLeg);
      return {
        maxLoss: null,
        maxProfit: netCredit * lotSize,
        breakevens: [putLeg.strike - netCredit, callLeg.strike + netCredit],
      };
    }

    // IRON_BUTTERFLY is built with both shorts at the same strike, so the
    // condor formula collapses correctly to symmetric breakevens.
    case "IRON_CONDOR":
    case "IRON_BUTTERFLY": {
      const sellCall = findLeg(legs, "SELL", "CE");
      const buyCall = findLeg(legs, "BUY", "CE");
      const sellPut = findLeg(legs, "SELL", "PE");
      const buyPut = findLeg(legs, "BUY", "PE");

      const netCredit = px(sellCall) - px(buyCall) + (px(sellPut) - px(buyPut));
      const callWing = buyCall.strike - sellCall.strike;
      const putWing = sellPut.strike - buyPut.strike;
      const minWing = Math.min(callWing, putWing);
      if (netCredit >= minWing || minWing <= 0) {
        return genericPayoff(strategy, legs, lotSize, spot);
      }
      const wingWidth = Math.max(callWing, putWing);
      return {
        maxProfit: Math.max(0, netCredit) * lotSize,
        maxLoss: Math.max(0, wingWidth - netCredit) * lotSize,
        breakevens: [sellPut.strike - netCredit, sellCall.strike + netCredit],
      };
    }

    // A put butterfly has the identical 1:2:1 payoff shape as the call one.
    case "BUTTERFLY":
    case "PUT_BUTTERFLY": {
      const { lower, atm, upper } = butterflyStrikes(legs);
      const lowerWing = atm.strike - lower.strike;
      const upperWing = upper.strike - atm.strike;
      if (Math.abs(lowerWing - upperWing) > 0.01 || lowerWing <= 0) {
        return genericPayoff(strategy, legs, lotSize, spot);
      }
      const netCost = px(lower) + px(upper) - 2 * px(atm);
      const wingWidth = lowerWing;
      return {
        maxLoss: Math.max(0, netCost) * lotSize,
        maxProfit: Math.max(0, wingWidth - netCost) * lotSize,
        breakevens: [lower.strike + netCost, upper.strike - netCost],
      };
    }

    case "CALENDAR_SPREAD": {
      // legs[0] = back-month BUY, legs[1] = front-month SELL. At the front
      // expiry the back leg is still alive, so there's no closed form -
      // scan across [0, 3x spot] instead of clipping at +-40%.
      const numeric = numericPayoff(strategy, legs, lotSize, spot, 0, spot * 3);
      const netDebit = Math.max(0, px(legs[0]) - px(legs[1] ?? legs[0])) * lotSize;
      return { ...numeric, maxLoss: Math.max(numeric.maxLoss ?? 0, netDebit) };
    }

    // Diagonals keep a back-month leg alive at the front expiry (like a
    // calendar); ratio spreads, backspreads and share overlays have mixed
    // quantities or a stock leg - all go through the first-principles scan.
    case "DIAGONAL_SPREAD":
    case "CALL_RATIO_SPREAD":
    case "PUT_RATIO_SPREAD":
    case "CALL_BACKSPREAD":
    case "PUT_BACKSPREAD":
    case "COVERED_CALL":
    case "PROTECTIVE_PUT":
    case "COLLAR":
      return genericPayoff(strategy, legs, lotSize, spot);

    default: {
      const exhaustive: never = strategy;
      throw new Error(`Unhandled strategy type: ${exhaustive as string}`);
    }
  }
}

const STRESS_MOVES_PERCENT = [-10, -5, -2, -1, 1, 2, 5, 10];

/** P&L at expiry for fixed +-1/2/5/10% moves - the stress table risk gates and the UI read. */
export function computeStressScenarios(strategy: StrategyType, legs: StrategyLegDto[], lotSize: number, spot: number): StressScenarioDto[] {
  return STRESS_MOVES_PERCENT.map((movePercent) => ({
    movePercent,
    pnl: evaluatePnLAtPrice(strategy, legs, spot * (1 + movePercent / 100), lotSize),
  }));
}

/**
 * Standard options payoff math, deterministic given strikes/entry prices/lot size.
 */
export function computePayoff(
  strategy: StrategyType,
  legs: StrategyLegDto[],
  lotSize: number,
  spotPrice?: number,
  /** PRD §10's "expected move" input - omit when unavailable and computeExpectedMove degrades to null rather than guessing. */
  marketContext?: { averageIv: number | null; daysToExpiry: number } | null
): PayoffDto {
  // Shares already held are part of the payoff but not of what this trade pays or receives.
  const netPremiumPerShare = legs
    .filter((leg) => !leg.existingPosition)
    .reduce((sum, leg) => sum + (leg.action === "SELL" ? entryPrice(leg) : -entryPrice(leg)), 0);
  const coveredByHolding = legs.some((leg) => leg.existingPosition);
  const netPremium = netPremiumPerShare * lotSize;

  const currentSpot = spotPrice ?? legs[0]?.strike ?? 0;
  const averageIv = marketContext?.averageIv ?? null;
  const netGreeks = computeNetGreeks(legs, lotSize, { spot: currentSpot, fallbackIv: averageIv });
  const probabilityOfProfit = estimateProbabilityOfProfit(strategy, legs, currentSpot, averageIv ?? legs.find((leg) => leg.iv)?.iv ?? null);
  const curvePoints = generatePayoffCurve(strategy, legs, currentSpot, lotSize);
  const estimatedTransactionCost = estimateTransactionCost(legs, lotSize);
  const stressScenarios = computeStressScenarios(strategy, legs, lotSize, currentSpot);

  const { maxLoss, maxProfit, breakevens } = computeCorePayoff(strategy, legs, lotSize, currentSpot);
  const expectedMove = marketContext ? computeExpectedMove(currentSpot, marketContext.averageIv, marketContext.daysToExpiry) : null;

  // After round-trip costs - what the trade can actually make or lose.
  const netMaxProfit = maxProfit !== null ? Math.round((maxProfit - estimatedTransactionCost) * 100) / 100 : null;
  const netMaxLoss = maxLoss !== null ? Math.round((maxLoss + estimatedTransactionCost) * 100) / 100 : null;

  const worstStress = Math.min(0, ...stressScenarios.map((scenario) => scenario.pnl));
  const { profitZones, lossZones } = payoffZones(strategy, legs, lotSize, currentSpot, estimatedTransactionCost);
  const riskWarning =
    maxLoss === null
      ? "Unlimited-risk strategy: a sharp move against this position has no maximum loss cap, and your broker can call up additional margin as it moves further against you."
      : undefined;

  return {
    netPremium,
    maxLoss,
    maxProfit,
    netMaxProfit,
    netMaxLoss,
    breakevens,
    profitZones,
    lossZones,
    riskRewardRatio: netMaxProfit !== null && netMaxLoss !== null && netMaxLoss > 0 ? Math.max(0, netMaxProfit) / netMaxLoss : null,
    netGreeks,
    probabilityOfProfit,
    curvePoints,
    // Naked shorts: SPAN isn't simulated here, so use the worse of the
    // +-10% stress loss and a +-20% move as a conservative floor.
    // Overlays on held shares are covered: the shares are the collateral,
    // so only a net debit needs cash.
    marginRequired: coveredByHolding
      ? Math.round(Math.max(0, -netPremium) * 100) / 100
      : maxLoss !== null
        ? estimateMarginRequired(maxLoss, netPremium)
        : Math.round(
            Math.max(
              Math.abs(worstStress),
              Math.abs(Math.min(0, evaluatePnLAtPrice(strategy, legs, currentSpot * 0.8, lotSize), evaluatePnLAtPrice(strategy, legs, currentSpot * 1.2, lotSize)))
            ) * 100
          ) / 100,
    estimatedTransactionCost,
    stressScenarios,
    riskWarning,
    expectedMove,
    // V2.3 OPT-03: a multi-expiry structure (calendar / diagonal) has no exact expiry payoff - its numbers are a
    // model scenario estimate (back leg valued by Black-Scholes at the front expiry), not proven bounds.
    payoffBasis: legs.length > 0 && !isSameExpiry(legs) ? "SCENARIO_ESTIMATE" : "EXACT_EXPIRY",
  };
}

/**
 * Expected P&L at the earliest expiry (per `lotSize`, before transaction
 * costs) when the underlying follows a lognormal with `sigma` centred on the
 * FORWARD (spot grown at the risk-free rate) - the edge check (§12). Premiums
 * are priced around the forward, so centring on spot instead read every
 * call as overpriced and every put as cheap (a NIFTY 30-day ATM call showed
 * -20% "edge" at fair vol). With sigma = the option-implied vol this is ~0
 * apart from the fat-tail adjustment; the edge comes from pricing at IV
 * while the FORECAST vol (blended with realized) differs. Null without a
 * usable sigma or time.
 */
/**
 * Fat tails: index returns are not lognormal - large moves happen far more
 * often than a single normal allows (weekly NIFTY kurtosis is ~5-6, not 3).
 * The forecast is a variance-preserving two-regime mixture: most of the time
 * a calm regime, TAIL_WEIGHT of the time a regime TAIL_MULTIPLE x as
 * volatile, scaled so the total variance still equals sigma^2. Selling
 * premium no longer looks better than it is just because the model assumed
 * crashes away.
 */
const TAIL_WEIGHT = 0.1;
const TAIL_MULTIPLE = 2.5;

export function expectedValueAtExpiry(
  strategy: StrategyType,
  legs: StrategyLegDto[],
  lotSize: number,
  spot: number,
  sigma: number | null,
  now = Date.now(),
  rate?: number
): number | null {
  if (!sigma || sigma <= 0 || !(spot > 0) || legs.length === 0) return null;
  const timeYears = (evaluationTime(legs) - now) / MS_PER_YEAR;
  if (timeYears <= 0) return null;
  const pi = legPricingInputs(legs.find((leg) => leg.optionType !== "EQ") ?? legs[0], now, timeYears);
  // Risk-neutral forward carries the dividend yield: F = S e^((r - q) T).
  const carry = (rate ?? pi.rate) - pi.dividendYield;
  const calm = sigma / Math.sqrt(1 - TAIL_WEIGHT + TAIL_WEIGHT * TAIL_MULTIPLE ** 2);
  const regimes: Array<[number, number]> = [
    [1 - TAIL_WEIGHT, calm],
    [TAIL_WEIGHT, calm * TAIL_MULTIPLE],
  ];
  // The payoff is piecewise linear in price, so a 0.05-sigma grid is ample.
  const dz = 0.05;
  let ev = 0;
  let mass = 0;
  for (const [share, vol] of regimes) {
    const sigmaT = vol * Math.sqrt(timeYears);
    const forward = spot * Math.exp(carry * timeYears);
    for (let z = -6; z <= 6; z += dz) {
      const weight = share * normPdf(z) * dz;
      ev += evaluatePnLAtPrice(strategy, legs, forward * Math.exp(-0.5 * sigmaT * sigmaT + sigmaT * z), lotSize) * weight;
      mass += weight;
    }
  }
  return Math.round((ev / mass) * 100) / 100;
}

/**
 * The same expectation for a position CLOSED at `exitAt` instead of held to expiry - what a trader who holds for
 * days actually collects. Each leg still alive at the exit is marked at Black-Scholes with its own IV (the market's
 * pricing is assumed unchanged; a leg without one takes the legs' average) and closed across half its spread; a
 * leg that has expired settles at intrinsic. The underlying follows the same fat-tailed forecast, over
 * `varianceYears` of variance. Mark-to-market is smooth in price, so a coarser grid than the expiry payoff's will do.
 * Before charges, like expectedValueAtExpiry. Null without a sigma, a hold, or an IV to mark a live leg with.
 */
export function expectedValueAtExit(
  legs: StrategyLegDto[],
  lotSize: number,
  spot: number,
  sigma: number | null,
  exitAt: number,
  varianceYears: number,
  rate?: number
): number | null {
  if (!sigma || sigma <= 0 || !(spot > 0) || legs.length === 0 || !(varianceYears > 0)) return null;
  // An expiry's 15:30 IST close - the hold's own convention (holdingOutlook), so the exit and the expiry line up.
  const expiryOf = (leg: StrategyLegDto) => Date.parse(`${leg.expiry.slice(0, 10)}T10:00:00.000Z`);
  const ivs = legs.map((leg) => leg.iv).filter((iv): iv is number => typeof iv === "number" && iv > 0);
  const fallbackIv = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null;
  const alive = (leg: StrategyLegDto) => leg.optionType !== "EQ" && expiryOf(leg) > exitAt;
  if (legs.some((leg) => alive(leg) && !(leg.iv && leg.iv > 0) && fallbackIv === null)) return null;
  const exitSpread = legs.reduce(
    (sum, leg) => (alive(leg) && !leg.existingPosition && leg.bid !== null && leg.ask !== null && leg.bid > 0 && leg.ask >= leg.bid ? sum + ((leg.ask - leg.bid) / 2) * lotSize : sum),
    0
  );
  const pnlAt = (price: number) =>
    legs.reduce((sum, leg) => {
      let value: number;
      if (leg.optionType === "EQ") value = price;
      else {
        const intrinsic = leg.optionType === "CE" ? Math.max(0, price - leg.strike) : Math.max(0, leg.strike - price);
        const years = (expiryOf(leg) - exitAt) / MS_PER_YEAR;
        const pi = legPricingInputs(leg, exitAt, Math.max(0, years));
        value = years > 0 ? blackScholes({ optionType: leg.optionType, spot: price, strike: leg.strike, timeYears: years, iv: leg.iv && leg.iv > 0 ? leg.iv : (fallbackIv as number), rate: rate ?? pi.rate, dividendYield: pi.dividendYield })?.price ?? intrinsic : intrinsic;
      }
      return sum + (leg.action === "BUY" ? value - entryPrice(leg) : entryPrice(leg) - value) * lotSize;
    }, 0);

  const calm = sigma / Math.sqrt(1 - TAIL_WEIGHT + TAIL_WEIGHT * TAIL_MULTIPLE ** 2);
  // A leg settling at the exit puts a kink in the payoff - the expiry payoff's fine grid then; marks alone are smooth.
  const kinked = legs.some((leg) => leg.optionType !== "EQ" && !alive(leg));
  const [dz, limit] = kinked ? [0.05, 6] : [0.25, 5];
  let ev = 0;
  let mass = 0;
  for (const [share, vol] of [[1 - TAIL_WEIGHT, calm], [TAIL_WEIGHT, calm * TAIL_MULTIPLE]] as Array<[number, number]>) {
    const sigmaT = vol * Math.sqrt(varianceYears);
    const exitPi = legPricingInputs(legs.find((leg) => leg.optionType !== "EQ") ?? legs[0], exitAt, varianceYears);
    const forward = spot * Math.exp(((rate ?? exitPi.rate) - exitPi.dividendYield) * varianceYears);
    for (let z = -limit; z <= limit; z += dz) {
      const weight = share * normPdf(z) * dz;
      ev += pnlAt(forward * Math.exp(-0.5 * sigmaT * sigmaT + sigmaT * z)) * weight;
      mass += weight;
    }
  }
  return Math.round((ev / mass - exitSpread) * 100) / 100;
}

export interface StressTestScenarioDto {
  name: string;
  spotMovePercent: number;
  ivShiftPercent: number;
  /** Position P&L (INR) if this happened now and the position were closed. */
  pnl: number;
}

export interface StressTestDto {
  scenarios: StressTestScenarioDto[];
  worstPnl: number;
  worstScenario: string;
}

/**
 * Full stress test (§54): instant spot moves, IV shocks, spread widening,
 * a liquidity drop, gaps with an IV jump, and the expiry outcome at +/-1
 * sigma. Legs are repriced with Black-Scholes at their remaining time and
 * (shocked) IV; exits cross the spread. Legs with no IV at all fall back
 * to `fallbackIv`; with neither, the scenario uses intrinsic value.
 */
export function computeStressTest(
  strategy: StrategyType,
  legs: StrategyLegDto[],
  lotSize: number,
  spot: number,
  fallbackIv: number | null,
  now = Date.now(),
  rate?: number
): StressTestDto {
  const optionLegs = legs.filter((leg) => leg.optionType !== "EQ");
  const spreadOf = (leg: StrategyLegDto) => (leg.bid !== null && leg.ask !== null && leg.ask >= leg.bid ? leg.ask - leg.bid : entryPrice(leg) * 0.02);
  const valueOf = (leg: StrategyLegDto, s: number, ivShift: number) => {
    if (leg.optionType === "EQ") return s;
    const years = Math.max(0, (new Date(leg.expiry).getTime() - now) / MS_PER_YEAR);
    const intrinsic = leg.optionType === "CE" ? Math.max(0, s - leg.strike) : Math.max(0, leg.strike - s);
    const iv = leg.iv ?? fallbackIv;
    if (!iv || years <= 0) return intrinsic;
    const pi = legPricingInputs(leg, now, years);
    return blackScholes({ optionType: leg.optionType, spot: s, strike: leg.strike, timeYears: years, iv: Math.max(0.01, iv * (1 + ivShift / 100)), rate: rate ?? pi.rate, dividendYield: pi.dividendYield })?.price ?? intrinsic;
  };
  /** Close everything now; `exitCost` = extra paid per leg to get out (spread crossing, slippage). */
  const pnlNow = (spotMove: number, ivShift: number, exitCost: (leg: StrategyLegDto) => number = (leg) => spreadOf(leg) / 2) =>
    legs.reduce((sum, leg) => {
      const value = valueOf(leg, spot * (1 + spotMove / 100), ivShift);
      const cost = leg.optionType === "EQ" ? 0 : exitCost(leg);
      const pnl = leg.action === "BUY" ? value - cost - entryPrice(leg) : entryPrice(leg) - value - cost;
      return sum + pnl * lotSize;
    }, 0);

  const scenarios: StressTestScenarioDto[] = [];
  const add = (name: string, spotMovePercent: number, ivShiftPercent: number, pnl: number) =>
    scenarios.push({ name, spotMovePercent, ivShiftPercent, pnl: Math.round(pnl * 100) / 100 });

  for (const move of [-3, -2, -1, 1, 2, 3]) add(`Spot ${move > 0 ? "+" : ""}${move}%`, move, 0, pnlNow(move, 0));
  for (const shift of [-20, -10, 10, 20]) add(`IV ${shift > 0 ? "+" : ""}${shift}%`, 0, shift, pnlNow(0, shift));
  add("Spread widening (2x)", 0, 0, pnlNow(0, 0, (leg) => spreadOf(leg) * 1.5));
  add("Liquidity reduction (3x slippage)", 0, 0, pnlNow(0, 0, (leg) => spreadOf(leg) / 2 + entryPrice(leg) * (env.market.slippagePercent / 100) * 3));
  add("Gap down 3% + IV +20%", -3, 20, pnlNow(-3, 20, (leg) => spreadOf(leg)));
  add("Gap up 3% + IV +20%", 3, 20, pnlNow(3, 20, (leg) => spreadOf(leg)));

  const iv = fallbackIv ?? optionLegs.find((leg) => leg.iv)?.iv ?? null;
  const years = optionLegs.length ? Math.max(0, (evaluationTime(legs) - now) / MS_PER_YEAR) : 0;
  if (iv && years > 0) {
    const sigmaMove = iv * Math.sqrt(years) * 100;
    for (const sign of [-1, 1]) {
      add(`At expiry, spot ${sign > 0 ? "+" : "-"}1 sigma (${Math.round(sigmaMove * 100) / 100}%)`, sign * sigmaMove, 0, evaluatePnLAtPrice(strategy, legs, spot * (1 + (sign * sigmaMove) / 100), lotSize));
    }
  }
  const worst = scenarios.reduce((min, scenario) => (scenario.pnl < min.pnl ? scenario : min), scenarios[0]);
  return { scenarios, worstPnl: worst.pnl, worstScenario: worst.name };
}

export interface PriceZoneDto {
  /** null = extends without limit below / above. */
  from: number | null;
  to: number | null;
}

/**
 * §§42-43: the underlying price ranges at the earliest expiry where the
 * position makes / loses money AFTER round-trip costs, from a fine scan of
 * the real payoff (+-50% of spot). An edge zone that reaches the scan limit
 * is reported as open-ended.
 */
export function payoffZones(strategy: StrategyType, legs: StrategyLegDto[], lotSize: number, spot: number, costs = 0): { profitZones: PriceZoneDto[]; lossZones: PriceZoneDto[] } {
  if (!(spot > 0) || legs.length === 0) return { profitZones: [], lossZones: [] };
  const low = spot * 0.5;
  const high = spot * 1.5;
  const steps = 400;
  const step = (high - low) / steps;
  const pnlAt = (price: number) => evaluatePnLAtPrice(strategy, legs, price, lotSize) - costs;
  // Exact crossing between a sign change on the coarse grid.
  const crossing = (a: number, b: number) => {
    const signA = Math.sign(pnlAt(a)) || -1;
    for (let i = 0; i < 30; i++) {
      const mid = (a + b) / 2;
      if ((Math.sign(pnlAt(mid)) || -1) === signA) a = mid;
      else b = mid;
    }
    return (a + b) / 2;
  };
  const round = (value: number) => Math.round(value * 100) / 100;
  const profitZones: PriceZoneDto[] = [];
  const lossZones: PriceZoneDto[] = [];
  let zoneStart = low;
  let prevSign = Math.sign(evaluatePnLAtPrice(strategy, legs, low, lotSize) - costs) || -1;
  const close = (end: number, sign: number, openEnd: boolean) => {
    const zone = { from: zoneStart === low ? null : round(zoneStart), to: openEnd ? null : round(end) };
    (sign > 0 ? profitZones : lossZones).push(zone);
  };
  for (let i = 1; i <= steps; i++) {
    const price = low + i * step;
    const sign = Math.sign(evaluatePnLAtPrice(strategy, legs, price, lotSize) - costs) || -1;
    if (sign !== prevSign) {
      const at = crossing(price - step, price);
      close(at, prevSign, false);
      zoneStart = at;
      prevSign = sign;
    }
  }
  close(high, prevSign, true);
  return { profitZones, lossZones };
}

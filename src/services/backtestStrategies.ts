import { env } from "../config/env.js";
import { blackScholes } from "../utils/blackScholes.js";
import type { StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import type { PredictionDto } from "../models/prediction.model.js";
import { estimateTransactionCost, evaluatePnLAtPrice } from "./payoff.service.js";
import { STRATEGY_CATALOG, strategyBias } from "./strategyCatalog.js";
import { restrictionFor } from "./radarOutput.js";

/**
 * Radar spec §19 - every defined-risk strategy the Radar can recommend,
 * rebuilt synthetically on a historical day so it can be backtested:
 * strikes placed by the horizon's expected move (σ), premiums from
 * Black-Scholes at the day's IV, settled with the live payoff maths
 * (evaluatePnLAtPrice - back-month legs keep their time value).
 *
 * Restricted structures (§5) are excluded: they are never recommended, so
 * there is nothing to validate. Share overlays (covered call, protective
 * put, collar) are measured as the overlay only - the value they add over
 * just holding the shares, which is the decision the user actually makes.
 */

/** Lot used to turn per-order charges into a per-unit cost (same as the core backtest). */
const LOT = 75;
const BACK_MONTH_DAYS = 28;

export const SYNTHETIC_STRATEGIES = (Object.keys(STRATEGY_CATALOG) as StrategyType[]).filter((strategy) => !restrictionFor(strategy));

export type LegSpec = { action: "BUY" | "SELL"; optionType: "CE" | "PE"; at: number; back?: boolean };

/** Leg layout in σ units from ATM (at: +1 = one expected move above spot). */
export const LAYOUT: Partial<Record<StrategyType, LegSpec[]>> = {
  LONG_CALL: [{ action: "BUY", optionType: "CE", at: 0 }],
  LONG_PUT: [{ action: "BUY", optionType: "PE", at: 0 }],
  BULL_CALL_SPREAD: [{ action: "BUY", optionType: "CE", at: 0 }, { action: "SELL", optionType: "CE", at: 1 }],
  BEAR_PUT_SPREAD: [{ action: "BUY", optionType: "PE", at: 0 }, { action: "SELL", optionType: "PE", at: -1 }],
  BULL_PUT_SPREAD: [{ action: "SELL", optionType: "PE", at: -0.5 }, { action: "BUY", optionType: "PE", at: -1.5 }],
  BEAR_CALL_SPREAD: [{ action: "SELL", optionType: "CE", at: 0.5 }, { action: "BUY", optionType: "CE", at: 1.5 }],
  IRON_CONDOR: [
    { action: "SELL", optionType: "CE", at: 1 }, { action: "BUY", optionType: "CE", at: 1.5 },
    { action: "SELL", optionType: "PE", at: -1 }, { action: "BUY", optionType: "PE", at: -1.5 },
  ],
  IRON_BUTTERFLY: [
    { action: "SELL", optionType: "CE", at: 0 }, { action: "SELL", optionType: "PE", at: 0 },
    { action: "BUY", optionType: "CE", at: 1 }, { action: "BUY", optionType: "PE", at: -1 },
  ],
  BUTTERFLY: [{ action: "BUY", optionType: "CE", at: -1 }, { action: "SELL", optionType: "CE", at: 0 }, { action: "SELL", optionType: "CE", at: 0 }, { action: "BUY", optionType: "CE", at: 1 }],
  PUT_BUTTERFLY: [{ action: "BUY", optionType: "PE", at: 1 }, { action: "SELL", optionType: "PE", at: 0 }, { action: "SELL", optionType: "PE", at: 0 }, { action: "BUY", optionType: "PE", at: -1 }],
  LONG_STRADDLE: [{ action: "BUY", optionType: "CE", at: 0 }, { action: "BUY", optionType: "PE", at: 0 }],
  LONG_STRANGLE: [{ action: "BUY", optionType: "CE", at: 0.5 }, { action: "BUY", optionType: "PE", at: -0.5 }],
  CALL_BACKSPREAD: [{ action: "SELL", optionType: "CE", at: 0 }, { action: "BUY", optionType: "CE", at: 0.5 }, { action: "BUY", optionType: "CE", at: 0.5 }],
  PUT_BACKSPREAD: [{ action: "SELL", optionType: "PE", at: 0 }, { action: "BUY", optionType: "PE", at: -0.5 }, { action: "BUY", optionType: "PE", at: -0.5 }],
  CALENDAR_SPREAD: [{ action: "SELL", optionType: "CE", at: 0 }, { action: "BUY", optionType: "CE", at: 0, back: true }],
  DIAGONAL_SPREAD: [{ action: "SELL", optionType: "CE", at: 0.5 }, { action: "BUY", optionType: "CE", at: 0, back: true }],
  // Overlays on held shares - the share leg itself is common to "overlay" and "just hold", so it cancels out.
  COVERED_CALL: [{ action: "SELL", optionType: "CE", at: 1 }],
  PROTECTIVE_PUT: [{ action: "BUY", optionType: "PE", at: -1 }],
  COLLAR: [{ action: "BUY", optionType: "PE", at: -1 }, { action: "SELL", optionType: "CE", at: 1 }],
};

/**
 * Would the engine take this strategy on this day? Mirrors the live
 * bias reconciliation: directional structures only with a matching call,
 * range structures on NEUTRAL, long volatility only when options are cheap
 * (LOW_VOL regime) - the live engine's "cheap + expansion" condition.
 * Share overlays run on every decision day (they're a holding decision).
 */
export function wouldTake(strategy: StrategyType, prediction: Pick<PredictionDto, "direction">, regime: string | undefined): boolean {
  switch (strategyBias(strategy)) {
    case "UP":
      return prediction.direction === "UP";
    case "DOWN":
      return prediction.direction === "DOWN";
    case "NEUTRAL":
      return prediction.direction === "NEUTRAL";
    case "VOLATILITY":
      return Boolean(regime?.endsWith("_LOW_VOL"));
    case "HEDGE":
      return true;
  }
}

export interface SyntheticResult {
  /** Net P&L after charges + slippage, % of spot, one unit. */
  pnlPercent: number;
  grossPnlPercent: number;
  costPercent: number;
}

/** How a symbol's options are listed: NIFTY (and SENSEX) every week, everything else monthly. */
export type ExpiryCadence = "WEEKLY" | "MONTHLY";

const DAY_MS = 86_400_000;
const TUESDAY = 2;

/**
 * The first expiry a position held `holdDays` (calendar) from `decisionAt` can be bought in: the first Tuesday at or
 * after the exit for weekly contracts, the month's last Tuesday at or after the exit for monthly ones - NSE's current
 * expiry days, at the 15:30 IST close. Older history expired on Thursdays; the day or two that moves the contract's
 * life barely changes a multi-day hold.
 */
export function contractExpiryAt(decisionAt: number, holdDays: number, cadence: ExpiryCadence): number {
  const earliest = decisionAt + holdDays * DAY_MS;
  const day = new Date(earliest);
  const atClose = (date: Date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 10);
  if (cadence === "WEEKLY") {
    const ahead = (TUESDAY - day.getUTCDay() + 7) % 7;
    return atClose(new Date(atClose(day) + ahead * DAY_MS));
  }
  for (let monthOffset = 0; monthOffset < 3; monthOffset++) {
    const lastOfMonth = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + monthOffset + 1, 0));
    const back = (lastOfMonth.getUTCDay() - TUESDAY + 7) % 7;
    const expiry = atClose(new Date(lastOfMonth.getTime() - back * DAY_MS));
    if (expiry >= atClose(day)) return expiry;
  }
  return atClose(day);
}

/**
 * Pays premium to open (a net debit at the layout's standard strikes) - the side a too-low implied vol flatters:
 * premiums priced at realized vol are usually cheaper than what the market charges.
 */
export function isNetDebit(strategy: StrategyType): boolean {
  const layout = LAYOUT[strategy];
  if (!layout) return false;
  const spot = 100;
  const iv = 0.3;
  const years = 30 / 365;
  const net = layout.reduce((sum, spec) => {
    const strike = spot + spec.at * spot * iv * Math.sqrt(years);
    const price = blackScholes({ optionType: spec.optionType, spot, strike, timeYears: spec.back ? years + BACK_MONTH_DAYS / 365 : years, iv, rate: 0 })?.price ?? 0;
    return sum + (spec.action === "BUY" ? price : -price);
  }, 0);
  return net > 0;
}

/**
 * The trade as auto-pilot actually makes it (settleSynthetic `live`): bought in the contract `cadence` lists past
 * the hold, closed at the end of the hold at Black-Scholes value with `exitIv` (the IV that day; entry IV when not
 * recorded), and the bid-ask spread paid on both sides - `spreadPercent` of each leg's price, measured from recorded
 * quotes. Without it the old model applies: the options expire exactly at the horizon and are settled at intrinsic.
 */
export interface LiveTradeModel {
  cadence: ExpiryCadence;
  exitIv?: number | null;
  /** Full bid-ask spread as a fraction of the option's mid (0.04 = 4%), paid half on entry and half on exit. Null: env slippage. */
  spreadPercent?: number | null;
}

/** Opens `strategy` at the decision close and settles it at the exit close. Null when it can't be priced. */
export function settleSynthetic(input: { strategy: StrategyType; spot: number; exit: number; iv: number; decisionDate: string; horizonDays: number; lotSize?: number; live?: LiveTradeModel }): SyntheticResult | null {
  const layout = LAYOUT[input.strategy];
  const { spot, iv, live } = input;
  const lot = input.lotSize && input.lotSize > 0 ? input.lotSize : LOT;
  if (!layout || !(spot > 0) || !(iv > 0) || !(input.exit > 0)) return null;

  const decisionAt = new Date(`${input.decisionDate}T10:00:00.000Z`).getTime();
  const frontDays = input.horizonDays * (7 / 5);
  const exitAt = decisionAt + frontDays * DAY_MS;
  const frontAt = live ? contractExpiryAt(decisionAt, frontDays, live.cadence) : exitAt;
  const backAt = frontAt + BACK_MONTH_DAYS * 86_400_000;
  const sigma = spot * iv * Math.sqrt(frontDays / 365);
  const strikeStep = Math.max(0.05, Math.round(spot * 0.005 * 20) / 20);
  const strikeAt = (at: number) => Math.max(strikeStep, Math.round((spot + at * sigma) / strikeStep) * strikeStep);

  const legs: StrategyLegDto[] = [];
  for (const spec of layout) {
    const expiryAt = spec.back ? backAt : frontAt;
    const strike = strikeAt(spec.at);
    const premium = blackScholes({ optionType: spec.optionType, spot, strike, timeYears: (expiryAt - decisionAt) / (365 * 86_400_000), iv, rate: env.market.riskFreeRate })?.price;
    if (premium === undefined || !Number.isFinite(premium)) return null;
    const price = Math.max(0.05, premium);
    legs.push({
      action: spec.action, optionType: spec.optionType, strike, expiry: new Date(expiryAt).toISOString(), instrumentKey: "", symbol: "",
      ltp: price, entryPrice: price, bid: null, ask: null, volume: null, oi: null, lotSize: lot, iv,
    });
  }

  const charges = estimateTransactionCost(legs, lot) / lot;
  if (!live) {
    const gross = evaluatePnLAtPrice(input.strategy, legs, input.exit, 1);
    const slippage = legs.reduce((sum, leg) => sum + (leg.entryPrice ?? leg.ltp) * (env.market.slippagePercent / 100) * 2, 0);
    const cost = charges + slippage;
    const toPct = (value: number) => Math.round((value / spot) * 100 * 10000) / 10000;
    return { pnlPercent: toPct(gross - cost), grossPnlPercent: toPct(gross), costPercent: toPct(cost) };
  }

  // Closed at the end of the hold: each leg at what it's worth then - intrinsic if it has expired, otherwise
  // Black-Scholes for its remaining life at that day's IV.
  const exitIv = live.exitIv && live.exitIv > 0 ? live.exitIv : iv;
  const exitValue = (leg: StrategyLegDto) => {
    const intrinsic = leg.optionType === "CE" ? Math.max(0, input.exit - leg.strike) : Math.max(0, leg.strike - input.exit);
    const years = (new Date(leg.expiry).getTime() - exitAt) / (365 * DAY_MS);
    return years > 0 ? blackScholes({ optionType: leg.optionType as "CE" | "PE", spot: input.exit, strike: leg.strike, timeYears: years, iv: exitIv, rate: env.market.riskFreeRate })?.price ?? intrinsic : intrinsic;
  };
  const exitValues = legs.map(exitValue);
  const gross = legs.reduce((sum, leg, i) => sum + (leg.action === "BUY" ? exitValues[i] - (leg.entryPrice ?? leg.ltp) : (leg.entryPrice ?? leg.ltp) - exitValues[i]), 0);
  const halfSpread = (price: number) => (live.spreadPercent && live.spreadPercent > 0 ? (price * live.spreadPercent) / 2 : price * (env.market.slippagePercent / 100));
  // A leg that expired at the exit settles - no spread to cross on the way out.
  const spreadCost = legs.reduce((sum, leg, i) => sum + halfSpread(leg.entryPrice ?? leg.ltp) + (new Date(leg.expiry).getTime() > exitAt ? halfSpread(exitValues[i]) : 0), 0);
  const cost = charges + spreadCost;
  const toPct = (value: number) => Math.round((value / spot) * 100 * 10000) / 10000;
  return { pnlPercent: toPct(gross - cost), grossPnlPercent: toPct(gross), costPercent: toPct(cost) };
}

export interface PricingSample {
  /** strike / spot - 1, signed. */
  moneyness: number;
  modelled: number;
  mid: number;
  /** (ask - bid) / mid of the real quote. */
  spread: number;
}

export interface PricingBucket {
  bucket: string;
  samples: number;
  /** Median |modelled - mid| / mid. */
  medianAbsErrorPercent: number | null;
  /** Mean (modelled - mid) / mid: positive = the backtest overprices options (flatters sellers' costs / buyers' losses). */
  meanBiasPercent: number | null;
  medianQuotedSpreadPercent: number | null;
}

export interface PricingCheck {
  samples: number;
  skippedNoIv: number;
  overall: PricingBucket;
  byMoneyness: PricingBucket[];
  verdict: string;
}

function bucketOf(name: string, samples: PricingSample[]): PricingBucket {
  const median = (values: number[]) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return Math.round(sorted[Math.floor(sorted.length / 2)] * 10000) / 100;
  };
  const errors = samples.map((sample) => (sample.modelled - sample.mid) / sample.mid);
  return {
    bucket: name,
    samples: samples.length,
    medianAbsErrorPercent: median(errors.map(Math.abs)),
    meanBiasPercent: errors.length ? Math.round((errors.reduce((a, b) => a + b, 0) / errors.length) * 10000) / 100 : null,
    medianQuotedSpreadPercent: median(samples.map((sample) => sample.spread)),
  };
}

/**
 * How far the backtest's modelled premiums are from real recorded quotes
 * (MarketSnapshot), by moneyness. This is the measured size of the
 * "modelled, not real fills" caveat instead of an unquantified warning.
 */
export function summarizePricingErrors(samples: PricingSample[], skippedNoIv = 0): PricingCheck {
  const usable = samples.filter((sample) => sample.mid > 0 && Number.isFinite(sample.modelled));
  const overall = bucketOf("ALL", usable);
  const byMoneyness = [
    bucketOf("STRIKE_BELOW_SPOT (< -5%)", usable.filter((s) => s.moneyness < -0.05)),
    bucketOf("NEAR_ATM (±2%)", usable.filter((s) => Math.abs(s.moneyness) <= 0.02)),
    bucketOf("STRIKE_ABOVE_SPOT (> +5%)", usable.filter((s) => s.moneyness > 0.05)),
  ];
  const error = overall.medianAbsErrorPercent;
  const verdict =
    usable.length < 50
      ? `Only ${usable.length} recorded quotes - not enough to measure model error yet; it grows as the live feed records option snapshots.`
      : error !== null && error <= 10
        ? `Modelled premiums are within ${error}% of real mids (median) - backtest P&L is a reasonable estimate.`
        : `Modelled premiums miss real mids by ${error}% (median, bias ${overall.meanBiasPercent}%) - treat backtest P&L as directional evidence only.`;
  return { samples: usable.length, skippedNoIv, overall, byMoneyness, verdict };
}

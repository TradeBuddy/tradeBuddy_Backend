import type { RiskLevel, TraderType } from "@prisma/client";
import type { StrategyType } from "../models/strategy.model.js";
import { STRATEGY_CATALOG, maxLossLabel, poorlyBounded } from "./strategyCatalog.js";
import type { CandleInterval } from "../constants/candleIntervals.js";
import type { SignalStrategyId } from "./candleSignals.js";

/**
 * What each trader type may be offered on the radar. One table so the
 * rules can be tuned in one place (they came from a review with a trader
 * and are meant to be adjusted, not buried in the engine):
 *
 *  - Expiry bounds keep an option's life in line with how long the user
 *    actually holds: a swing trade must not expire mid-swing, a scalper
 *    lives in the nearest, most liquid expiry - a weekly on an index, the
 *    monthly on a stock (stocks list no weeklies, so a day cap would shut a
 *    scalper out of every stock for most of the month).
 *  - Strategy shape: calendars/diagonals earn from decay across two
 *    expiries over days (not an intraday trade), share-based structures
 *    (covered call, protective put, collar) are held to expiry, and
 *    unlimited-risk / higher-tier strategies don't belong in a
 *    capital-preservation profile.
 *
 * Which candles each type reads the market on is TIMEFRAME_PROFILES below.
 */
export interface TraderRule {
  label: string;
  /** Fewest days an expiry must have left. */
  minDaysToExpiry: number | null;
  /** Most days an expiry may have left. */
  maxDaysToExpiry: number | null;
  /** Only the underlying's nearest expiry, however far away it is. */
  nearestExpiryOnly: boolean;
  /**
   * The engine's five-minute prediction (today's move, VWAP, order book) can veto a directional trade when it is
   * uncertain or expects a range: right for trades that live in that window. Longer holds are judged on the daily
   * trend and their own timeframes (timeframeSignal) instead - a falling stock bouncing today is not a reason to
   * call a swing trade "no direction". A prediction pointing the other way still vetoes for every type.
   */
  shortTermReadGates: boolean;
  allowUnlimitedRisk: boolean;
  /** Calendars/diagonals - built across two expiries. */
  allowMultiExpiry: boolean;
  /** Covered call / protective put / collar - held against shares until expiry. */
  allowHoldingStrategies: boolean;
  /** Strategy risk tiers (STRATEGY_CATALOG riskTier) this type may be offered. */
  riskTiers: readonly RiskLevel[];
}

const ALL_TIERS: readonly RiskLevel[] = ["CONSERVATIVE", "MODERATE", "AGGRESSIVE"];

export const TRADER_RULES: Record<TraderType, TraderRule> = {
  SCALPER: {
    label: "Scalper",
    shortTermReadGates: true,
    minDaysToExpiry: null,
    maxDaysToExpiry: null,
    nearestExpiryOnly: true,
    allowUnlimitedRisk: true,
    allowMultiExpiry: false,
    allowHoldingStrategies: false,
    riskTiers: ALL_TIERS,
  },
  INTRADAY_TRADER: {
    label: "Intraday Trader",
    shortTermReadGates: true,
    minDaysToExpiry: null,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: true,
    allowMultiExpiry: false,
    allowHoldingStrategies: false,
    riskTiers: ALL_TIERS,
  },
  OPTIONS_TRADER: {
    label: "Options Trader",
    shortTermReadGates: true,
    minDaysToExpiry: null,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: true,
    allowMultiExpiry: true,
    allowHoldingStrategies: true,
    riskTiers: ALL_TIERS,
  },
  SWING_TRADER: {
    label: "Swing Trader",
    shortTermReadGates: false,
    minDaysToExpiry: 7,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: true,
    allowMultiExpiry: true,
    allowHoldingStrategies: true,
    riskTiers: ALL_TIERS,
  },
  SHORT_TERM_INVESTOR: {
    label: "Short-Term Investor",
    shortTermReadGates: false,
    minDaysToExpiry: 7,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: false,
    allowMultiExpiry: true,
    allowHoldingStrategies: true,
    riskTiers: ALL_TIERS,
  },
  POSITIONAL_TRADER: {
    label: "Positional Trader",
    shortTermReadGates: false,
    minDaysToExpiry: 21,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: false,
    allowMultiExpiry: true,
    allowHoldingStrategies: true,
    riskTiers: ALL_TIERS,
  },
  LONG_TERM_INVESTOR: {
    label: "Long-Term Investor",
    shortTermReadGates: false,
    // Stocks list only monthlies, so a 30-day floor shuts this profile out of every stock for the
    // last ~3 weeks of each cycle - including the safe defined-risk spreads/condors it is allowed.
    // 21 lets the nearest monthly through while still keeping enough life for a months-long holder.
    minDaysToExpiry: 21,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: false,
    allowMultiExpiry: true,
    allowHoldingStrategies: true,
    riskTiers: ["CONSERVATIVE", "MODERATE"],
  },
  CONSERVATIVE_INVESTOR: {
    label: "Conservative Investor",
    shortTermReadGates: false,
    minDaysToExpiry: 14,
    maxDaysToExpiry: null,
    nearestExpiryOnly: false,
    allowUnlimitedRisk: false,
    allowMultiExpiry: true,
    allowHoldingStrategies: true,
    riskTiers: ["CONSERVATIVE"],
  },
};

/**
 * How long each type holds a position - the horizon holdingOutlook.ts measures the expected move and probability of
 * profit over, instead of always to expiry:
 *
 *  - INTRADAY: `minutes` of trading time, never past the session close (null = until the close);
 *  - SWING: `days` calendar days, never past the earliest expiry (it becomes EXPIRY there);
 *  - EXPIRY: held to the earliest expiry.
 *
 * Share-based structures are held to expiry whatever the type. An Options Trader's hold follows the strategy:
 * premium selling and two-expiry structures earn their decay at expiry, debit and long-volatility trades are exited
 * within days. Starting points from the trading-style table, not fitted values.
 */
export type HoldingModel = "INTRADAY" | "SWING" | "EXPIRY";

export interface HoldingPeriod {
  model: HoldingModel;
  minutes: number | null;
  days: number | null;
}

const intraday = (minutes: number | null): HoldingPeriod => ({ model: "INTRADAY", minutes, days: null });
const swing = (days: number): HoldingPeriod => ({ model: "SWING", minutes: null, days });
const TO_EXPIRY: HoldingPeriod = { model: "EXPIRY", minutes: null, days: null };

export const HOLDING_PERIODS: Record<TraderType, HoldingPeriod> = {
  SCALPER: intraday(10),
  INTRADAY_TRADER: intraday(null),
  // Debit / long-volatility trades; holdingPeriodFor sends the rest to expiry.
  OPTIONS_TRADER: swing(3),
  SWING_TRADER: swing(7),
  SHORT_TERM_INVESTOR: swing(10),
  POSITIONAL_TRADER: swing(30),
  LONG_TERM_INVESTOR: TO_EXPIRY,
  CONSERVATIVE_INVESTOR: TO_EXPIRY,
};

export function holdingPeriodFor(traderType: TraderType, strategy: StrategyType): HoldingPeriod {
  const shape = STRATEGY_CATALOG[strategy];
  if (shape.requiresHolding) return TO_EXPIRY;
  if (traderType === "OPTIONS_TRADER" && (shape.shortVolatility || shape.needsBackMonth)) return TO_EXPIRY;
  return HOLDING_PERIODS[traderType];
}

/**
 * Candles a trader type reads the market on, in three roles:
 *
 *  - primary: the trend for the type's holding horizon - carries the most
 *    weight and is never reversed by one contrary lower-timeframe bar;
 *  - confirmation: the next timeframe up - confirms or challenges it and
 *    can hold back a new entry;
 *  - entry: times the entry (the type's buy/sell strategy turning in the
 *    trade's direction on closed bars) without redefining the trend.
 *
 * Starting points from a review with a trader, not proven-optimal settings
 * - admins override any field per type (StrategyConfig.timeframeProfiles)
 * without touching the engine. "4hour" is built from stored 1h candles
 * (timeframeAnalysis.ts aggregateFourHour); the rest are broker intervals.
 */
export type Timeframe = CandleInterval | "4hour";

export interface TimeframeProfile {
  primary: Timeframe;
  confirmation: Timeframe;
  entry: Timeframe;
  /** Intended holding period, as shown to the user. */
  horizon: string;
  /** Buy/sell strategy whose turn on the entry timeframe is the entry trigger. */
  entryStrategy: SignalStrategyId;
  /** Distinct closed entry bars the trigger must have held - one scan per candle, however often it's re-read. */
  entryConfirmBars: number;
  /** Share of the alignment score each role carries (sums to 1). */
  weights: { primary: number; confirmation: number; entry: number };
  /**
   * Confirmation timeframe trending against the primary: BLOCK holds every new entry at Watch; REDUCE only lowers
   * the score unless that opposing trend is strong.
   */
  confirmationConflict: "BLOCK" | "REDUCE";
}

const WEIGHTS = { primary: 0.5, confirmation: 0.3, entry: 0.2 };

export const DEFAULT_TIMEFRAME_PROFILES: Record<TraderType, TimeframeProfile> = {
  // The trading-style table sets primary (its "main chart") and entry; confirmation is the next timeframe up.
  // Tick data isn't stored, so a Scalper's "1m or tick" entry reads closed 1m bars.
  SCALPER: { primary: "1minute", confirmation: "5minute", entry: "1minute", horizon: "Seconds to minutes", entryStrategy: "supertrend", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "REDUCE" },
  INTRADAY_TRADER: { primary: "5minute", confirmation: "15minute", entry: "1minute", horizon: "Minutes to same day", entryStrategy: "supertrend", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "REDUCE" },
  SHORT_TERM_INVESTOR: { primary: "day", confirmation: "week", entry: "1hour", horizon: "Days to weeks", entryStrategy: "supertrend", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "BLOCK" },
  OPTIONS_TRADER: { primary: "15minute", confirmation: "1hour", entry: "5minute", horizon: "Minutes to weeks (by strategy)", entryStrategy: "supertrend", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "REDUCE" },
  SWING_TRADER: { primary: "4hour", confirmation: "day", entry: "1hour", horizon: "2 days to several weeks", entryStrategy: "macd", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "BLOCK" },
  POSITIONAL_TRADER: { primary: "day", confirmation: "week", entry: "4hour", horizon: "Weeks to months", entryStrategy: "maCross", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "BLOCK" },
  LONG_TERM_INVESTOR: { primary: "week", confirmation: "month", entry: "day", horizon: "Months to years", entryStrategy: "maCross", entryConfirmBars: 1, weights: WEIGHTS, confirmationConflict: "BLOCK" },
  CONSERVATIVE_INVESTOR: { primary: "week", confirmation: "month", entry: "day", horizon: "Years", entryStrategy: "maCross", entryConfirmBars: 2, weights: WEIGHTS, confirmationConflict: "BLOCK" },
};

/** History read per timeframe - enough closed bars for the trend read (and SMA200 where it's cheap). candleSync keeps it backfilled. */
export const TIMEFRAME_LOOKBACK_DAYS: Record<Timeframe, number> = { "1minute": 5, "3minute": 10, "5minute": 10, "15minute": 20, "30minute": 30, "1hour": 60, "4hour": 60, day: 400, week: 730, month: 3650 };

/** Approximate bar length in minutes - only for ordering timeframes and sizing look-backs. */
export const TIMEFRAME_MINUTES: Record<Timeframe, number> = {
  "1minute": 1, "3minute": 3, "5minute": 5, "15minute": 15, "30minute": 30, "1hour": 60, "4hour": 240, day: 1440, week: 7 * 1440, month: 30 * 1440,
};

export type TimeframeProfileOverrides = Partial<Record<TraderType, Partial<TimeframeProfile>>>;

/** Whether a profile's roles run entry <= primary <= confirmation and its weights are usable. */
export function profileProblem(profile: TimeframeProfile): string | null {
  const [e, p, c] = [profile.entry, profile.primary, profile.confirmation].map((tf) => TIMEFRAME_MINUTES[tf]);
  if (!(e <= p && p <= c)) return "timeframes must run entry <= primary <= confirmation";
  const { primary, confirmation, entry } = profile.weights;
  if ([primary, confirmation, entry].some((w) => !(w >= 0)) || primary + confirmation + entry <= 0) return "weights must be non-negative and not all zero";
  if (!(profile.entryConfirmBars >= 1)) return "entryConfirmBars must be at least 1";
  return null;
}

/**
 * One type's profile: the defaults with an admin's overrides on top. An override that leaves the profile unusable
 * (roles out of order) is ignored - `problem` says why - rather than half-applied.
 */
export function resolveTimeframeProfile(traderType: TraderType, overrides?: TimeframeProfileOverrides | null): { profile: TimeframeProfile; problem: string | null } {
  const base = DEFAULT_TIMEFRAME_PROFILES[traderType];
  const patch = overrides?.[traderType];
  if (!patch) return { profile: base, problem: null };
  const merged: TimeframeProfile = { ...base, ...patch, weights: { ...base.weights, ...(patch.weights ?? {}) } };
  const problem = profileProblem(merged);
  return problem ? { profile: base, problem } : { profile: merged, problem: null };
}

const TIMEFRAME_LABEL: Record<Timeframe, string> = { "1minute": "1m", "3minute": "3m", "5minute": "5m", "15minute": "15m", "30minute": "30m", "1hour": "1h", "4hour": "4h", day: "1D", week: "1W", month: "1M" };
/** "5m", "4h", "1D". */
export const intervalLabel = (interval: Timeframe) => TIMEFRAME_LABEL[interval] ?? interval;

/** Every entry timeframe + trigger strategy a trader type uses, keyed "5minute:supertrend" (default profiles). */
export const TIMEFRAME_KEYS = [...new Set(Object.values(DEFAULT_TIMEFRAME_PROFILES).map((p) => `${p.entry}:${p.entryStrategy}`))];

/** The trader types whose entry trigger is one TIMEFRAME_KEYS entry. */
export const traderTypesFor = (key: string) => (Object.keys(DEFAULT_TIMEFRAME_PROFILES) as TraderType[]).filter((type) => `${DEFAULT_TIMEFRAME_PROFILES[type].entry}:${DEFAULT_TIMEFRAME_PROFILES[type].entryStrategy}` === key);

/** Days until an expiry's 15:30 IST close - the same convention strategy.service uses. */
export function daysToExpiry(expiry: string, now: Date = new Date()): number {
  return (new Date(`${expiry.slice(0, 10)}T10:00:00.000Z`).getTime() - now.getTime()) / 86_400_000;
}

/**
 * Strategies auto-pilot may buy for a type although they sit above its risk tiers - the radar page still shows the
 * type only its own tiers. 3 Nov 2026 (owner's decision): every strategy proven for the 20-day hold of a Conservative
 * or Long-Term Investor was either AGGRESSIVE-tier (long straddle / strangle) or needs shares already held (covered
 * call, collar), so those accounts could never buy anything. Both are defined-risk - the most they can lose is the
 * premium paid - and auto-pilot still buys them only while proven (PROVEN_EDGE), one lot at a time.
 */
export const AUTO_PILOT_TIER_EXCEPTIONS: Partial<Record<TraderType, readonly StrategyType[]>> = {
  CONSERVATIVE_INVESTOR: ["LONG_STRADDLE", "LONG_STRANGLE"],
  LONG_TERM_INVESTOR: ["LONG_STRADDLE", "LONG_STRANGLE"],
};

export function hasAutoPilotTierException(traderType: TraderType | null | undefined): boolean {
  return Boolean(traderType && AUTO_PILOT_TIER_EXCEPTIONS[traderType]?.length);
}

/**
 * Why this trader type isn't offered this strategy at all, or null. Null traderType = not chosen = no rule.
 * `autoPilot`: the evaluation is auto-pilot's own (AUTO_PILOT_TIER_EXCEPTIONS apply).
 */
export function traderStrategyBlockReason(traderType: TraderType | null | undefined, strategy: StrategyType, options: { autoPilot?: boolean } = {}): string | null {
  if (!traderType) return null;
  const rule = TRADER_RULES[traderType];
  const profile = STRATEGY_CATALOG[strategy];
  if (poorlyBounded(profile) && !rule.allowUnlimitedRisk) {
    return `${profile.label} has ${maxLossLabel(profile)} - not offered to a ${rule.label}`;
  }
  if (profile.needsBackMonth && !rule.allowMultiExpiry) {
    return `${profile.label} earns from time decay across two expiries over days - not a ${rule.label} trade`;
  }
  if (profile.requiresHolding && !rule.allowHoldingStrategies) {
    return `${profile.label} is held against your shares until expiry - not a ${rule.label} trade`;
  }
  if (!rule.riskTiers.includes(profile.riskTier) && !(options.autoPilot && AUTO_PILOT_TIER_EXCEPTIONS[traderType]?.includes(strategy))) {
    const allowed = rule.riskTiers.map((tier) => tier.toLowerCase()).join(" or ");
    return `${profile.label} is rated ${profile.riskTier.toLowerCase()}-risk - a ${rule.label} is offered ${allowed}-risk strategies only`;
  }
  return null;
}

/** Why this expiry doesn't fit this trader type's holding period, or null. `nearest`: whether it's the underlying's nearest expiry (undefined = unknown, not checked). */
export function traderExpiryBlockReason(traderType: TraderType | null | undefined, days: number, nearest?: boolean): string | null {
  if (!traderType) return null;
  const rule = TRADER_RULES[traderType];
  if (rule.nearestExpiryOnly && nearest === false) {
    return `Not the nearest expiry - a ${rule.label} trades only the nearest, most liquid expiry`;
  }
  const shown = Math.max(0, Math.ceil(days));
  const dayWord = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  if (rule.minDaysToExpiry !== null && days < rule.minDaysToExpiry) {
    return `Expires in ${dayWord(shown)} - a ${rule.label} needs at least ${dayWord(rule.minDaysToExpiry)} to expiry`;
  }
  if (rule.maxDaysToExpiry !== null && days > rule.maxDaysToExpiry) {
    return `Expires in ${dayWord(shown)} - a ${rule.label} trades expiries within ${dayWord(rule.maxDaysToExpiry)}`;
  }
  return null;
}

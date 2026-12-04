import { env } from "../config/env.js";
import type { OptionChainRowDto } from "../models/optionChain.model.js";
import type { PredictionDto } from "../models/prediction.model.js";
import type { PayoffDto, SimilarCasesDto, StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import { entryPrice, evaluatePnLAtPrice, type StressTestDto } from "./payoff.service.js";
import { computeExpectedEdge, type EdgeHorizon } from "./opportunityRanking.js";
import { STRATEGY_CATALOG, isShortVolatility, strategyBias } from "./strategyCatalog.js";
import { SUPPORT_BUFFER } from "./strategyLegs.js";
import type { MarketStateDto } from "./marketState.service.js";
import { levelFrom, type ConfidenceLevel, type ReasonCode } from "./reasonCodes.js";
import { holdingTimeStop, planTimeStop } from "./planClock.js";
import { holdingOutlook, type HoldingOutlookDto } from "./holdingOutlook.js";
import { holdingPeriodFor } from "./traderProfile.js";
import type { TraderType } from "@prisma/client";

/**
 * Per-strategy HARD gates (rulebook §§12, 19-24, 27-32, 54). Each one either
 * passes or rejects with a standard reason code - a high score can never
 * override a failure here (§2).
 */
export interface GateFailure {
  code: ReasonCode;
  reason: string;
}

export interface EventMoveDto {
  event: string;
  /**
   * The EVENT's own priced move, % (expected absolute move on the event day):
   * the ATM straddle prices the whole period to expiry, so the ordinary
   * day-to-day movement of the other sessions is taken out first - see
   * eventImpliedMovePercent. Null when that can't be separated.
   */
  impliedMovePercent: number | null;
  /** Whole-expiry move the ATM straddle prices (straddle / spot), % - shown for context. */
  totalImpliedMovePercent?: number | null;
  /** Expected absolute move of an ORDINARY session from realized vol, % - the bar an event must clear to matter. */
  ordinaryDailyMovePercent?: number | null;
  /** Mean absolute close-to-close move on past events of the same category, %. */
  historicalMovePercent: number | null;
  historicalMaxPercent: number | null;
  sample: number;
}

export interface GateInput {
  strategy: StrategyType;
  legs: StrategyLegDto[];
  payoff: PayoffDto;
  lotSize: number;
  spot: number;
  marketState: MarketStateDto;
  support: number | null;
  resistance: number | null;
  /** 1-hour swing levels - strike placement for credit spreads checks against whichever level is nearer to spot. */
  intradaySupport?: number | null;
  intradayResistance?: number | null;
  daysToExpiry: number;
  minutesToClose: number | null;
  /** Live underlying speed (% per minute) - an expiry-day gate (§24). */
  underlyingVelocityPctPerMin?: number | null;
  /** Blended IV/RV forecast used for the premium-edge check; null = can't verify. */
  forecastVol: number | null;
  /** A high-impact event before this leg set's expiry, and how it has moved the market before. */
  eventBeforeExpiry: string | null;
  eventMove: EventMoveDto | null;
  similarCases: SimilarCasesDto | null;
  perTradeLossLimit: number;
  stressTest: StressTestDto;
  now: number;
  /** The user's hold, when it ends before expiry - the expected edge is then what closing at its end returns. */
  edgeHorizon?: EdgeHorizon | null;
}

const CREDIT_STRUCTURES: StrategyType[] = ["BULL_PUT_SPREAD", "BEAR_CALL_SPREAD", "IRON_CONDOR", "IRON_BUTTERFLY", "SHORT_STRANGLE", "SHORT_STRADDLE"];
const RANGE_STRUCTURES: StrategyType[] = ["IRON_CONDOR", "IRON_BUTTERFLY", "SHORT_STRANGLE", "SHORT_STRADDLE", "BUTTERFLY", "PUT_BUTTERFLY"];
const LONG_PREMIUM: StrategyType[] = ["LONG_CALL", "LONG_PUT", "LONG_STRADDLE", "LONG_STRANGLE", "CALL_BACKSPREAD", "PUT_BACKSPREAD"];
/** Credit / wing width below this is not worth the tail risk. */
const MIN_CREDIT_RATIO = 0.08;
/** Daily time decay above this share of the premium is too heavy for an outright option (ATM with < ~6 days left). */
const MAX_DAILY_THETA_SHARE = 0.08;
const STRONG_STATES = ["STRONG_BULL", "BULL", "STRONG_BEAR", "BEAR"];
/** Expiry day: underlying speed and quote width above these make short gamma unmanageable (§24). */
const EXPIRY_MAX_SPEED_PCT_PER_MIN = 0.05;
const EXPIRY_MAX_SPREAD_PCT = 3;

const fmt = (value: number) => Math.round(value * 100) / 100;
const shorts = (legs: StrategyLegDto[], type?: "CE" | "PE") => legs.filter((leg) => leg.action === "SELL" && leg.optionType !== "EQ" && (!type || leg.optionType === type)).map((leg) => leg.strike);
const longs = (legs: StrategyLegDto[], type?: "CE" | "PE") => legs.filter((leg) => leg.action === "BUY" && leg.optionType !== "EQ" && (!type || leg.optionType === type)).map((leg) => leg.strike);

export const isCreditStructure = (strategy: StrategyType) => CREDIT_STRUCTURES.includes(strategy);
export const isLongPremium = (strategy: StrategyType) => LONG_PREMIUM.includes(strategy);

/** Credit received per unit / widest wing - how much of the risk the premium pays for. */
export function creditRatio(legs: StrategyLegDto[], payoff: PayoffDto, lotSize: number): number | null {
  if (payoff.netPremium <= 0 || lotSize <= 0) return null;
  const widths = (["CE", "PE"] as const)
    .map((type) => {
      const s = shorts(legs, type);
      const l = longs(legs, type);
      return s.length && l.length ? Math.abs(l[0] - s[0]) : null;
    })
    .filter((width): width is number => width !== null && width > 0);
  if (!widths.length) return null;
  return payoff.netPremium / lotSize / Math.max(...widths);
}

/**
 * §63 execution quality: the side each leg trades against must show at
 * least the quantity this position needs (1 lot per leg entry, summed per
 * contract). Unreported depth is not treated as zero.
 */
export function depthFailure(legs: StrategyLegDto[]): GateFailure | null {
  const needed = new Map<string, { qty: number; available: number | null | undefined; label: string }>();
  for (const leg of legs) {
    if (leg.optionType === "EQ" || leg.existingPosition) continue;
    const key = `${leg.instrumentKey}:${leg.action}`;
    const available = leg.action === "BUY" ? leg.askQty : leg.bidQty;
    const entry = needed.get(key) ?? { qty: 0, available, label: `${leg.action} ${leg.strike} ${leg.optionType}` };
    entry.qty += leg.lotSize;
    needed.set(key, entry);
  }
  for (const { qty, available, label } of needed.values()) {
    if (typeof available === "number" && available < qty) return { code: "INSUFFICIENT_DEPTH", reason: `${label}: only ${available} available at the touch, needs ${qty}` };
  }
  return null;
}

/** The highest level below spot among those given (null/undefined/above-spot ignored). */
export function nearerBelow(spot: number, ...levels: Array<number | null | undefined>): number | null {
  const below = levels.filter((level): level is number => typeof level === "number" && level < spot);
  return below.length ? Math.max(...below) : null;
}
/** The lowest level above spot among those given. */
export function nearerAbove(spot: number, ...levels: Array<number | null | undefined>): number | null {
  const above = levels.filter((level): level is number => typeof level === "number" && level > spot);
  return above.length ? Math.min(...above) : null;
}

export function evaluateStrategyGates(g: GateInput): GateFailure | null {
  const { strategy, legs, payoff, spot, marketState: ms, support, resistance } = g;
  const depth = depthFailure(legs);
  if (depth) return depth;
  const em = payoff.expectedMove ?? null;
  const half = em ? (em.upperBound - em.lowerBound) / 2 : null;
  const vol = ms.volatility;
  const profile = STRATEGY_CATALOG[strategy];

  // §24 - expiry day: stricter, not forbidden.
  if (g.daysToExpiry < 1 && !profile.needsBackMonth) {
    if (g.minutesToClose !== null && g.minutesToClose < 60) return { code: "EXPIRY_RISK", reason: `Expiry day with ${g.minutesToClose} minutes left - no new positions this close to expiry` };
    if (isLongPremium(strategy)) return { code: "THETA_TOO_HIGH", reason: "Expiry day - long premium loses its remaining time value within hours" };
    const speed = Math.abs(g.underlyingVelocityPctPerMin ?? 0);
    if (speed >= EXPIRY_MAX_SPEED_PCT_PER_MIN) return { code: "EXPIRY_RISK", reason: `Expiry day with the underlying moving ${fmt(speed)}%/min - too fast to hold short gamma` };
    const wide = legs.find((leg) => leg.optionType !== "EQ" && leg.bid && leg.ask && ((leg.ask - leg.bid) / ((leg.ask + leg.bid) / 2)) * 100 > EXPIRY_MAX_SPREAD_PCT);
    if (wide) return { code: "SPREAD_TOO_WIDE", reason: `Expiry day - ${wide.strike} ${wide.optionType} quote is ${fmt(((wide.ask! - wide.bid!) / ((wide.ask! + wide.bid!) / 2)) * 100)}% wide (unstable book)` };
    const intradaySigma = em ? em.points : spot * 0.005;
    const threatened = shorts(legs).find((strike) => Math.abs(strike - spot) < 0.75 * intradaySigma);
    if (threatened !== undefined) return { code: "GAMMA_RISK_TOO_HIGH", reason: `Expiry day - short strike ${threatened} is within ${fmt(0.75 * intradaySigma)} points of spot (gamma risk)` };
  }

  // §§13-15, 30 - a range trade needs an intact range.
  if (RANGE_STRUCTURES.includes(strategy)) {
    const s = ms.structure.state;
    if (s.startsWith("BREAKOUT") || s.startsWith("FAILED")) return { code: "RANGE_UNSTABLE", reason: `Range conditions not intact (${ms.structure.detail})` };
  }

  switch (strategy) {
    case "LONG_CALL":
    case "LONG_PUT": {
      // §27 - outright premium needs strong direction, reasonable IV and bearable theta.
      if (!ms.trendState || !STRONG_STATES.includes(ms.trendState)) return { code: "NO_DIRECTIONAL_EDGE", reason: `Outright ${strategy === "LONG_CALL" ? "call" : "put"} needs a strong trend - trend is ${ms.trendState ?? "not established"}` };
      if ((vol.ivPercentile ?? 0) >= 70 || vol.pricing === "OVERPRICED") return { code: "IV_TOO_HIGH", reason: `IV too expensive for an outright option (percentile ${vol.ivPercentile ?? "?"}, IV/RV ${vol.ivRvRatio ?? "?"})` };
      const debit = Math.abs(payoff.netPremium);
      const theta = payoff.netGreeks?.theta ?? null;
      if (theta !== null && debit > 0 && Math.abs(theta) / debit > MAX_DAILY_THETA_SHARE) return { code: "THETA_TOO_HIGH", reason: `Time decay ${fmt((Math.abs(theta) / debit) * 100)}% of the premium per day` };
      // Same rule as the debit spreads: a known level before breakeven caps the move the premium needs.
      const breakeven = payoff.breakevens[0];
      if (strategy === "LONG_CALL" && resistance !== null && resistance > spot && breakeven !== undefined && resistance < breakeven) {
        return { code: "TARGET_BLOCKED", reason: `Resistance ${resistance} sits before the breakeven ${fmt(breakeven)}` };
      }
      if (strategy === "LONG_PUT" && support !== null && support < spot && breakeven !== undefined && support > breakeven) {
        return { code: "TARGET_BLOCKED", reason: `Support ${support} sits before the breakeven ${fmt(breakeven)}` };
      }
      break;
    }
    case "BULL_CALL_SPREAD":
    case "BEAR_PUT_SPREAD": {
      // §28 - balanced width: not so narrow the reward is tiny, not so wide the target is unreachable.
      if (!em || !half) return { code: "MISSING_DATA", reason: "Expected move unavailable - spread width can't be balanced" };
      const long = longs(legs)[0];
      const short = shorts(legs)[0];
      const width = Math.abs(short - long);
      if (width < 0.3 * half) return { code: "RISK_REWARD_TOO_LOW", reason: `Upper strike too close (width ${fmt(width)} < 30% of the expected move ${fmt(half)}) - limited reward` };
      const beyond = strategy === "BULL_CALL_SPREAD" ? short - spot : spot - short;
      if (beyond > 1.25 * half) return { code: "TARGET_TOO_FAR", reason: `Short strike ${short} is beyond 1.25x the expected move - inefficient capital use` };
      const breakeven = payoff.breakevens[0];
      if (strategy === "BULL_CALL_SPREAD" && resistance !== null && resistance > spot && breakeven !== undefined && resistance < breakeven) {
        return { code: "TARGET_BLOCKED", reason: `Resistance ${resistance} sits before the breakeven ${fmt(breakeven)}` };
      }
      if (strategy === "BEAR_PUT_SPREAD" && support !== null && support < spot && breakeven !== undefined && support > breakeven) {
        return { code: "TARGET_BLOCKED", reason: `Support ${support} sits before the breakeven ${fmt(breakeven)}` };
      }
      break;
    }
    case "BULL_PUT_SPREAD": {
      // §29 - the short put must sit below the nearest support, not on it. Nearest of the daily and 1-hour swing lows:
      // after a straight rally the last daily swing low can be 15% down, which would forbid every sensible strike.
      const level = nearerBelow(spot, support, g.intradaySupport);
      if (level === null) return { code: "MISSING_DATA", reason: "Support level unknown - short put placement can't be verified" };
      const short = shorts(legs, "PE")[0];
      if (short >= level * (1 - SUPPORT_BUFFER)) return { code: "SUPPORT_TOO_CLOSE", reason: `Short put ${short} is not safely below support ${level} (needs ${SUPPORT_BUFFER * 100}% clearance)` };
      break;
    }
    case "BEAR_CALL_SPREAD": {
      const level = nearerAbove(spot, resistance, g.intradayResistance);
      if (level === null) return { code: "MISSING_DATA", reason: "Resistance level unknown - short call placement can't be verified" };
      const short = shorts(legs, "CE")[0];
      if (short <= level * (1 + SUPPORT_BUFFER)) return { code: "RESISTANCE_TOO_CLOSE", reason: `Short call ${short} is not safely above resistance ${level}` };
      break;
    }
    case "IRON_CONDOR":
    case "SHORT_STRANGLE": {
      // §§30, 60 - the short strikes must sit outside the range the market is actually holding.
      if (support === null || resistance === null) return { code: "MISSING_DATA", reason: "Range boundaries unknown - can't prove the market is range-bound" };
      const shortCall = shorts(legs, "CE")[0];
      const shortPut = shorts(legs, "PE")[0];
      if (shortCall < resistance || shortPut > support) {
        return { code: "SHORT_STRIKES_INSIDE_RANGE", reason: `Short strikes ${shortPut}/${shortCall} sit inside the range ${support}-${resistance} - range too narrow for the premium` };
      }
      break;
    }
    case "BUTTERFLY":
    case "PUT_BUTTERFLY": {
      // §31 - required data, and a profit zone wide enough for the expected move.
      if (!em || !half) return { code: "MISSING_DATA", reason: "Expected move unavailable - can't size the butterfly's profit zone" };
      const [low, high] = [Math.min(...payoff.breakevens), Math.max(...payoff.breakevens)];
      if (payoff.breakevens.length >= 2 && high - low < 0.5 * 2 * half) {
        return { code: "PROFIT_ZONE_TOO_NARROW", reason: `Profit zone ${fmt(low)}-${fmt(high)} is under half the expected range (${em.lowerBound}-${em.upperBound})` };
      }
      break;
    }
    case "LONG_STRADDLE":
    case "LONG_STRANGLE": {
      // §§21, 32 - buying movement needs evidence it's coming, at a fair price.
      if (!g.eventBeforeExpiry && vol.expansionEvidence.length === 0) return { code: "NO_VOL_EXPANSION_EVIDENCE", reason: "No evidence that realized volatility will expand" };
      if (vol.pricing === "OVERPRICED") return { code: "PREMIUM_TOO_EXPENSIVE", reason: `Implied move already exceeds realized (IV/RV ${vol.ivRvRatio})` };
      break;
    }
    case "CALL_BACKSPREAD":
    case "PUT_BACKSPREAD":
      if (vol.pricing === "OVERPRICED") return { code: "IV_TOO_HIGH", reason: `Backspread owns net volatility - IV is rich (IV/RV ${vol.ivRvRatio})` };
      break;
    default:
      break;
  }

  // §§22-23 - an event before expiry: compare what's priced with what past events did.
  if (g.eventBeforeExpiry && !profile.requiresHolding) {
    const m = g.eventMove;
    const shortVol = isShortVolatility(strategy);
    // Every net-long-volatility structure, not just straddles: an outright option bought into the event pays its IV and loses it to the post-event crush (rulebook TEST 006/017).
    const longVol = LONG_PREMIUM.includes(strategy);
    // An event whose past occurrences moved this underlying no more than an ordinary session isn't an event for it.
    const immaterial =
      m && m.sample >= 3 && m.historicalMovePercent !== null && m.ordinaryDailyMovePercent !== null && m.ordinaryDailyMovePercent !== undefined &&
      m.historicalMovePercent <= m.ordinaryDailyMovePercent * EVENT_MATERIALITY_MULTIPLE;
    if ((shortVol || longVol) && !immaterial) {
      if (!m || m.historicalMovePercent === null || m.impliedMovePercent === null || m.sample < 3) {
        return { code: "EVENT_RISK", reason: `${g.eventBeforeExpiry} before expiry and no event-move history to size it against` };
      }
      if (shortVol && m.historicalMovePercent >= m.impliedMovePercent * 0.9) {
        return { code: "EVENT_RISK", reason: `${m.event}: past events moved ${m.historicalMovePercent}% (max ${m.historicalMaxPercent}%) vs ${m.impliedMovePercent}% priced - premium doesn't cover the event` };
      }
      if (longVol && m.impliedMovePercent > m.historicalMovePercent * 1.2) {
        return { code: "PREMIUM_TOO_EXPENSIVE", reason: `${m.event}: ${m.impliedMovePercent}% priced vs ${m.historicalMovePercent}% historical - the move is already paid for` };
      }
    }
  }

  // §§12, 19 - premium selling must be paid enough for the risk, after costs.
  if (isCreditStructure(strategy)) {
    const ratio = creditRatio(legs, payoff, g.lotSize);
    if (ratio !== null && ratio < MIN_CREDIT_RATIO) return { code: "PREMIUM_TOO_LOW", reason: `Credit is only ${fmt(ratio * 100)}% of the wing width (min ${MIN_CREDIT_RATIO * 100}%)` };
  }
  // §§12, 20, 56 - every new structure (not share overlays, which hedge an existing holding) must show an
  // expected edge after costs. The forecast is driftless: direction evidence has no validated edge, so a
  // debit trade only passes when its options are cheap relative to the forecast volatility.
  if (!profile.requiresHolding) {
    if (!g.forecastVol) return { code: "MISSING_DATA", reason: "Realized volatility unavailable - the expected edge can't be verified" };
    const edge = computeExpectedEdge({ strategy, legs, payoff, lotSize: g.lotSize, spot, forecastVol: g.forecastVol, stressTest: g.stressTest, now: g.now, horizon: g.edgeHorizon });
    const buffer = (env.strategy.edgeRiskBufferPercent / 100) * (edge?.risk ?? 0);
    if (!edge || edge.netEdge < buffer) {
      const over = g.edgeHorizon ? ` over your hold (${g.edgeHorizon.label.toLowerCase()}, closed across the spread)` : "";
      return {
        code: "EXPECTED_EDGE_BELOW_COSTS",
        reason: `Expected edge${over} ${edge ? `₹${fmt(edge.expectedValue)}` : "unknown"} (forecast vol ${fmt(g.forecastVol * 100)}%, fat-tailed) doesn't beat costs ₹${fmt(edge?.costs ?? 0)} + risk buffer ₹${fmt(buffer)}`,
      };
    }
  }

  // Historical evidence (§23 of the flow) - only a solid negative record is a hard stop.
  const cases = g.similarCases;
  if (cases && cases.decisiveSample >= 20 && cases.avgReturnOnRisk !== null && cases.avgReturnOnRisk < 0) {
    return { code: "HISTORICAL_EDGE_NEGATIVE", reason: `${cases.decisiveSample} similar past setups averaged ${fmt(cases.avgReturnOnRisk * 100)}% return on risk` };
  }

  // §§53-55 - per-trade risk and stress.
  const maxLoss = payoff.netMaxLoss ?? payoff.maxLoss;
  if (maxLoss !== null && maxLoss !== undefined && maxLoss > g.perTradeLossLimit) {
    return { code: "MAX_LOSS_TOO_HIGH", reason: `Maximum loss ₹${fmt(maxLoss)} exceeds the per-trade limit ₹${fmt(g.perTradeLossLimit)}` };
  }
  if (-g.stressTest.worstPnl > g.perTradeLossLimit * 1.5) {
    return { code: "MAX_LOSS_TOO_HIGH", reason: `Stress scenario "${g.stressTest.worstScenario}" loses ₹${fmt(-g.stressTest.worstPnl)} - beyond 1.5x the per-trade limit` };
  }
  return null;
}

/**
 * Cross-source data check (§3): the spot implied by put-call parity at the
 * ATM strike must agree with the spot feed. A material gap means one of the
 * two is wrong (stale index, bad chain) - nothing is traded on it.
 */
/**
 * `dividendAllowancePercent`: a stock about to go ex-dividend has options
 * priced off spot minus the dividend, so parity legitimately implies a LOWER
 * spot by about the dividend. That much downward gap is allowed for stocks
 * (HCLTECH read 1.26% below spot ahead of its quarterly dividend and was
 * wrongly treated as bad data); an implied spot ABOVE spot still gets only
 * the plain tolerance.
 */
export function parityCheck(rows: OptionChainRowDto[], spot: number, daysToExpiry: number, rate = env.market.riskFreeRate, tolerancePercent = env.strategy.parityTolerancePercent, dividendAllowancePercent = 0): { ok: boolean; impliedSpot: number | null; deviationPercent: number | null } {
  if (!(spot > 0) || daysToExpiry <= 0 || rows.length === 0) return { ok: true, impliedSpot: null, deviationPercent: null };
  const sorted = [...rows].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
  const mid = (q: { bid?: number | null; ask?: number | null } | null) => (q && q.bid && q.ask && q.ask >= q.bid && q.bid > 0 && (q.ask - q.bid) / ((q.ask + q.bid) / 2) < 0.05 ? (q.bid + q.ask) / 2 : null);
  for (const row of sorted.slice(0, 3)) {
    const call = mid(row.call);
    const put = mid(row.put);
    if (call === null || put === null) continue;
    const t = daysToExpiry / 365;
    const impliedSpot = (row.strike + (call - put) * Math.exp(rate * t)) * Math.exp(-rate * t);
    const signedPercent = (impliedSpot / spot - 1) * 100;
    const deviationPercent = Math.round(Math.abs(signedPercent) * 1000) / 1000;
    const ok = signedPercent <= tolerancePercent && signedPercent >= -(tolerancePercent + Math.max(0, dividendAllowancePercent));
    return { ok, impliedSpot: Math.round(impliedSpot * 100) / 100, deviationPercent };
  }
  return { ok: true, impliedSpot: null, deviationPercent: null };
}

/**
 * The event's own priced move out of a whole-expiry ATM straddle.
 * Straddle/spot ~ 0.8 x total sigma, and total variance = (sessions - 1) x
 * ordinary daily variance + event-day variance, so the event's expected
 * absolute move is sqrt(straddle^2 - (0.8 x daily sigma)^2 x (sessions - 1)),
 * with the ordinary daily sigma from realized volatility. Comparing the raw
 * straddle (~20 sessions of movement) to one past event day made every long
 * option look "already paid for" and every short-vol trade look covered.
 */
/** Expected absolute close-to-close move of an ordinary session, % (0.8 x daily sigma from realized vol). */
export function ordinaryDailyMovePercent(realizedVol: number | null): number | null {
  return realizedVol !== null && realizedVol > 0 ? Math.round(0.8 * (realizedVol / Math.sqrt(252)) * 100 * 100) / 100 : null;
}

/** An event is material for an underlying only if its past event days moved it clearly more than an ordinary session. */
export const EVENT_MATERIALITY_MULTIPLE = 1.2;

export function eventImpliedMovePercent(totalStraddlePercent: number | null, realizedVol: number | null, calendarDaysToExpiry: number): number | null {
  if (totalStraddlePercent === null || !(totalStraddlePercent > 0) || realizedVol === null || !(realizedVol > 0) || !(calendarDaysToExpiry > 0)) return null;
  const sessions = Math.max(1, Math.round((calendarDaysToExpiry * 5) / 7));
  const ordinaryDailyAbsMove = 0.8 * (realizedVol / Math.sqrt(252)) * 100;
  const eventVariance = totalStraddlePercent ** 2 - ordinaryDailyAbsMove ** 2 * (sessions - 1);
  return Math.round(Math.sqrt(Math.max(0, eventVariance)) * 100) / 100;
}

/** Implied event move: ATM straddle mid / spot, %. */
export function impliedStraddleMovePercent(rows: OptionChainRowDto[], spot: number): number | null {
  const atm = [...rows].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0];
  const price = (q: { bid?: number | null; ask?: number | null; ltp?: number | null } | null) => (q?.bid && q.ask ? (q.bid + q.ask) / 2 : q?.ltp ?? null);
  const call = price(atm?.call ?? null);
  const put = price(atm?.put ?? null);
  return call && put && spot > 0 ? Math.round(((call + put) / spot) * 10000) / 100 : null;
}

export interface ExitPlanDto {
  kind: "DEBIT" | "CREDIT";
  /** Premium paid (DEBIT) or received (CREDIT) per unit. */
  entryPerUnit: number;
  /** Model target P&L (INR) - deliberately below the maximum profit (§44). Radar spec Target 1. */
  targetPnl: number;
  /** Radar spec Target 2 - the fuller objective for any remainder kept after Target 1 (trailed, never held to expiry for the theoretical max). */
  target2Pnl: number;
  target2ValuePerUnit: number;
  /** Close when the position is worth this per unit (DEBIT: sell at; CREDIT: buy back at). */
  targetValuePerUnit: number;
  /** The underlying level the target is built from, when there is one. */
  targetUnderlying: number | null;
  /** Risk limit (negative INR) - exit here even if the thesis still looks fine. */
  stopPnl: number;
  stopValuePerUnit: number;
  /** §46 - reassess/exit if the move hasn't developed by then. */
  timeStopAt: string;
  timeStopRule: string;
  /** The position is closed at the time stop whatever its P&L (a scalp's minutes, an intraday square-off) - booked in profit, cut in loss. */
  timeStopHard?: boolean;
  /** The trader type's holding period this plan is built for, when it ends before expiry (targets and stop are measured over it). */
  holding?: { model: HoldingOutlookDto["model"]; label: string } | null;
  /** §47 - protect open profit instead of waiting for the theoretical maximum. */
  profitProtection: string[];
  /** Radar spec §17 - exit before/at a scheduled event this structure isn't built for. */
  eventExit: string;
  /** Radar spec §17 - option-specific exits: theta, IV, delta, gamma. */
  greekExits: string[];
  maxProfit: number | null;
  maxLoss: number | null;
  note: string;
}

export { planTimeStop } from "./planClock.js";

const BUTTERFLY_PLANS = new Set<StrategyType>(["BUTTERFLY", "PUT_BUTTERFLY", "IRON_BUTTERFLY"]);

export function buildExitPlan(input: {
  strategy: StrategyType;
  legs: StrategyLegDto[];
  payoff: PayoffDto;
  lotSize: number;
  spot: number;
  support: number | null;
  resistance: number | null;
  expiry: string;
  now: number;
  /** The user's trader type: the time stop, targets and stop follow its holding period when that ends before expiry. */
  traderType?: TraderType | null;
}): ExitPlanDto {
  const { strategy, legs, payoff, lotSize, spot } = input;
  const kind = payoff.netPremium > 0 ? "CREDIT" : "DEBIT";
  const entryPerUnit = Math.abs(payoff.netPremium) / Math.max(1, lotSize);
  const maxProfit = payoff.netMaxProfit ?? payoff.maxProfit;
  const maxLoss = payoff.netMaxLoss ?? payoff.maxLoss;
  const em = payoff.expectedMove ?? null;
  const lean = strategyBias(strategy);

  let targetPnl: number;
  let targetUnderlying: number | null = null;
  if (kind === "CREDIT") {
    // Standard premium-selling management: bank half the credit rather than hold to expiry for the rest.
    targetPnl = 0.5 * Math.abs(payoff.netPremium);
  } else {
    const technical =
      lean === "UP" ? Math.min(input.resistance ?? Infinity, em?.upperBound ?? Infinity) : lean === "DOWN" ? Math.max(input.support ?? -Infinity, em?.lowerBound ?? -Infinity) : null;
    targetUnderlying = technical !== null && Number.isFinite(technical) ? Math.round(technical * 100) / 100 : lean === "NEUTRAL" ? spot : null;
    const atTarget = targetUnderlying !== null ? evaluatePnLAtPrice(strategy, legs, targetUnderlying, lotSize) : null;
    const fallback = maxProfit !== null && maxProfit !== undefined ? 0.5 * maxProfit : Math.abs(payoff.netPremium);
    targetPnl = atTarget !== null && atTarget > 0 ? 0.6 * atTarget : fallback;
    if (maxProfit !== null && maxProfit !== undefined) targetPnl = Math.min(targetPnl, 0.8 * maxProfit);
    // Strategy-specific Target 1 (profit-booking rulebook §5) - one threshold does not fit every payoff shape.
    const debit = Math.abs(payoff.netPremium);
    if (strategy === "LONG_CALL" || strategy === "LONG_PUT") targetPnl = Math.min(Math.max(targetPnl, 0.4 * debit), 0.6 * debit);
    else if (lean === "VOLATILITY") targetPnl = 0.4 * debit;
    else if (BUTTERFLY_PLANS.has(strategy) && maxProfit !== null && maxProfit !== undefined) targetPnl = 0.3 * maxProfit;
  }
  targetPnl = Math.max(0, Math.round(targetPnl * 100) / 100);

  // Target 2: debit - the full modelled P&L at the technical target; credit - 75% of the credit. Never above 90% of max profit, never below Target 1.
  let target2Pnl: number;
  if (kind === "CREDIT") {
    target2Pnl = 0.75 * Math.abs(payoff.netPremium);
  } else {
    const atTarget = targetUnderlying !== null ? evaluatePnLAtPrice(strategy, legs, targetUnderlying, lotSize) : null;
    target2Pnl = atTarget !== null && atTarget > 0 ? atTarget : targetPnl * 1.5;
    if (lean === "VOLATILITY") target2Pnl = 0.9 * Math.abs(payoff.netPremium);
    else if (BUTTERFLY_PLANS.has(strategy) && maxProfit !== null && maxProfit !== undefined) target2Pnl = 0.5 * maxProfit;
  }
  if (maxProfit !== null && maxProfit !== undefined) target2Pnl = Math.min(target2Pnl, 0.9 * maxProfit);
  target2Pnl = Math.max(targetPnl, Math.round(target2Pnl * 100) / 100);

  const debitOrCredit = Math.abs(payoff.netPremium);
  let stopPnl = kind === "CREDIT" ? -debitOrCredit : -0.5 * debitOrCredit;
  if (maxLoss !== null && maxLoss !== undefined) stopPnl = Math.max(stopPnl, -maxLoss);
  stopPnl = Math.round(stopPnl * 100) / 100;

  const perUnit = (pnl: number) => Math.round((kind === "CREDIT" ? entryPerUnit - pnl / lotSize : entryPerUnit + pnl / lotSize) * 100) / 100;

  const base = planTimeStop(kind, input.expiry, input.now, strategy);
  const held = input.traderType ? holdingTimeStop(holdingPeriodFor(input.traderType, strategy), kind, input.now, base.timeStopAt) : null;
  const { timeStopAt, timeStopRule } = held ?? base;
  let holding: ExitPlanDto["holding"] = null;
  let holdingNote = "";
  if (held && input.traderType) {
    const outlook = holdingOutlook(input.traderType, { strategy, legs, spot, atmIv: null }, input.now);
    if (outlook) holding = { model: outlook.model, label: outlook.label };
    // A debit position is paid by the move, so over a hold shorter than expiry its targets and stop are the P&L a
    // 1-sigma move over that hold gives (after charges and the exit spread) - an expiry-sized target can't be
    // reached in ten minutes. A credit position keeps its credit-based targets; its hold is enforced by the clock.
    const move = outlook?.pnlAtMove;
    if (kind === "DEBIT" && move && (lean === "UP" || lean === "DOWN" || lean === "VOLATILITY")) {
      const favourable = lean === "UP" ? move.up : lean === "DOWN" ? move.down : Math.max(move.up, move.down);
      const adverse = lean === "UP" ? move.down : lean === "DOWN" ? move.up : null;
      if (favourable > 0) {
        targetPnl = Math.min(targetPnl, Math.round(0.6 * favourable * 100) / 100);
        target2Pnl = Math.max(targetPnl, Math.min(target2Pnl, Math.round(favourable * 100) / 100));
        holdingNote = ` Targets are sized to a 1-sigma move over your holding period (${outlook!.label.toLowerCase()}).`;
      } else {
        holdingNote = ` Over your holding period (${outlook!.label.toLowerCase()}) even a 1-sigma move doesn't cover the charges and spread - the targets assume a longer hold.`;
      }
      if (adverse !== null && adverse < 0) stopPnl = Math.max(stopPnl, Math.round(adverse * 100) / 100);
    }
  }

  const trail = kind === "CREDIT" ? 25 : 30;
  const profitProtection = [
    "Profit is measured after estimated round-trip charges.",
    "Once the net profit reaches half of Target 1 (and at least 3x the charges), you are alerted if it falls back to breakeven, or gives back a set share of its peak before Target 1 (35% by default).",
    `At Target 1: with 2+ lots, book half and let the rest trail ${trail}% below its peak (your setting); with 1 lot, book it - or hold on the trailing floor while the setup is intact.`,
    "If the price breaks through the plan's target level and holds beyond it for 15 minutes, the rest is not booked at the level - it rides the trailing floor.",
    "At Target 2, or most of a capped maximum profit, book the rest.",
    "Exit if the invalidation level breaks or the regime changes against the thesis, even in profit.",
    ...(kind === "CREDIT"
      ? ["Review if IV rises 20%+ from entry - the premium you sold is being repriced."]
      : lean === "VOLATILITY" || strategy === "LONG_CALL" || strategy === "LONG_PUT"
        ? ["Review if IV falls 20%+ from entry while the profit is under a quarter of Target 1 - the move is no longer being paid for."]
        : []),
  ];

  return {
    kind,
    entryPerUnit: Math.round(entryPerUnit * 100) / 100,
    targetPnl,
    targetValuePerUnit: perUnit(targetPnl),
    target2Pnl,
    target2ValuePerUnit: perUnit(target2Pnl),
    targetUnderlying,
    stopPnl,
    stopValuePerUnit: perUnit(stopPnl),
    timeStopAt,
    timeStopRule,
    ...(held ? { timeStopHard: held.timeStopHard } : {}),
    holding,
    profitProtection,
    eventExit:
      lean === "VOLATILITY"
        ? "Built for the event: exit in the first session after it - the IV crush that follows removes the remaining time value."
        : "From 15:00 IST the session before a HIGH-impact scheduled event (results, RBI, Budget) that lands before expiry: book or protect a profit, review a loss.",
    greekExits: [
      ...(kind === "CREDIT"
        ? [
            ...(strategy === "IRON_CONDOR" ? ["Review when a sold option's |delta| passes 0.30, or the price comes within half the remaining expected move of a sold strike - that side is being tested."] : []),
            ...(strategy === "IRON_BUTTERFLY" ? ["Review when the sold pair's net |delta| passes 0.30 - one side is being tested."] : []),
            strategy === "IRON_BUTTERFLY" || strategy === "SHORT_STRADDLE"
              ? "Exit if the sold pair's net |delta| rises above 0.40 - the sold options start at the money, so their combined delta is what shows the position turning directional against you."
              : "Exit if a sold option's |delta| rises above 0.40 - the position has turned directional against you.",
          ]
        : lean === "UP" || lean === "DOWN"
          ? [
              "Review if the bought option's |delta| falls below 0.15 - it no longer expresses the view.",
              "Review if daily time decay exceeds 5% of the position's value while the price hasn't moved your way.",
            ]
          : lean === "VOLATILITY"
            ? ["A leg's delta is not an exit reason here - a straddle or strangle is built to gain from a move either way; the IV and event rules govern it."]
            : []),
      "Inside the last 24 hours, with spot within 0.5% of a sold strike, decide before the close whether to exit - gamma makes small moves swing the result sharply.",
    ],
    maxProfit: maxProfit ?? null,
    maxLoss: maxLoss ?? null,
    note: `The target is a model exit, not the maximum profit - the maximum needs price to finish exactly in the best zone at expiry.${holdingNote}`,
  };
}

export interface ConfidenceLevelsDto {
  direction: ConfidenceLevel;
  volatility: ConfidenceLevel;
  execution: ConfidenceLevel;
  overall: ConfidenceLevel;
}

/** §57 - qualitative agreement per dimension; overall is the middle of the three (one weak leg can't hide behind two strong ones). */
export function confidenceLevels(input: { strategy: StrategyType; prediction: PredictionDto | null; marketState: MarketStateDto; executionScore: number | null }): ConfidenceLevelsDto {
  const lean = strategyBias(input.strategy);
  const p = input.prediction;
  const ts = input.marketState.trend?.trendScore ?? null;
  let direction: ConfidenceLevel;
  if (lean === "UP" || lean === "DOWN") {
    const agrees = p && ((lean === "UP" && p.direction === "UP") || (lean === "DOWN" && p.direction === "DOWN"));
    const trendAgrees = ts !== null && (lean === "UP" ? ts > 0 : ts < 0);
    direction = agrees && trendAgrees ? levelFrom(p?.directionConfidence ?? 0, 60, 35) : agrees || trendAgrees ? "MEDIUM" : "LOW";
  } else {
    direction = ts === null ? "LOW" : Math.abs(ts) < 0.12 ? "HIGH" : Math.abs(ts) < 0.25 ? "MEDIUM" : "LOW";
  }
  const pricing = input.marketState.volatility.pricing;
  const seller = isShortVolatility(input.strategy) || isCreditStructure(input.strategy);
  const volatility: ConfidenceLevel =
    pricing === null ? "LOW" : pricing === "FAIR" ? "MEDIUM" : (pricing === "OVERPRICED") === seller ? "HIGH" : "LOW";
  const execution = levelFrom(input.executionScore, 70, 45);
  const order: ConfidenceLevel[] = ["LOW", "MEDIUM", "HIGH"];
  const sorted = [direction, volatility, execution].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return { direction, volatility, execution, overall: sorted[1] };
}

/** Per-trade loss limit (INR) by the user's risk level. */
export function perTradeLossLimit(riskLevel: string | null | undefined): number {
  const r = env.risk;
  return riskLevel === "CONSERVATIVE" ? r.maxLossPerTradeConservative : riskLevel === "AGGRESSIVE" ? r.maxLossPerTradeAggressive : r.maxLossPerTradeModerate;
}

export { entryPrice };

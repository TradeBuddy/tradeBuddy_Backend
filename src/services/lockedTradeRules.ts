import { entrySpreadCost, spreadGrace } from "./signalQuality.js";
import type { ExitPlanDto } from "./strategyGates.js";
import type { MarketStateDto } from "./marketState.service.js";
import type { OpportunityResponseDto, ScoredOpportunityDto, StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import { strategyBias } from "./strategyCatalog.js";
import { riskConsumption, type PositionStatus } from "./readinessPolicy.js";
import type { PredictionReading } from "./predictionCache.js";
import { butterflyTimeStop, istTimeOn } from "./planClock.js";

/**
 * Locked-trade monitoring rules - pure functions only (no I/O, no clock),
 * so every alert condition, status and P&L figure is unit-testable.
 *
 * Three ideas run through this file:
 * - The original recommendation is frozen at lock time (buildLockSnapshot)
 *   and only ever compared against - never rewritten.
 * - Money figures use executable prices (sell at bid / buy back at ask).
 *   A position with no executable price or stale quotes has NO P&L for rule
 *   purposes, so nothing profitable is ever claimed from bad data.
 * - Each alert condition is an "episode": it alerts once when it becomes
 *   true and stays quiet until it has clearly reset (hysteresis) and the
 *   cooldown has passed. Alert ids derive from the episode, so a repeated
 *   or concurrent pass can never create the same alert twice.
 */

export type TradeState = "IDEA" | "ENTERED" | "EXITED";
export type MonitorStatus =
  | "MONITORING"
  | "IMPROVING"
  | "PROFIT_TARGET_REACHED"
  | "WEAKENING"
  | "REVIEW_REQUIRED"
  | "INVALID"
  | "EXPIRY_APPROACHING"
  | "DATA_STALE"
  | "PAUSED"
  | "EXPIRED"
  | "CLOSED"
  | "ARCHIVED";
export type AlertSeverity = "INFO" | "WARNING" | "HIGH" | "CRITICAL";
export type AlertRule =
  | "PROFIT_TARGET"
  | "PROFIT_PROTECTION_ARMED"
  | "PROFIT_GIVEBACK"
  | "ADVERSE_MOVE"
  | "DIRECTION_CHANGED"
  | "SCORE_DROP"
  | "EDGE_BELOW"
  | "RISK_REWARD_WORSE"
  | "LEG_ILLIQUID"
  | "IV_GREEKS_SHIFT"
  | "LOSS_APPROACHING"
  /** V2.3 MON-04: planned-risk use reached RISK_INCREASING_PCT - informational, the stop still applies. */
  | "RISK_INCREASING"
  | "MAX_LOSS_NEAR"
  | "STOP_HIT"
  | "STRATEGY_INVALID"
  | "EVENT_CHANGED"
  | "EXPIRY_REMINDER"
  | "DATA_STALE"
  | "ALTERNATIVE_AVAILABLE"
  | "EXPIRED"
  | "RISK_PROFILE_CHANGED"
  | "BIG_MOVE"
  | "PREDICTION_REVERSED"
  | "PREDICTION_WEAKENED"
  | "CONFIDENCE_DROP"
  | "USER_RISK_LIMIT"
  | "RISK_EXPOSURE"
  | "REWARD_TOO_SMALL"
  | "EXPIRY_RISK"
  | "TIME_STOP"
  /** A retail cash short must be covered the same day (NSE intraday). */
  | "INTRADAY_SQUARE_OFF"
  | "EXPIRY_DAY"
  | "TARGET_2"
  | "BREAKEVEN_STOP"
  | "TRAIL_STOP"
  | "GAP_OPEN"
  | "IV_AGAINST"
  | "EVENT_AHEAD"
  | "EVENT_PASSED"
  | "PREMIUM_LAGGING"
  | "LEVEL_REACHED"
  | "SHORT_DELTA"
  | "GREEK_REVIEW"
  | "PORTFOLIO_LOSS"
  | "PORTFOLIO_PROFIT"
  | "PORTFOLIO_GIVEBACK"
  | "CORRELATED"
  | "LEVEL_BROKEN"
  | "TESTED_SIDE"
  | "CONTRACT_CHANGED"
  | "LEGGED"
  | "PORTFOLIO_EXPOSURE"
  | "ODDS_FALLEN";

/**
 * What the monitor suggests the user does - decision support, never an order. NO_DATA = prices not fresh enough to say.
 * EXIT = a rule of the plan itself says close. BOOK_FULL / BOOK_PARTIAL = take all / part of the profit.
 * PROTECT_PROFIT = a protection level (breakeven, trailing floor, give-back) was crossed - close to keep what is left.
 */
export type RecommendationAction = "HOLD" | "EXIT" | "BOOK_FULL" | "PROTECT_PROFIT" | "BOOK_PARTIAL" | "REVIEW_EXIT" | "COMPARE_ALTERNATIVES" | "RISK_WARNING" | "EXPIRY_WARNING" | "INVALIDATED" | "NO_DATA";

export type LockKind = "STRATEGY" | "LEG" | "STOCK";

export const SEVERITY_ORDER: AlertSeverity[] = ["INFO", "WARNING", "HIGH", "CRITICAL"];
/** Version of this rule set - stamped on every lock and every evaluation, so a result can be traced to the rules that produced it. */
export const RULESET_VERSION = "2026.10.21-live-review-4";
export const ACTIVE_MONITOR_STATUSES: MonitorStatus[] = ["MONITORING", "IMPROVING", "PROFIT_TARGET_REACHED", "WEAKENING", "REVIEW_REQUIRED", "INVALID", "EXPIRY_APPROACHING", "DATA_STALE"];
export const INDEX_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50", "SENSEX", "BANKEX"]);

const BULL = ["STRONG_BULL", "BULL", "MILD_BULL", "NEUTRAL_BULL"];
const BEAR = ["STRONG_BEAR", "BEAR", "MILD_BEAR", "NEUTRAL_BEAR"];

/** Does the current market state contradict the thesis the trade was opened on? */
export function thesisBroken(lean: string, state: MarketStateDto | null): string | null {
  if (!state) return null;
  const s = state.state;
  const structure = state.structure.state;
  if (lean === "UP" && (BEAR.includes(s) || structure === "BREAKOUT_DOWN" || structure === "FAILED_BREAKOUT_UP")) return `REGIME CHANGED - market is now ${s} (${structure}); bullish thesis invalidated`;
  if (lean === "DOWN" && (BULL.includes(s) || structure === "BREAKOUT_UP" || structure === "FAILED_BREAKOUT_DOWN")) return `REGIME CHANGED - market is now ${s} (${structure}); bearish thesis invalidated`;
  if (lean === "NEUTRAL" && (structure === "BREAKOUT_UP" || structure === "BREAKOUT_DOWN" || s.startsWith("STRONG_"))) return `REGIME CHANGED - ${structure === "BREAKOUT_UP" || structure === "BREAKOUT_DOWN" ? `confirmed ${structure.toLowerCase().replace("_", " ")}` : s}; range thesis invalidated`;
  // Panic is a sharp fall: it breaks a bullish or a range thesis. A bearish, volatility or hedge position is what it pays.
  if (s === "PANIC" && (lean === "UP" || lean === "NEUTRAL")) return `REGIME CHANGED - panic conditions; ${lean === "UP" ? "bullish" : "range"} thesis invalidated`;
  return null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Prices must stay stale this long before it is worth an alert. */
export const STALE_ALERT_AFTER_MS = 2 * MINUTE;
/** New hard-risk episodes bypass notification cooldown, but remain deduplicated while active. */
const CRITICAL_EPISODE_RULES = new Set<AlertRule>(["STOP_HIT", "USER_RISK_LIMIT", "MAX_LOSS_NEAR", "STRATEGY_INVALID", "DATA_STALE"]);
/** NSE options expire at 15:30 IST = 10:00 UTC on the expiry date. */
const EXPIRY_UTC_TIME = "T10:00:00.000Z";

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

export interface AlertPrefs {
  /** Smallest severity that pops up on screen (everything is still kept in history). */
  popupMinSeverity: AlertSeverity;
  /** Minimum gap before the same rule on the same trade can alert again. */
  cooldownMinutes: number;
  /** Radar score fall (points) vs the locked score that counts as material. */
  scoreDropPoints: number;
  /** Profit protection arms once the peak reaches this share of the target. */
  protectArmFraction: number;
  /** Once armed, alert when this % of the peak profit has been given back. */
  giveBackPercent: number;
  /** Underlying move against the strategy (%) that alerts. */
  adverseMovePercent: number;
  /** Mean option-leg IV change (%) vs lock that alerts. */
  ivChangePercent: number;
  /** A leg's bid/ask spread (% of mid) above this counts as illiquid. */
  maxSpreadPercent: number;
  /** Quotes older than this (during market hours) are stale. */
  staleAfterSeconds: number;
  /** A P&L swing of this % of the position's risk within 30 minutes is a "big move". */
  bigMovePercent: number;
  /** LOW = fewer alerts (thresholds x1.5), HIGH = more (x0.7). Safety alerts are never scaled. */
  sensitivity: "LOW" | "MEDIUM" | "HIGH";
  /** Fall in the model's probability for the position's direction (percentage points) that alerts. */
  confidenceDropPoints: number;
  /** Your own max acceptable loss on one position (INR); 0/null = only the plan's risk limit. */
  maxAcceptableLoss: number | null;
  /** While in profit: alert when the remaining reward is below this multiple of the remaining risk. */
  minRemainingRewardRisk: number;
  /** Suggest other setups (same or other underlyings) when a position weakens. */
  includeAlternatives: boolean;
  /** A prediction change must hold this long before it alerts (no alert on a one-scan flicker). */
  predictionPersistSeconds: number;
  /**
   * Where alerts go. popup = in-app (always on); browser = the browser's notification while the tab is in the background;
   * telegramChatId / webhookUrl = external channels for alerts at or above externalMinSeverity (alertChannels.service.ts).
   */
  channels: { popup: boolean; browser: boolean; telegramChatId?: string | null; webhookUrl?: string | null; externalMinSeverity?: AlertSeverity };
  /** Opt-in: the Options Radar's "What to buy now" BUY / SELL messages on the external channels (radarSignals.service). */
  radarSignalAlerts?: boolean;
  /** Single-leg locks have no strategy plan: target and stop as % of the premium. */
  legTargetPercent: number;
  legStopPercent: number;
  /** Stop for a SOLD single leg (% of the premium received) - wider than a bought leg's: its risk is not capped by the premium. */
  legStopPercentSold: number;
  /** Profit-protection rules (breakeven, trailing floor, give-back) must hold this long before they alert - no exit on one tick. */
  protectConfirmMinutes: number;
  /** Day's realised + open net loss (INR) that warns on every open position; null = the platform's daily risk budget. */
  dailyLossLimit: number | null;
  /** Day's realised + open net profit (INR) at which booking is suggested; null = off. */
  dailyProfitGoal: number | null;
  /** Past Target 1 a debit / credit position's net profit trails this % below its peak. */
  trailPercentDebit: number;
  trailPercentCredit: number;
  /** Once the daily profit goal is reached, the day's total trails this % below its peak. */
  dayTrailPercent: number;
  /** Reminders this many hours before the earliest leg's expiry. */
  expiryReminderHours: number[];
}

const BASE_PREFS: AlertPrefs = {
  popupMinSeverity: "WARNING",
  cooldownMinutes: 15,
  scoreDropPoints: 15,
  protectArmFraction: 0.5,
  giveBackPercent: 35,
  adverseMovePercent: 1.5,
  ivChangePercent: 20,
  maxSpreadPercent: 15,
  /** Widen to 180s: OTM option legs can go minutes without a trade tick during low-activity periods.
   *  60s triggered false DATA_STALE flags and unnecessarily froze P&L on perfectly live positions. */
  staleAfterSeconds: 180,
  bigMovePercent: 25,
  sensitivity: "MEDIUM",
  confidenceDropPoints: 15,
  maxAcceptableLoss: null,
  minRemainingRewardRisk: 0.25,
  includeAlternatives: true,
  predictionPersistSeconds: 60,
  channels: { popup: true, browser: false },
  legTargetPercent: 50,
  legStopPercent: 50,
  legStopPercentSold: 100,
  protectConfirmMinutes: 3,
  dailyLossLimit: null,
  dailyProfitGoal: null,
  trailPercentDebit: 30,
  trailPercentCredit: 25,
  dayTrailPercent: 30,
  expiryReminderHours: [48, 24, 4, 1],
};

/**
 * Defaults per risk level - a conservative profile hears about deterioration
 * sooner. Hard safety checks (stale data, risk limit, invalidation, max loss)
 * are not preferences and apply identically to every profile.
 */
export function alertPrefsFor(riskLevel: string | null | undefined, stored?: Partial<AlertPrefs> | null): AlertPrefs {
  const byRisk: Partial<AlertPrefs> =
    riskLevel === "CONSERVATIVE"
      ? { scoreDropPoints: 10, giveBackPercent: 30, adverseMovePercent: 1, bigMovePercent: 20, expiryReminderHours: [72, 48, 24, 4, 1] }
      : riskLevel === "AGGRESSIVE"
        ? { scoreDropPoints: 20, giveBackPercent: 50, adverseMovePercent: 2, bigMovePercent: 35, expiryReminderHours: [24, 4, 1] }
        : {};
  const merged: AlertPrefs = { ...BASE_PREFS, ...byRisk };
  if (stored) {
    for (const [key, value] of Object.entries(stored) as Array<[keyof AlertPrefs, unknown]>) {
      if (value !== undefined && value !== null) (merged as unknown as Record<string, unknown>)[key] = value;
    }
  }
  merged.expiryReminderHours = [...new Set(merged.expiryReminderHours)].filter((h) => h > 0).sort((a, b) => b - a);
  return merged;
}

/** Applies the sensitivity to the "noticeable change" thresholds only - risk limits, stale data and invalidation are untouched. */
export function applySensitivity(prefs: AlertPrefs): AlertPrefs {
  const k = prefs.sensitivity === "LOW" ? 1.5 : prefs.sensitivity === "HIGH" ? 0.7 : 1;
  if (k === 1) return prefs;
  return {
    ...prefs,
    scoreDropPoints: prefs.scoreDropPoints * k,
    giveBackPercent: Math.min(95, prefs.giveBackPercent * k),
    adverseMovePercent: prefs.adverseMovePercent * k,
    ivChangePercent: prefs.ivChangePercent * k,
    bigMovePercent: prefs.bigMovePercent * k,
    confidenceDropPoints: prefs.confidenceDropPoints * k,
  };
}

/** Direction a lock needs: single legs and stock setups included. */
export function leanOf(strategy: string): ReturnType<typeof strategyBias> {
  switch (strategy) {
    case "SHORT_CALL":
    case "CASH_EQUITY_SHORT":
      return "DOWN";
    case "SHORT_PUT":
    case "CASH_EQUITY_LONG":
      return "UP";
    default:
      return strategyBias(strategy as StrategyType);
  }
}

/** Per-trade overrides of the exit plan's thresholds (INR, for the whole position). */
export interface TradeRules {
  targetPnl?: number | null;
  protectArmPnl?: number | null;
  giveBackPercent?: number | null;
  lossAlertPnl?: number | null;
  expiryReminderHours?: number[] | null;
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export interface LockSnapshot {
  version: 1;
  lockedAt: string;
  /** Feed time of the data the recommendation was computed from. */
  dataTimestamp: string | null;
  opportunityKey: string;
  underlyingSymbol: string;
  strategy: StrategyType;
  expiry: string | null;
  spot: number | null;
  legs: StrategyLegDto[];
  entry: { kind: "DEBIT" | "CREDIT" | null; entryPerUnit: number | null; netPremium: number };
  score: number;
  status: string;
  radarStatus: string | null;
  confidenceLevel: "HIGH" | "MEDIUM" | "LOW" | null;
  confidenceLevels: ScoredOpportunityDto["confidenceLevels"] | null;
  confidence: ScoredOpportunityDto["confidence"] | null;
  direction: string | null;
  marketState: string | null;
  regime: { condition: string; sentiment: string } | null;
  /** Mean IV of the option legs at lock. */
  ivMean: number | null;
  netGreeks: ScoredOpportunityDto["netGreeks"] | null;
  expectedEdge: { netEdge: number; edgePerRisk: number } | null;
  riskRewardRatio: number | null;
  maxProfit: number | null;
  maxLoss: number | null;
  breakevens: number[];
  marginRequired: number | null;
  capitalPerLot: number | null;
  expectedMovePercent: number | null;
  entryTrigger: string | null;
  exitPlan: ExitPlanDto | null;
  invalidationLevels: { below: number | null; above: number | null } | null;
  invalidationConditions: string[];
  eventRisk: { name: string; riskLevel: string } | null;
  riskProfile: string;
  /** The rule set and alert settings in force when it was locked. */
  rulesetVersion?: string;
  settingsAtLock?: { riskLevel: string; prefs: Partial<AlertPrefs> } | null;
  /** The trade this one replaced (a roll). */
  rolledFrom?: string | null;
  lots: number;
  dataQuality: { safeMode: string | null; score: number | null; issues: string[] };
  /** Inputs that were unavailable at lock - recorded, never filled in. */
  missing: string[];
  /** The prediction engine's read at lock (absent on locks made before it was recorded). */
  prediction?: { direction: string; probabilityUp: number; directionConfidence: number; summary: string } | null;
  /** Nearest support / resistance the engine used at lock. */
  levels?: { support: number | null; resistance: number | null } | null;
  /** Score without the user's risk-profile adjustment - comparable with the shared radar's score. */
  baseScore?: number;
  lockKind?: LockKind;
  /** For a single-leg lock: the strategy the leg came from. */
  sourceStrategy?: string | null;
  /**
   * E1 - for a lock of a "What to buy now" signal: the price when the signal was shown and the market at the lock, so
   * the loss from delay / spread can be split from the market's move (signalQuality.executionSplit).
   */
  signalOrigin?: { signalLogId: string | null; experiment: string; signalShownAt: string | null; signalPrice: number; lockPrice: number; lockAsk: number | null; lockBid: number | null; lockQuoteAt: string | null } | null;
  /** The opportunity grade at lock (High / Medium / Low with its factors). */
  grade?: ScoredOpportunityDto["grade"] | null;
}

const legName = (leg: StrategyLegDto, index: number) => `leg ${index + 1} (${leg.action} ${leg.optionType === "EQ" ? "shares" : `${leg.strike} ${leg.optionType}`})`;

export function meanOptionIv(legs: Array<Pick<StrategyLegDto, "optionType"> & { iv?: number | null }>): number | null {
  const ivs = legs.filter((leg) => leg.optionType !== "EQ").map((leg) => leg.iv);
  if (ivs.length === 0 || ivs.some((iv) => typeof iv !== "number" || !(iv > 0))) return null;
  return (ivs as number[]).reduce((a, b) => a + b, 0) / ivs.length;
}

/** Stable identity of one exact structure - strategy, expiry and every leg. */
export function structureKey(symbol: string, strategy: string, legs: Array<Pick<StrategyLegDto, "action" | "optionType" | "strike" | "expiry">>): string {
  const parts = legs.map((leg) => `${leg.action}:${leg.optionType}:${leg.strike}:${String(leg.expiry).slice(0, 10)}`).sort();
  return `${symbol.toUpperCase()}|${strategy}|${parts.join(",")}`;
}

/**
 * Freezes the recommendation exactly as the engine produced it. Anything the
 * engine did not provide is listed in `missing` - nothing is defaulted to a
 * plausible-looking value.
 */
export function buildLockSnapshot(
  response: OpportunityResponseDto,
  opportunity: ScoredOpportunityDto,
  context: { riskLevel: string; lockedAt: Date; lots: number; predictionVersion?: number | null }
): LockSnapshot {
  const missing: string[] = [];
  const note = <T>(value: T | null | undefined, name: string): T | null => {
    if (value === null || value === undefined) {
      missing.push(name);
      return null;
    }
    return value;
  };

  opportunity.legs.forEach((leg, index) => {
    if (leg.optionType === "EQ") return;
    if (leg.bid === null || leg.bid === undefined) missing.push(`bid on ${legName(leg, index)}`);
    if (leg.ask === null || leg.ask === undefined) missing.push(`ask on ${legName(leg, index)}`);
    if (typeof leg.iv !== "number") missing.push(`IV on ${legName(leg, index)}`);
    if (typeof leg.delta !== "number") missing.push(`delta on ${legName(leg, index)}`);
  });

  const quoteTimes = opportunity.legs.map((leg) => leg.quoteTimestamp).filter((t): t is string => typeof t === "string");
  const dataTimestamp = quoteTimes.length ? quoteTimes.sort()[0] : response.evaluatedAt ?? null;
  const edge = opportunity.expectedEdge ? { netEdge: opportunity.expectedEdge.netEdge, edgePerRisk: opportunity.expectedEdge.edgePerRisk } : null;
  const quality = response.regime?.dataQuality as { score?: number; issues?: string[] } | undefined;

  return {
    version: 1,
    lockedAt: context.lockedAt.toISOString(),
    dataTimestamp: note(dataTimestamp, "data timestamp"),
    opportunityKey: `${response.underlyingSymbol}:${opportunity.strategy}@${context.predictionVersion ?? "current"}`,
    underlyingSymbol: response.underlyingSymbol,
    strategy: opportunity.strategy,
    expiry: note(opportunity.expiry, "expiry"),
    spot: note(response.regime?.indicators?.ltp ?? null, "underlying price"),
    legs: opportunity.legs.map((leg) => ({ ...leg })),
    entry: { kind: opportunity.exitPlan?.kind ?? null, entryPerUnit: note(opportunity.exitPlan?.entryPerUnit, "entry reference per unit"), netPremium: opportunity.payoff.netPremium },
    score: opportunity.score,
    status: opportunity.status,
    radarStatus: opportunity.radarStatus ?? null,
    confidenceLevel: note(opportunity.confidenceLevels?.overall, "confidence level"),
    confidenceLevels: opportunity.confidenceLevels ?? null,
    confidence: opportunity.confidence ?? null,
    direction: note(response.prediction?.direction, "predicted direction"),
    marketState: note(response.marketState?.state, "market state"),
    regime: response.regime ? { condition: response.regime.condition, sentiment: response.regime.sentiment } : note(null, "market regime"),
    ivMean: note(meanOptionIv(opportunity.legs), "mean IV of the legs"),
    netGreeks: note(opportunity.netGreeks ?? opportunity.payoff.netGreeks, "net Greeks"),
    expectedEdge: note(edge, "expected edge"),
    riskRewardRatio: opportunity.payoff.riskRewardRatio,
    maxProfit: opportunity.payoff.netMaxProfit ?? opportunity.payoff.maxProfit,
    maxLoss: opportunity.payoff.netMaxLoss ?? opportunity.payoff.maxLoss,
    breakevens: opportunity.payoff.breakevens,
    marginRequired: note(opportunity.payoff.marginRequired, "margin estimate"),
    capitalPerLot: opportunity.positionSizing?.capitalPerLot ?? null,
    expectedMovePercent: opportunity.payoff.expectedMove?.percent ?? null,
    entryTrigger: opportunity.entryTrigger ?? null,
    exitPlan: note(opportunity.exitPlan, "exit plan"),
    invalidationLevels: opportunity.invalidationLevels ?? null,
    invalidationConditions: opportunity.invalidationConditions ?? [],
    eventRisk: opportunity.eventRisk ? { name: opportunity.eventRisk.name, riskLevel: opportunity.eventRisk.riskLevel } : null,
    riskProfile: context.riskLevel,
    lots: context.lots,
    dataQuality: { safeMode: (response.safeMode as string | undefined) ?? null, score: typeof quality?.score === "number" ? quality.score : null, issues: Array.isArray(quality?.issues) ? quality.issues : [] },
    missing,
    prediction: response.prediction
      ? { direction: response.prediction.direction, probabilityUp: response.prediction.probabilityUp, directionConfidence: response.prediction.directionConfidence, summary: response.prediction.summary }
      : note(null, "prediction"),
    levels: response.marketState?.structure ? { support: response.marketState.structure.support, resistance: response.marketState.structure.resistance } : null,
    baseScore: Math.round((opportunity.score - (opportunity.scoreBreakdown?.riskLevelAdjustment ?? 0)) * 100) / 100,
    lockKind: "STRATEGY",
    sourceStrategy: null,
    grade: opportunity.grade ?? null,
  };
}

// ---------------------------------------------------------------------------
// Valuation
// ---------------------------------------------------------------------------

export interface LegQuote {
  bid: number | null;
  ask: number | null;
  ltp: number | null;
  iv: number | null;
  delta: number | null;
  theta?: number | null;
  oi?: number | null;
  volume?: number | null;
  /** Epoch ms of the feed tick; null = never received. */
  capturedAt: number | null;
}

export interface Fill {
  index: number;
  price: number;
  /** Lots actually filled on this leg, when it differs from the position's lots (a partial / legged fill). */
  lots?: number;
  source: "MARKET_AT_CONFIRMATION" | "USER_REPORTED" | "LOCK_REFERENCE";
}

export interface Valuation {
  /** Closing everything now at executable prices (BUY legs sell at bid, SELL legs buy back at ask). Null = some leg has no executable price. */
  pnl: number | null;
  /** At mid (or LTP when there is no two-sided quote) - indicative only, never used for alerts. */
  pnlMid: number | null;
  /** Net liquidation value per unit at executable prices (+ = you would receive). */
  valuePerUnit: number | null;
  /** Same, at the lock/entry reference prices. */
  entryValuePerUnit: number;
  missingLegs: number[];
  staleLegs: number[];
  /** Oldest leg quote used (epoch ms). */
  oldestQuoteAt: number | null;
  units: number;
  /** Each leg's own executable P&L (INR) - null where the leg has no executable price. */
  legPnl: Array<number | null>;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/** Entry reference per leg: a confirmed fill when there is one, else the lock-time executable price. */
export function entryPrices(legs: StrategyLegDto[], fills: Fill[] | null | undefined): number[] {
  const list = Array.isArray(fills) ? fills : [];
  return legs.map((leg, index) => list.find((fill) => fill.index === index)?.price ?? leg.entryPrice ?? leg.ltp);
}

export function closingPrice(leg: Pick<StrategyLegDto, "action"> & { optionType?: StrategyLegDto["optionType"] }, quote: LegQuote | undefined): number | null {
  if (!quote) return null;
  const { bid, ask } = quote;
  if ((bid !== null && !Number.isFinite(bid)) || (ask !== null && !Number.isFinite(ask))) return null;
  // Cash equity often reports no depth on the tick; its LTP is a fair close for a liquid stock.
  if (leg.optionType === "EQ" && (bid === null || ask === null)) return quote.ltp !== null && Number.isFinite(quote.ltp) && quote.ltp > 0 ? quote.ltp : null;
  // A bought option nobody is bidding for (common for far out-of-the-money legs near expiry) can only be sold for
  // nothing right now: valued at 0 - conservative - instead of blanking the whole position's P&L.
  // Only when the offer itself is tiny (<= ₹1): a missing bid on a valuable option is a data problem, not worthlessness.
  if (leg.action === "BUY" && (bid === null || bid <= 0) && leg.optionType !== "EQ" && ask !== null && ask > 0 && ask <= 1) return 0;
  if (leg.action === "BUY") return bid !== null && bid > 0 && (ask === null || ask >= bid) ? bid : null;
  return ask !== null && ask > 0 && (bid === null || ask >= bid) ? ask : null;
}

export function midPrice(quote: LegQuote | undefined): number | null {
  if (!quote) return null;
  if (quote.bid !== null && quote.ask !== null && quote.bid > 0 && quote.ask >= quote.bid) return (quote.bid + quote.ask) / 2;
  return quote.ltp !== null && quote.ltp > 0 ? quote.ltp : null;
}

/**
 * Per unit of the position, what the lock-time executable entry paid over the mid at lock - half the
 * spread plus slippage on every leg, read from the quotes frozen on the legs. Null when a leg had no
 * usable lock quote, or for cash equity (its reference is a trigger price, not a quote).
 */
export function entryCostPerUnit(legs: StrategyLegDto[], entries: number[]): number | null {
  let cost = 0;
  for (const [index, leg] of legs.entries()) {
    if (leg.optionType === "EQ") return null;
    const mid = midPrice({ bid: leg.bid ?? null, ask: leg.ask ?? null, ltp: leg.ltp ?? null, iv: null, delta: null, capturedAt: null });
    if (mid === null) return null;
    cost += (leg.action === "BUY" ? 1 : -1) * (entries[index] - mid);
  }
  return round2(cost);
}

/** NSE option tick. */
const TICK = 0.05;
const toTick = (price: number) => Math.round(price / TICK) * TICK;
const rupees = (price: number) => {
  const p = Math.round(toTick(price) * 100) / 100;
  return `₹${Number.isInteger(p) ? p.toLocaleString("en-IN") : p.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

/**
 * What expiry means in shares for each in-the-money stock-option leg held to settlement:
 * sold put / bought call = you take delivery (buy), sold call / bought put = you deliver (sell).
 */
export function settlementObligations(legs: StrategyLegDto[], spot: number, units: number, symbol: string): string[] {
  return legs
    .filter((leg) => leg.optionType !== "EQ" && isInTheMoney(leg, spot))
    .map((leg) => {
      const takeDelivery = (leg.optionType === "PE" && leg.action === "SELL") || (leg.optionType === "CE" && leg.action === "BUY");
      const value = Math.round(units * leg.strike);
      return `the ${leg.action === "SELL" ? "sold" : "bought"} ${leg.strike} ${leg.optionType} means you ${takeDelivery ? "buy" : "deliver"} ${units.toLocaleString("en-IN")} ${symbol} shares at ₹${leg.strike.toLocaleString("en-IN")} (₹${value.toLocaleString("en-IN")})`;
    });
}

/**
 * The exact order to close a position: every leg reversed - sold legs bought back first, then the bought
 * legs sold - with quantity, a limit to start at (the mid) and the worst price to accept (the bid/ask you'd
 * cross). Null when a leg has no two-sided quote, so a price is never made up.
 */
export function closingTicket(legs: StrategyLegDto[], quotes: Array<LegQuote | undefined>, units: number): string | null {
  if (units <= 0 || legs.length === 0) return null;
  const orders = legs.map((leg, i) => ({ leg, quote: quotes[i] }));
  const lines: string[] = [];
  for (const { leg, quote } of orders.sort((a, b) => (a.leg.action === "SELL" ? 0 : 1) - (b.leg.action === "SELL" ? 0 : 1))) {
    const closeBuy = leg.action === "SELL";
    const twoSided = !!quote && quote.bid !== null && quote.ask !== null && quote.bid > 0 && quote.ask >= quote.bid;
    if (leg.optionType === "EQ") {
      // Cash ticks often carry no depth: the last traded price is the reference, worked as a limit order.
      const ref = twoSided ? (closeBuy ? quote!.ask! : quote!.bid!) : quote?.ltp ?? null;
      if (ref === null || !(ref > 0)) return null;
      lines.push(`${closeBuy ? "BUY" : "SELL"} ${units} ${leg.symbol ?? "shares"} shares${closeBuy ? " to cover" : ""} - limit near ${rupees(ref)}${twoSided ? "" : " (last traded)"}`);
      continue;
    }
    // A bought option nobody bids for: say so rather than invent a price.
    if (!closeBuy && quote && (quote.bid === null || quote.bid <= 0) && quote.ask !== null && quote.ask > 0 && quote.ask <= 1) {
      lines.push(`SELL ${units} × ${leg.symbol ?? `${leg.strike} ${leg.optionType}`} - no bid right now; it is worth close to nothing, so leave it to expire or offer it at ${rupees(TICK)}`);
      continue;
    }
    if (!twoSided) return null;
    const mid = (quote!.bid! + quote!.ask!) / 2;
    lines.push(`${closeBuy ? "BUY" : "SELL"} ${units} × ${leg.symbol ?? `${leg.strike} ${leg.optionType}`} - limit ${rupees(mid)}, ${closeBuy ? "pay at most" : "accept at least"} ${rupees(closeBuy ? quote!.ask! : quote!.bid!)}`);
  }
  return `Close order${lines.length > 1 ? "s, in this order" : ""}: ${lines.join("; then ")}.`;
}

/**
 * An untraded idea's headline P&L: mid prices now vs mid at lock, so it starts at ≈ ₹0 instead of minus the
 * spread it would have crossed. `pnlMid` is mid now vs the lock-time executable entry; adding back what that
 * entry paid over mid gives mid vs mid. Falls back to `pnlMid` when the lock quotes had no usable mid.
 */
export function ideaMarkPnl(legs: StrategyLegDto[], entries: number[], pnlMid: number | null, units: number): { mark: number | null; entrySpread: number | null } {
  const perUnit = entryCostPerUnit(legs, entries);
  const entrySpread = perUnit === null ? null : round2(Math.max(0, perUnit) * units);
  return { mark: pnlMid === null ? null : round2(pnlMid + (entrySpread ?? 0)), entrySpread };
}

/**
 * The whole multi-leg position, never one leg in isolation. A butterfly's
 * doubled body is two legs in `legs`, so it is counted twice here too.
 */
export function valueStrategy(
  legs: StrategyLegDto[],
  quotes: Array<LegQuote | undefined>,
  /** `legUnits`: each leg's own open units, for a partially filled (legged) position; otherwise every leg has `units`. */
  options: { entries: number[]; units: number; now: number; staleAfterMs: number; feedConnected: boolean; legUnits?: number[] }
): Valuation {
  let exec = 0;
  let execPnl = 0;
  let midPnl = 0;
  let execOk = true;
  let midOk = true;
  let entryValue = 0;
  const missingLegs: number[] = [];
  const staleLegs: number[] = [];
  const legPnl: Array<number | null> = [];
  let oldest: number | null = null;

  legs.forEach((leg, index) => {
    const sign = leg.action === "BUY" ? 1 : -1;
    const entry = options.entries[index];
    const units = options.legUnits?.[index] ?? options.units;
    entryValue += sign * entry;
    const quote = quotes[index];
    if (quote?.capturedAt !== null && quote?.capturedAt !== undefined) {
      oldest = oldest === null ? quote.capturedAt : Math.min(oldest, quote.capturedAt);
      if (!Number.isFinite(quote.capturedAt) || quote.capturedAt > options.now + 5000 || !options.feedConnected || options.now - quote.capturedAt > options.staleAfterMs) staleLegs.push(index);
    } else {
      staleLegs.push(index);
    }
    const close = closingPrice(leg, quote);
    const m = midPrice(quote);
    if (close === null) {
      execOk = false;
      missingLegs.push(index);
      legPnl.push(null);
    } else {
      exec += sign * close;
      execPnl += sign * (close - entry) * units;
      legPnl.push(round2(sign * (close - entry) * units));
    }
    if (m === null) midOk = false;
    else midPnl += sign * (m - entry) * units;
  });

  const entryValuePerUnit = round2(entryValue);
  return {
    pnl: execOk ? round2(execPnl) : null,
    pnlMid: midOk ? round2(midPnl) : null,
    valuePerUnit: execOk ? round2(exec) : null,
    entryValuePerUnit,
    missingLegs,
    staleLegs,
    oldestQuoteAt: oldest,
    units: options.units,
    legPnl,
  };
}

export function legSpreadPercent(quote: LegQuote | undefined): number | null {
  if (!quote || quote.bid === null || quote.ask === null || !(quote.bid > 0) || quote.ask < quote.bid) return null;
  const midpoint = (quote.bid + quote.ask) / 2;
  return ((quote.ask - quote.bid) / midpoint) * 100;
}

/** Net position delta in underlying units (lot-scaled), or null when any option leg's delta is unknown. */
export function netDelta(legs: StrategyLegDto[], deltas: Array<number | null | undefined>, units: number): number | null {
  let total = 0;
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const delta = leg.optionType === "EQ" ? 1 : deltas[i];
    if (typeof delta !== "number") return null;
    total += (leg.action === "BUY" ? 1 : -1) * delta;
  }
  return round2(total * units);
}

export function earliestExpiry(legs: Array<Pick<StrategyLegDto, "expiry" | "optionType">>, fallback: string): string {
  const dates = legs.filter((leg) => leg.optionType !== "EQ" && leg.expiry).map((leg) => String(leg.expiry).slice(0, 10)).sort();
  return dates[0] ?? fallback.slice(0, 10);
}

export function expiryTime(date: string): number {
  return new Date(`${date.slice(0, 10)}${EXPIRY_UTC_TIME}`).getTime();
}

// ---------------------------------------------------------------------------
// Episodes
// ---------------------------------------------------------------------------

export interface RuleEpisode {
  active: boolean;
  episode: number;
  lastFiredAt: number | null;
  /** Keyed rules (expiry threshold, event, alternative) fire once per key. */
  keys?: string[];
  /** When the condition first became true in the current run (for "must persist" rules). */
  since?: number | null;
}

export interface AlertState {
  rules: Partial<Record<AlertRule, RuleEpisode>>;
  /** Where the current big-move window started (re-based after an alert or every 30 minutes). */
  swingRef?: { pnl: number; at: number } | null;
  /** IST date of the last session with a reliable price - the first pass of a new one checks for an opening gap. */
  sessionDay?: string | null;
  /** The day's best realised + open net across the user's positions, once a daily profit goal is set. */
  bookPeak?: { day: string; peak: number } | null;
  /** A MONITORING / IMPROVING / WEAKENING change waiting out STATUS_DWELL_MS before the card shows it. */
  pendingStatus?: { status: MonitorStatus; since: number } | null;
  /** A calmer recommendation waiting out ACTION_DWELL_MS before it replaces the one shown. */
  pendingAction?: { action: RecommendationAction; since: number } | null;
}

export function emptyAlertState(): AlertState {
  return { rules: {} };
}

/**
 * true = alert now. `trigger` starts an episode, `hold` keeps it running
 * (looser than trigger - hysteresis), and a reset only happens once `hold`
 * is false. A re-trigger inside the cooldown waits for the cooldown.
 */
/** `urgent`: skip the cooldown for a new episode (default: the hard-risk rules). Only real positions should. */
export function stepEpisode(state: AlertState, rule: AlertRule, input: { trigger: boolean; hold: boolean; now: number; cooldownMs: number; urgent?: boolean }): boolean {
  const current: RuleEpisode = state.rules[rule] ?? { active: false, episode: 0, lastFiredAt: null };
  if (current.active) {
    if (!input.hold) current.active = false;
    state.rules[rule] = current;
    return false;
  }
  if (!input.trigger) {
    state.rules[rule] = current;
    return false;
  }
  if (!(input.urgent ?? CRITICAL_EPISODE_RULES.has(rule)) && current.lastFiredAt !== null && input.now - current.lastFiredAt < input.cooldownMs) {
    state.rules[rule] = current;
    return false;
  }
  state.rules[rule] = { ...current, active: true, episode: current.episode + 1, lastFiredAt: input.now };
  return true;
}

/** Fires once per key, ever (subject to the rule-wide cooldown when `cooldownMs` > 0). */
export function stepKeyed(state: AlertState, rule: AlertRule, key: string | null, input: { now: number; cooldownMs?: number }): boolean {
  if (!key) return false;
  const current: RuleEpisode = state.rules[rule] ?? { active: false, episode: 0, lastFiredAt: null, keys: [] };
  const keys = current.keys ?? [];
  if (keys.includes(key)) return false;
  if (input.cooldownMs && current.lastFiredAt !== null && input.now - current.lastFiredAt < input.cooldownMs) return false;
  // Keyed alerts never mark the rule "active" - that flag belongs to episode alerts on the same rule.
  state.rules[rule] = { ...current, episode: current.episode + 1, lastFiredAt: input.now, keys: [...keys, key].slice(-20) };
  return true;
}

/** Tracks how long a condition has held; true once it has held for `forMs`. */
export function persisted(state: AlertState, rule: AlertRule, condition: boolean, now: number, forMs: number): boolean {
  const current: RuleEpisode = state.rules[rule] ?? { active: false, episode: 0, lastFiredAt: null };
  if (!condition) {
    state.rules[rule] = { ...current, since: null };
    return false;
  }
  const since = current.since ?? now;
  state.rules[rule] = { ...current, since };
  return now - since >= forMs;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export interface LockedTradeInput {
  id: string;
  tradeState: TradeState;
  underlyingSymbol: string;
  strategy: StrategyType;
  expiry: string;
  legs: StrategyLegDto[];
  lots: number;
  exitedLots: number;
  lotSize: number;
  entryFills: Fill[] | null;
  exitPlan: ExitPlanDto;
  invalidationLevels: { below: number | null; above: number | null } | null;
  /** Per lot, after costs (as stored on the trade). */
  maxLoss: number | null;
  maxProfit: number | null;
  snapshot: (Pick<LockSnapshot, "score" | "spot" | "ivMean" | "eventRisk" | "expectedEdge" | "riskRewardRatio" | "prediction" | "baseScore" | "levels" | "invalidationConditions"> & Partial<Pick<LockSnapshot, "expectedMovePercent" | "lockedAt">>) | null;
  rules: TradeRules | null;
  alertState: AlertState | null;
  peakPnl: number;
  troughPnl: number | null;
  lastPnl: number | null;
  monitorStatus: MonitorStatus;
  /** The recommendation shown after the previous pass - a calmer one has to hold before it replaces it. */
  recommendation?: RecommendationAction | null;
  paused: boolean;
  archived: boolean;
  /** Estimated round-trip charges (INR) for all `lots` - profit rules work on P&L after them. */
  chargesEstimate?: number | null;
  /** Lots filled per leg when the entry was partial (legged); null = every leg has `lots`. */
  legLots?: number[] | null;
  /** The same charges split by component (brokerage, STT, ...), for all `lots`. */
  chargesBreakdown?: Record<string, number> | null;
}

/** A scheduled market event affecting the underlying (epoch ms). */
export interface MonitorEvent {
  name: string;
  riskLevel: string;
  startAt: number;
  endAt: number;
}

/** The user's whole book today - for the portfolio rules. Built once per pass per user. */
export interface PortfolioView {
  /** Realised net today + open net P&L of entered positions (INR). */
  dayNet: number;
  lossLimit: number | null;
  profitGoal: number | null;
  /** Only one position per user carries the portfolio alert itself - the others just show the recommendation. */
  alertHere: boolean;
  /** Other entered positions with the same direction in the same correlation bucket (index products move together). */
  correlatedWith: string[];
  /** Account exposure limits the open book breaks now (delta notional per underlying / sector / portfolio, vega). */
  exposureBreaches?: string[];
}

/** What the shared radar currently says about this underlying (null = no radar data). */
export interface RadarView {
  /** The summary was computed from live data this session. */
  live: boolean;
  /** The radar's current version of the same strategy on this underlying. */
  sameStrategy: { score: number; baseScore?: number; netEdge: number | null; structureKey: string; status: string } | null;
  /** The radar dropped this exact strategy this session, with why. */
  invalidatedReason: string | null;
  /** A different structure the radar currently rates READY on this underlying. */
  alternative: { key: string; strategy: StrategyType; label: string; score: number; symbol?: string; why?: string[] } | null;
  /** Event the radar is flagging before this expiry. */
  event: { name: string; riskLevel: string } | null;
  /** The radar's overall market sentiment. */
  marketSentiment?: string | null;
}

// ---------------------------------------------------------------------------
// Alternatives
// ---------------------------------------------------------------------------

export interface AlternativeCandidate {
  key: string;
  symbol: string;
  strategy: StrategyType;
  label: string;
  lean: string;
  status: string;
  /** Without the risk-profile adjustment, so it compares with the lock's base score. */
  baseScore: number;
  edgePerRisk: number | null;
  netEdge: number | null;
  maxLoss: number | null;
  confidence: "HIGH" | "MEDIUM" | "LOW" | null;
  /** Widest leg bid/ask spread (% of mid); null = some leg has no two-sided quote. */
  worstSpreadPercent: number | null;
  dataQualityStatus: string | null;
  /** The user's account can't take it (margin, exposure, loss limit). */
  blockedForUser: boolean;
}

export interface AlternativeChecks {
  ownKey: string;
  ownSymbol: string;
  lean: string;
  /** Base score the alternative has to beat (the lock's, or the radar's current one for the same strategy). */
  scoreToBeat: number;
  currentEdgePerRisk: number | null;
  lossLimit: number;
  maxAcceptableLoss: number | null;
  maxSpreadPercent: number;
}

export const MATERIAL_SCORE_GAP = 5;

/**
 * Picks setups worth comparing against a weakening lock: the same underlying
 * (any direction) or another underlying expressing the same direction. A
 * higher score alone is never enough - each one must also be liquid, within
 * the user's risk limits, reliable, have a positive edge after costs, and be
 * materially better. Rejected ones are returned with why, for the comparison.
 */
/** Why a READY setup can't be offered to this user - liquidity, risk limits, reliability, edge - or null when it can. */
function safetyIssue(c: AlternativeCandidate, limits: { lossLimit: number; maxAcceptableLoss: number | null; maxSpreadPercent: number }): string | null {
  if (c.dataQualityStatus === "STALE" || c.dataQualityStatus === "POOR") return `data quality ${c.dataQualityStatus.toLowerCase()}`;
  if (c.worstSpreadPercent === null) return "a leg has no two-sided quote";
  if (c.worstSpreadPercent > limits.maxSpreadPercent) return `wide bid/ask spread (${Math.round(c.worstSpreadPercent)}%)`;
  if (c.maxLoss === null) return "unlimited risk";
  if (c.maxLoss > limits.lossLimit) return `max loss ₹${Math.round(c.maxLoss).toLocaleString("en-IN")} is above your per-trade limit`;
  if (limits.maxAcceptableLoss && limits.maxAcceptableLoss > 0 && c.maxLoss > limits.maxAcceptableLoss) return "max loss is above your max acceptable loss";
  if (c.blockedForUser) return "your account can't take it right now";
  if (c.confidence === "LOW") return "low model confidence";
  if (c.netEdge === null || c.netEdge <= 0) return "no positive expected edge after costs";
  return null;
}

export function pickAlternatives(candidates: AlternativeCandidate[], checks: AlternativeChecks): { accepted: Array<AlternativeCandidate & { why: string[] }>; rejected: Array<{ symbol: string; label: string; reason: string }> } {
  const accepted: Array<AlternativeCandidate & { why: string[] }> = [];
  const rejected: Array<{ symbol: string; label: string; reason: string }> = [];
  for (const c of candidates) {
    if (c.key === checks.ownKey) continue;
    const relevant = c.symbol === checks.ownSymbol || (c.lean === checks.lean && c.lean !== "NEUTRAL" && c.lean !== "HEDGE");
    if (!relevant || c.status !== "READY") continue;
    const reject = (reason: string) => rejected.push({ symbol: c.symbol, label: c.label, reason });
    const issue = safetyIssue(c, checks);
    if (issue) { reject(issue); continue; }
    const betterScore = c.baseScore >= checks.scoreToBeat + MATERIAL_SCORE_GAP;
    const betterEdge = c.edgePerRisk !== null && checks.currentEdgePerRisk !== null && c.edgePerRisk > checks.currentEdgePerRisk * 1.2;
    if (!betterScore && !betterEdge) { reject("not materially better than your position"); continue; }
    accepted.push({
      ...c,
      why: [
        `Model fit ${Math.round(c.baseScore)} vs ${Math.round(checks.scoreToBeat)} for your position`,
        c.edgePerRisk !== null ? `Expected edge ${(c.edgePerRisk * 100).toFixed(1)}% of risk after costs${checks.currentEdgePerRisk !== null ? ` (yours ${(checks.currentEdgePerRisk * 100).toFixed(1)}%)` : ""}` : "",
        `Max loss ₹${Math.round(c.maxLoss!).toLocaleString("en-IN")}`,
        c.confidence ? `${c.confidence.toLowerCase()} model confidence` : "",
      ].filter(Boolean),
    });
  }
  accepted.sort((a, b) => (b.edgePerRisk ?? -1) - (a.edgePerRisk ?? -1) || b.baseScore - a.baseScore);
  return { accepted, rejected };
}

export interface NextSetupChecks {
  /** The structure just closed - never offered straight back. */
  closedKey: string;
  closedSymbol: string;
  closedLean: string;
  /** Closed at a net loss: the view that just lost is not offered again on the same or a correlated underlying. */
  closedAtLoss: boolean;
  /** Same correlation bucket as the closed underlying (index products move together; so do stocks of one sector). */
  correlated: (symbol: string) => boolean;
  lossLimit: number;
  maxAcceptableLoss: number | null;
  maxSpreadPercent: number;
  /** At most this many (default 3). */
  limit?: number;
}

export type NextSetup = AlternativeCandidate & { why: string[]; sameUnderlying: boolean };

/**
 * What to consider trading next, once a lock is closed: READY setups that pass the same liquidity / risk /
 * reliability / edge checks as alternatives - with no "better than your position" bar, since there is none.
 * The same underlying comes first (any direction - the market may have turned), then the best elsewhere.
 * After a loss, the losing view is not re-offered on that underlying or a correlated one: no revenge trade.
 */
export function pickNextSetups(candidates: AlternativeCandidate[], checks: NextSetupChecks): { accepted: NextSetup[]; rejected: Array<{ symbol: string; label: string; reason: string }> } {
  const accepted: NextSetup[] = [];
  const rejected: Array<{ symbol: string; label: string; reason: string }> = [];
  const directional = checks.closedLean === "UP" || checks.closedLean === "DOWN";
  for (const c of candidates) {
    if (c.key === checks.closedKey || c.status !== "READY") continue;
    const sameUnderlying = c.symbol === checks.closedSymbol;
    if (checks.closedAtLoss && directional && c.lean === checks.closedLean && (sameUnderlying || checks.correlated(c.symbol))) {
      rejected.push({ symbol: c.symbol, label: c.label, reason: `same ${checks.closedLean === "UP" ? "bullish" : "bearish"} view that just closed at a loss` });
      continue;
    }
    const issue = safetyIssue(c, checks);
    if (issue) {
      rejected.push({ symbol: c.symbol, label: c.label, reason: issue });
      continue;
    }
    accepted.push({
      ...c,
      sameUnderlying,
      why: [
        sameUnderlying ? `Same underlying (${c.symbol})` : `Different underlying (${c.symbol}) - its own market and event risk`,
        `Model fit ${Math.round(c.baseScore)}${c.confidence ? `, ${c.confidence.toLowerCase()} model confidence` : ""}`,
        c.edgePerRisk !== null ? `Expected edge ${(c.edgePerRisk * 100).toFixed(1)}% of risk after costs` : "",
        `Max loss ₹${Math.round(c.maxLoss!).toLocaleString("en-IN")}`,
      ].filter(Boolean),
    });
  }
  accepted.sort((a, b) => Number(b.sameUnderlying) - Number(a.sameUnderlying) || (b.edgePerRisk ?? -1) - (a.edgePerRisk ?? -1) || b.baseScore - a.baseScore);
  return { accepted: accepted.slice(0, checks.limit ?? 3), rejected };
}

export interface MonitorContext {
  now: number;
  marketOpen: boolean;
  feedConnected: boolean;
  quotes: Array<LegQuote | undefined>;
  spot: { price: number; capturedAt: number; prevClose?: number | null; dayOpen?: number | null } | null;
  marketState: MarketStateDto | null;
  radar: RadarView | null;
  prefs: AlertPrefs;
  /** The prediction engine's latest read for the underlying (null = none fresh enough). */
  prediction?: PredictionReading | null;
  /** Scheduled events affecting the underlying, from shortly before the lock to the expiry. */
  events?: MonitorEvent[];
  /**
   * When the trader plans to be out (their holding-horizon exit, epoch ms). A HIGH-impact event
   * that starts after this is not held through, so EVENT_AHEAD is not raised - a scalper or intraday
   * trader flat before an after-close event is not exposed to it. Null/undefined = unknown, treated
   * as held through (conservative). The same horizon the entry engine uses, so they stay in step.
   */
  holdExitAt?: number | null;
  portfolio?: PortfolioView | null;
  /** Contract changes since the lock (lot-size adjustment, delisting, non-trading expiry) - pause the P&L rules. */
  contractIssues?: string[];
}

export interface AlertDraft {
  id: string;
  rule: AlertRule;
  severity: AlertSeverity;
  title: string;
  message: string;
  reasons: string[];
  suggestedAction: string;
  values: Record<string, { original: number | string | null; current: number | string | null }>;
  previousState: MonitorStatus;
  newState: MonitorStatus;
  /** The recommendation at the time of the alert. */
  recommendation: RecommendationAction | null;
}

export interface Recommendation {
  action: RecommendationAction;
  headline: string;
  /** What changed since the lock - the conditions behind this recommendation. */
  whatChanged: string[];
  whyItMatters: string;
  /** Market evidence supporting it. */
  signals: string[];
  risk: {
    pnl: number | null;
    remainingUpside: number | null;
    remainingDownside: number | null;
    rewardRisk: number | null;
    /** P&L after the estimated round-trip charges of the open lots - what profit rules use. */
    netPnl?: number | null;
    /** Hard stop and remaining room on the same gross executable P&L used by stop rules. */
    lossLimit?: number | null;
    lossLimitSource?: "PLAN" | "PERSONAL" | null;
    lossLimitUsedPercent?: number | null;
    distanceToLossLimit?: number | null;
    charges?: number | null;
    /** The same charges by component (brokerage, STT, exchange, SEBI, GST, stamp duty, total). */
    chargesBreakdown?: Record<string, number> | null;
    peakNetPnl?: number | null;
    /** Net P&L as % of Target 1 (and the Target 2 level, when it differs). */
    targetProgressPercent?: number | null;
    target?: number | null;
    target2?: number | null;
  };
  /** BOOK_PARTIAL: how many of the open lots to close. */
  bookLots?: number | null;
  /** V2.3 MON-01 position status (precedence model) for this evaluation - alongside the action, never instead of it. */
  positionStatus?: PositionStatus;
  /** V2.3 MON-04: net adverse loss / (planned stop loss + charges) x 100; may exceed 100; null when not entered or no plan stop. */
  riskConsumedPct?: number | null;
  /** How to act on it: order type, which legs first, liquidity and settlement cautions. */
  execution?: string[];
  /** When it is reasonable not to follow it - or that there is no exception. */
  exceptions?: string[];
  /** What would change this recommendation. */
  invalidatesIf: string[];
  view: { original: string; current: string };
  /** Model probability (%) of the move this position needs, at lock and now; null for non-directional positions. */
  confidence: { original: number | null; current: number | null };
  dataAsOf: string | null;
  freshnessSeconds: number | null;
}

export const RECOMMENDATION_HEADLINE: Record<RecommendationAction, string> = {
  HOLD: "Hold / monitor",
  EXIT: "Exit - the plan says close",
  BOOK_FULL: "Book full profit",
  PROTECT_PROFIT: "Protect profit",
  BOOK_PARTIAL: "Book partial profit",
  REVIEW_EXIT: "Review exit",
  COMPARE_ALTERNATIVES: "Compare alternatives",
  RISK_WARNING: "Risk warning",
  EXPIRY_WARNING: "Expiry warning",
  INVALIDATED: "Thesis invalidated",
  NO_DATA: "No fresh data",
};

const WHY_IT_MATTERS: Record<RecommendationAction, string> = {
  HOLD: "The conditions this position was locked on still hold - nothing here is a reason to act.",
  EXIT: "A rule of the plan you locked - its risk limit, your own loss limit, its time stop or the expiry-day cut-off - says close now. Holding on from here is a new bet the plan did not make.",
  BOOK_FULL: "The plan's full-profit level is reached, or most of the maximum profit is already captured: what is left to gain is small next to what could still be lost.",
  PROTECT_PROFIT: "A profit-protection level was crossed and held - breakeven, the trailing floor or the give-back limit. Closing now keeps what is left of the gain.",
  BOOK_PARTIAL: "Target 1 is reached. Taking part of the profit now and trailing the rest locks in a gain while keeping some upside.",
  REVIEW_EXIT: "The original thesis is weakening, or the plan's profit level was reached - worth deciding whether to keep, reduce or exit.",
  COMPARE_ALTERNATIVES: "Your position is weakening and a different setup currently passes every check. Compare both before deciding - a newer setup can still do worse.",
  RISK_WARNING: "A risk check needs attention. Review the specific trigger before deciding whether to reduce or exit.",
  EXPIRY_WARNING: "Expiry is close: time value decays fast and small moves change the outcome sharply.",
  INVALIDATED: "The reason for this position is no longer supported by the current model or price levels.",
  NO_DATA: "Prices are stale or incomplete, so no recommendation can be made. Check the price in your broker app.",
};

/**
 * An untraded idea has nothing to close or book: the same action answers "should I still enter it?".
 * The action codes stay the same, so clients keep keying on them.
 */
export const IDEA_HEADLINE: Record<RecommendationAction, string> = {
  HOLD: "Setup still valid",
  EXIT: "Idea no longer valid - don't enter",
  BOOK_FULL: "Move already happened - don't chase",
  PROTECT_PROFIT: "Move came and faded - re-check before entering",
  BOOK_PARTIAL: "Move already happened - don't chase",
  REVIEW_EXIT: "Setup weakening - wait before entering",
  COMPARE_ALTERNATIVES: "A different setup qualifies - compare before entering",
  RISK_WARNING: "Turned against you - don't enter as it stands",
  EXPIRY_WARNING: "Close to expiry - a short-dated bet if entered now",
  INVALIDATED: "Idea invalidated - don't enter",
  NO_DATA: "No fresh data",
};
const IDEA_WHY: Record<RecommendationAction, string> = {
  HOLD: "Nothing has broken since you locked it: no stop, target or invalidation level is reached. If you enter, compare the live price with the locked entry first - the targets and stop are measured from your fill.",
  EXIT: "A rule of the plan - its risk limit, time stop, expiry-day cut-off or event - was reached while you watched. Entering now would be a new trade the plan did not make.",
  BOOK_FULL: "The idea's simulated profit already reached its target. Entering now buys after the move, with less reward left for the same risk.",
  PROTECT_PROFIT: "The idea's simulated gain has faded back from its peak. Lock the current setup again if you still want this trade, so it gets a plan from today's prices.",
  BOOK_PARTIAL: "The idea's simulated profit already reached Target 1. Entering now buys after the move, with less reward left for the same risk.",
  REVIEW_EXIT: "Something this idea relies on has weakened since the lock. Wait for it to firm up, or lock the current setup instead.",
  COMPARE_ALTERNATIVES: "This idea is weakening and a different setup currently passes every check. Compare both before entering either.",
  RISK_WARNING: "Something in the plan has turned against this idea - see what changed below. Don't enter it as it stands; if you still like the trade, lock the current setup so it gets a fresh plan from today's prices.",
  EXPIRY_WARNING: "Expiry is close: time value decays fast and small moves change the outcome sharply. Entering now is a very short-dated bet.",
  INVALIDATED: "The reason for this idea is no longer supported by the current model or price levels.",
  NO_DATA: WHY_IT_MATTERS.NO_DATA,
};

/** "Bullish", "Weakening bullish", "Sideways"... from a prediction direction and how confident it is. */
export function viewLabel(direction: string | null | undefined, weakening = false): string {
  if (direction === "UP") return weakening ? "Weakening bullish" : "Bullish";
  if (direction === "DOWN") return weakening ? "Weakening bearish" : "Bearish";
  if (direction === "NEUTRAL") return "Sideways";
  if (direction === "UNCERTAIN") return "Uncertain";
  return "Unknown";
}

const MIN_REVERSAL_CONFIDENCE = 40;
const PIN_DISTANCE = 0.005;

export interface ExpiryOutcome {
  resolved: boolean;
  spotAtExpiry: number | null;
  valuePerUnit: number | null;
  pnlEstimate: number | null;
  basis: "INTRINSIC_AT_LAST_SPOT" | null;
  note: string;
}

export interface MonitorResult {
  monitorStatus: MonitorStatus;
  reasons: string[];
  /** D3: shown while the only loss is the bid-ask spread paid at entry (alerts held back meanwhile). */
  spreadNote?: string | null;
  valuation: Valuation;
  /** Which P&L this is - SIMULATED for an idea, ESTIMATED for an entered position; null when not calculable or not reliable. */
  pnlKind: "SIMULATED" | "ESTIMATED" | null;
  /** True only when every quote is fresh and executable - the only P&L alerts and statuses may use. */
  reliable: boolean;
  dataStale: boolean;
  spot: number | null;
  ivChangePercent: number | null;
  netDeltaNow: number | null;
  remainingRiskReward: number | null;
  hoursToExpiry: number;
  peakPnl: number;
  troughPnl: number | null;
  peakChanged: boolean;
  troughChanged: boolean;
  targetReached: boolean;
  alerts: AlertDraft[];
  alertState: AlertState;
  expired: boolean;
  expiryOutcome: ExpiryOutcome | null;
  /** Null while paused / closed / archived / expired. */
  recommendation: Recommendation | null;
  /** Rules whose condition was active before this pass and has now cleared. */
  resolvedRules: AlertRule[];
}

/** Four card-level badge values exposed to the frontend; all internal nuance stays in monitorStatus. */
export type DisplayStatus = "ACTIVE" | "TARGET_REACHED" | "REVIEW_REQUIRED" | "CLOSED";

/**
 * The trade card's badge. REVIEW_REQUIRED covers every exit rule (stop, time stop, the 14:45 expiry-day
 * cut-off), invalidation and risk warnings. EXPIRY_APPROACHING stays ACTIVE - with weekly options it would
 * otherwise turn every card red for a whole day. DATA_STALE stays ACTIVE; `dataStale` greys out the P&L.
 */
export function toDisplayStatus(status: MonitorStatus): DisplayStatus {
  switch (status) {
    case "PROFIT_TARGET_REACHED":
      return "TARGET_REACHED";
    case "REVIEW_REQUIRED":
    case "INVALID":
      return "REVIEW_REQUIRED";
    case "EXPIRED":
    case "CLOSED":
    case "ARCHIVED":
      return "CLOSED";
    default:
      return "ACTIVE";
  }
}

/**
 * Advisory reads: kept in the trade's alert list and timeline, but not popped up - they inform a review,
 * they don't call for an action. Risk, exit, target, giveback, expiry and data alerts are never in here.
 */
export const ADVISORY_RULES = new Set<AlertRule>([
  "ODDS_FALLEN", "PREMIUM_LAGGING", "IV_AGAINST", "GREEK_REVIEW", "SCORE_DROP", "EDGE_BELOW", "TESTED_SIDE", "CONFIDENCE_DROP",
  "PREDICTION_WEAKENED", "RISK_REWARD_WORSE", "ADVERSE_MOVE", "EVENT_AHEAD", "ALTERNATIVE_AVAILABLE", "CORRELATED", "RISK_EXPOSURE", "REWARD_TOO_SMALL",
]);

/**
 * A watchlist setup (not bought) only notifies when something decisive happens to it: it reached its target,
 * broke, turned against its direction, hit its risk limit or is on its last day. Its other reads stay on its timeline.
 */
export const IDEA_NOTIFY_RULES = new Set<AlertRule>([
  "PROFIT_TARGET", "TARGET_2", "STRATEGY_INVALID", "PREDICTION_REVERSED", "DIRECTION_CHANGED", "STOP_HIT", "LEVEL_BROKEN", "EXPIRY_DAY", "EXPIRED",
]);

/**
 * Where an alert goes. Popups are only for positions you bought - they ask for an action on real money. A watchlist
 * setup's alert is a notification (badge, Alerts, external channels) only when it is important; otherwise it is kept quietly.
 */
export function alertDelivery(rule: string, severity: string, tradeState: string | null | undefined): { popup: boolean; notify: boolean } {
  if (tradeState === "ENTERED") {
    const notify = !ADVISORY_RULES.has(rule as AlertRule);
    // Paused prices ask nothing of the position - a notification, never a popup.
    return { popup: notify && rule !== "DATA_STALE", notify };
  }
  return { popup: false, notify: IDEA_NOTIFY_RULES.has(rule as AlertRule) || severity === "HIGH" || severity === "CRITICAL" };
}

/** Statuses an advisory read alone moves between - a calmer one is held for STATUS_DWELL_MS before the card shows it. */
const SOFT_STATUSES = new Set<MonitorStatus>(["MONITORING", "IMPROVING", "WEAKENING"]);
export const STATUS_DWELL_MS = 2 * MINUTE;

/**
 * How long calmer advice must hold before it replaces stronger advice. A price that pokes through a level and
 * straight back would otherwise read "close - hold - close" within seconds. Stronger advice always shows at once:
 * an exit, a profit to book or a risk warning is never delayed.
 */
export const ACTION_DWELL_MS = 3 * MINUTE;
/** How strongly each action asks you to act - a move up applies at once, a move down waits ACTION_DWELL_MS. */
const ACTION_STRENGTH: Record<RecommendationAction, number> = {
  NO_DATA: -1,
  HOLD: 0,
  COMPARE_ALTERNATIVES: 1,
  REVIEW_EXIT: 2,
  EXPIRY_WARNING: 3,
  RISK_WARNING: 4,
  BOOK_PARTIAL: 5,
  PROTECT_PROFIT: 6,
  BOOK_FULL: 7,
  INVALIDATED: 8,
  EXIT: 9,
};

/**
 * The action to show, given the one computed now and the one shown before. Missing data in either direction
 * applies at once (it is not a market read), and so does anything stronger; a calmer read holds the previous
 * action until it has persisted for ACTION_DWELL_MS.
 */
/** V2.3 MON-01: mandatory exit decisions stay latched until the position is closed - never downgraded by a later
 * calmer read, nor hidden by stale prices (which cannot prove the exit condition went away). */
export const LATCHED_ACTIONS: ReadonlySet<RecommendationAction> = new Set<RecommendationAction>(["EXIT", "INVALIDATED"]);

export function settleAction(computed: RecommendationAction, previous: RecommendationAction | null | undefined, state: AlertState, now: number): { action: RecommendationAction; held: boolean } {
  if (previous && LATCHED_ACTIONS.has(previous) && ACTION_STRENGTH[computed] < ACTION_STRENGTH[previous]) {
    state.pendingAction = null;
    return { action: previous, held: true };
  }
  if (!previous || previous === computed || computed === "NO_DATA" || previous === "NO_DATA" || ACTION_STRENGTH[computed] > ACTION_STRENGTH[previous]) {
    state.pendingAction = null;
    return { action: computed, held: false };
  }
  const pending = state.pendingAction?.action === computed ? state.pendingAction : { action: computed, since: now };
  if (now - pending.since >= ACTION_DWELL_MS) {
    state.pendingAction = null;
    return { action: computed, held: false };
  }
  state.pendingAction = pending;
  return { action: previous, held: true };
}


const label = (value: string) => value.split("_").map((word) => word.charAt(0) + word.slice(1).toLowerCase()).join(" ");
const inr = (value: number | null) => (value === null ? "n/a" : `${value < 0 ? "-" : ""}₹${Math.abs(Math.round(value)).toLocaleString("en-IN")}`);
const SWING_WINDOW_MS = 30 * MINUTE;
/** One big-move alert at most this often - a reversal minutes later is the same volatile stretch, not news. */
const BIG_MOVE_COOLDOWN_MS = 5 * MINUTE;
/** No big-move alerts this close to expiry: gamma makes every swing "big", and the expiry-day rule already says close. */
const BIG_MOVE_QUIET_BEFORE_EXPIRY_MS = 45 * MINUTE;
/** Rules of the plan itself that say close: they make the recommendation EXIT, and it stands overnight until prices say otherwise. */
/** Profit alerts whose suggested action is to close (the exit rules are in EXIT_RULES). */
const CLOSE_ALERT_RULES = new Set<AlertRule>(["PROFIT_TARGET", "TARGET_2", "TRAIL_STOP", "PROFIT_GIVEBACK", "LEVEL_REACHED"]);
const EXIT_RULES: AlertRule[] = ["STOP_HIT", "USER_RISK_LIMIT", "TIME_STOP", "EXPIRY_DAY", "EVENT_PASSED", "SHORT_DELTA", "INTRADAY_SQUARE_OFF"];
/** Profit-protection levels crossed and held: close to keep what is left. */
const PROTECT_RULES: AlertRule[] = ["BREAKEVEN_STOP", "TRAIL_STOP", "PROFIT_GIVEBACK", "PORTFOLIO_PROFIT", "PORTFOLIO_GIVEBACK"];
const EXIT_RULE_TEXT: Partial<Record<AlertRule, string>> = {
  STOP_HIT: "the plan's risk limit was reached",
  USER_RISK_LIMIT: "your max acceptable loss was reached",
  TIME_STOP: "the plan's time stop was reached",
  INTRADAY_SQUARE_OFF: "a cash short has to be covered before the close",
  EXPIRY_DAY: "the expiry-day cut-off was reached",
  EVENT_PASSED: "the event this trade was built for has passed",
  SHORT_DELTA: "a sold option's delta passed 0.40",
  TARGET_2: "the full-profit level was reached",
  REWARD_TOO_SMALL: "little reward was left for the risk",
  BREAKEVEN_STOP: "the profit fell back to breakeven",
  TRAIL_STOP: "the profit fell to its trailing floor",
  PROFIT_GIVEBACK: "too much of the peak profit was given back",
  PORTFOLIO_PROFIT: "your daily profit goal was reached",
  PORTFOLIO_GIVEBACK: "the day's total profit fell back from its peak",
};
/**
 * Book the rest once this share of the maximum profit is captured (defined-risk structures): the last part
 * of a capped payoff needs the price to finish in the best zone at expiry, and carries most of the risk.
 */
const BOOK_FULL_CAPTURE: Partial<Record<StrategyType, number>> = {
  BULL_CALL_SPREAD: 0.75,
  BEAR_PUT_SPREAD: 0.75,
  BULL_PUT_SPREAD: 0.75,
  BEAR_CALL_SPREAD: 0.75,
  IRON_CONDOR: 0.65,
  BUTTERFLY: 0.5,
  PUT_BUTTERFLY: 0.5,
  IRON_BUTTERFLY: 0.5,
};
/** A break through the plan's level counts once price has held beyond it this long (a 15-minute close, in effect). */
const LEVEL_BREAK_CONFIRM_MS = 15 * MINUTE;
/** Protection only arms once the peak is worth this many times the round-trip charges - below that it is mostly costs. */
const PROTECT_MIN_CHARGES_MULTIPLE = 3;
/** A protection level broken by more than this share of the protection level fires without the confirmation minutes. */
const PROTECT_DECISIVE_FRACTION = 0.25;
/** On a winning trade a prediction against it must be this confident to invalidate it; below that it only tightens the trail. */
const PROFIT_REVERSAL_CONFIDENCE = 55;
const LONG_VOL_IV = new Set<StrategyType>(["LONG_CALL", "LONG_PUT", "LONG_STRADDLE", "LONG_STRANGLE"]);
const BUTTERFLIES = new Set<StrategyType>(["BUTTERFLY", "PUT_BUTTERFLY", "IRON_BUTTERFLY"]);
/** Credit structures whose sold strike is reviewed when tested (0.30 delta / inside half the remaining expected move). */
const TESTED_SIDE_STRATEGIES = new Set<StrategyType>(["IRON_CONDOR", "BULL_PUT_SPREAD", "BEAR_CALL_SPREAD", "IRON_BUTTERFLY"]);
/** Sold at the money by design: each sold leg starts near 0.50 delta, so "turned directional" is the sold pair's net delta, not each leg's own. */
const ATM_SHORT_STRATEGIES = new Set<StrategyType>(["IRON_BUTTERFLY", "SHORT_STRADDLE"]);
/** A credit plan exits once a sold option's delta (an at-the-money sold pair: its net delta) passes this. */
export const SHORT_DELTA_EXIT = 0.4;
/** The delta exit re-arms only below this - and auto-pilot opens nothing above it, or the plan would close it on the next small move. */
export const SHORT_DELTA_CLEAR = 0.35;

/** The delta(s) the plan's short-delta exit judges, from each leg's current delta. Unknown deltas are left out. Pure. */
export function shortDeltaExposure(strategy: string, legs: ReadonlyArray<{ action: string; optionType: string }>, deltas: ReadonlyArray<number | null | undefined>): number[] {
  const shortDeltas = legs.map((leg, i) => (leg.action === "SELL" && leg.optionType !== "EQ" ? deltas[i] : null)).filter((d): d is number => typeof d === "number");
  // An at-the-money sold pair (call delta ~+0.5, put ~-0.5) nets to ~0; it turns directional as that net grows.
  if (!ATM_SHORT_STRATEGIES.has(strategy as StrategyType)) return shortDeltas;
  return shortDeltas.length >= 2 ? [round2(shortDeltas.reduce((sum, d) => sum + d, 0))] : [];
}

/** The largest short-delta exposure a new credit position would start with; null = not a credit plan, or no delta known. Pure. */
export function entryShortDelta(opp: { strategy: string; exitPlan?: { kind?: string } | null; legs?: ReadonlyArray<{ action: string; optionType: string; delta?: number | null }> | null }): number | null {
  if (opp.exitPlan?.kind !== "CREDIT" || !opp.legs?.length) return null;
  const exposure = shortDeltaExposure(opp.strategy, opp.legs, opp.legs.map((leg) => leg.delta));
  return exposure.length ? round2(Math.max(...exposure.map(Math.abs))) : null;
}
const istDay = (ms: number) => new Date(ms + 330 * MINUTE).toISOString().slice(0, 10);
/** The plan closes expiry-day positions by 14:45 IST; the cut-off alert starts at 14:00 (1.5h before the 15:30 expiry) to leave time to act. */
const EXPIRY_DAY_HOURS = 1.5;
const istTime = (ms: number) => `${new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false })} IST`;
const LONG_VOL = new Set<StrategyType>(["LONG_STRADDLE", "LONG_STRANGLE"]);

/** ITM check for settlement risk - an option leg that would be exercised at this spot. */
export function isInTheMoney(leg: Pick<StrategyLegDto, "optionType" | "strike">, spot: number): boolean {
  if (leg.optionType === "CE") return spot > leg.strike;
  if (leg.optionType === "PE") return spot < leg.strike;
  return false;
}

/**
 * Expiry estimate for an idea from intrinsic value at the last underlying
 * price on expiry day. Only resolved when every option leg expires that day
 * and the spot is from that day - otherwise it says why not.
 */
export function expiryOutcomeEstimate(legs: StrategyLegDto[], entries: number[], units: number, expiryDate: string, spot: { price: number; capturedAt: number } | null, isIndex: boolean): ExpiryOutcome {
  const settlementNote = isIndex
    ? "Index options are cash-settled at the exchange's final settlement price; this uses the last traded index price, so the real figure can differ slightly."
    : "In-the-money stock options are physically settled (delivery of shares); this is the intrinsic-value estimate only.";
  const day = expiryDate.slice(0, 10);
  if (legs.some((leg) => leg.optionType !== "EQ" && String(leg.expiry).slice(0, 10) !== day)) {
    return { resolved: false, spotAtExpiry: null, valuePerUnit: null, pnlEstimate: null, basis: null, note: "A later-expiry leg is still trading (calendar/diagonal) - its value at this expiry is not intrinsic, so no estimate is made." };
  }
  if (!spot || new Date(spot.capturedAt).toISOString().slice(0, 10) !== day) {
    return { resolved: false, spotAtExpiry: null, valuePerUnit: null, pnlEstimate: null, basis: null, note: "No underlying price from expiry day was recorded, so the expiry result is unknown." };
  }
  let value = 0;
  let entryValue = 0;
  legs.forEach((leg, index) => {
    const sign = leg.action === "BUY" ? 1 : -1;
    const intrinsic = leg.optionType === "CE" ? Math.max(0, spot.price - leg.strike) : leg.optionType === "PE" ? Math.max(0, leg.strike - spot.price) : spot.price;
    value += sign * intrinsic;
    entryValue += sign * entries[index];
  });
  return { resolved: true, spotAtExpiry: spot.price, valuePerUnit: round2(value), pnlEstimate: round2((value - entryValue) * units), basis: "INTRINSIC_AT_LAST_SPOT", note: settlementNote };
}

/**
 * Model chance (0-1) the position finishes in profit at expiry: terminal price lognormal at `iv` (no drift),
 * expiry payoff from the legs' intrinsic values against their entry prices. Null when it can't be estimated.
 */
export function profitProbability(legs: StrategyLegDto[], entries: number[], spot: number | null, iv: number | null, years: number): number | null {
  if (!spot || !iv || iv <= 0 || years <= 0 || legs.some((leg) => leg.optionType === "EQ")) return null;
  const sd = iv * Math.sqrt(years);
  let probability = 0;
  const step = 0.02;
  for (let z = -5; z <= 5; z += step) {
    const price = spot * Math.exp(-0.5 * sd * sd + sd * z);
    const payoff = legs.reduce((sum, leg, i) => {
      const intrinsic = leg.optionType === "CE" ? Math.max(0, price - leg.strike) : Math.max(0, leg.strike - price);
      return sum + (leg.action === "BUY" ? 1 : -1) * (intrinsic - entries[i]);
    }, 0);
    if (payoff > 0) probability += (Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)) * step;
  }
  return Math.min(1, Math.max(0, probability));
}

function severityFor(entered: boolean, idea: AlertSeverity, position: AlertSeverity): AlertSeverity {
  return entered ? position : idea;
}

export function evaluateLockedTrade(trade: LockedTradeInput, ctx: MonitorContext): MonitorResult {
  const result = evaluateCore(trade, ctx);
  const before = trade.alertState?.rules ?? {};
  const resolvedRules = (Object.keys(before) as AlertRule[]).filter((rule) => before[rule]?.active && !result.alertState.rules[rule]?.active);
  return { ...result, resolvedRules };
}

function evaluateCore(trade: LockedTradeInput, ctx: MonitorContext): Omit<MonitorResult, "resolvedRules"> {
  const state: AlertState = trade.alertState ? JSON.parse(JSON.stringify(trade.alertState)) : emptyAlertState();
  const prefs = applySensitivity(ctx.prefs);
  const lean = leanOf(trade.strategy);
  const pred = ctx.prediction ?? null;
  const pred0 = trade.snapshot?.prediction ?? null;
  const inFavour = (p: { probabilityUp: number } | null) => (p === null ? null : lean === "UP" ? p.probabilityUp : lean === "DOWN" ? 1 - p.probabilityUp : null);
  const confidenceThen = inFavour(pred0) === null ? null : Math.round(inFavour(pred0)! * 100);
  const confidenceNow = inFavour(pred) === null ? null : Math.round(inFavour(pred)! * 100);
  const sameWayAsLean = (direction: string | undefined) => (lean === "UP" && direction === "UP") || (lean === "DOWN" && direction === "DOWN");
  const viewThen = pred0 ? viewLabel(pred0.direction) : lean === "UP" ? "Bullish" : lean === "DOWN" ? "Bearish" : lean === "NEUTRAL" ? "Sideways" : label(lean);
  const viewNow = pred
    ? viewLabel(pred.direction, sameWayAsLean(pred.direction) && ((confidenceThen !== null && confidenceNow !== null && confidenceThen - confidenceNow >= prefs.confidenceDropPoints / 2) || pred.directionConfidence < MIN_REVERSAL_CONFIDENCE))
    : "No fresh prediction";
  const entered = trade.tradeState === "ENTERED";
  let spreadNote: string | null = null;
  const remainingLots = Math.max(0, trade.lots - trade.exitedLots);
  const units = remainingLots * trade.lotSize;
  const entries = entryPrices(trade.legs, trade.entryFills);
  // A legged entry (some legs filled, others not) is valued on what is actually open on each leg.
  const legLots = trade.legLots && trade.legLots.length === trade.legs.length ? trade.legLots : null;
  const legged = !!legLots && legLots.some((lots) => lots !== trade.lots);
  const legUnits = legLots ? legLots.map((lots) => Math.max(0, lots - trade.exitedLots) * trade.lotSize) : undefined;
  const valuation = valueStrategy(trade.legs, ctx.quotes, { entries, units, now: ctx.now, staleAfterMs: prefs.staleAfterSeconds * 1000, feedConnected: ctx.feedConnected, legUnits });
  const isIndex = INDEX_UNDERLYINGS.has(trade.underlyingSymbol.toUpperCase());
  /** Cash equity: a quantity of shares, not lots of legs - and no structural maximum loss (the "max loss" is the stop distance). */
  const isStock = trade.legs.length > 0 && trade.legs.every((leg) => leg.optionType === "EQ");
  const unitsWord = isStock ? "shares" : "lots";
  const expiryDate = earliestExpiry(trade.legs, trade.expiry);
  const hoursToExpiry = (expiryTime(expiryDate) - ctx.now) / HOUR;
  const spotFresh = ctx.spot !== null && Number.isFinite(ctx.spot.price) && ctx.spot.price > 0 && Number.isFinite(ctx.spot.capturedAt) && ctx.spot.capturedAt <= ctx.now + 5000 && ctx.feedConnected && ctx.now - ctx.spot.capturedAt <= prefs.staleAfterSeconds * 1000;
  const spot = ctx.spot?.price ?? null;
  const dataStale = ctx.marketOpen && (valuation.staleLegs.length > 0 || valuation.missingLegs.length > 0 || !spotFresh);
  // A contract changed under the position (lot size, strike, delisting): its numbers would describe terms that no longer apply.
  const contractIssues = ctx.contractIssues ?? [];
  const reliable = ctx.marketOpen && !dataStale && contractIssues.length === 0 && valuation.pnl !== null;
  const pnl = reliable ? valuation.pnl : null;
  const cooldownMs = prefs.cooldownMinutes * MINUTE;
  const reasons: string[] = [];
  const conditions = new Set<AlertRule>();
  const alerts: AlertDraft[] = [];
  const strategyLabel = label(trade.strategy);
  const pnlWord = entered ? "estimated" : "simulated";

  const target = trade.rules?.targetPnl ?? round2(trade.exitPlan.targetPnl * remainingLots);
  const stop = round2(trade.exitPlan.stopPnl * remainingLots);
  // While legged the planned cap doesn't hold - the unfilled leg was the protection.
  const maxLossTotal = trade.maxLoss !== null && !legged ? trade.maxLoss * remainingLots : null;
  const maxProfitTotal = trade.maxProfit !== null && !legged ? trade.maxProfit * remainingLots : null;

  let peakPnl = trade.peakPnl;
  let troughPnl = trade.troughPnl;
  let peakChanged = false;
  let troughChanged = false;
  if (pnl !== null) {
    if (pnl > peakPnl) {
      peakPnl = pnl;
      peakChanged = true;
    }
    if (troughPnl === null || pnl < troughPnl) {
      troughPnl = pnl;
      troughChanged = true;
    }
  }

  const ivNow = meanOptionIv(trade.legs.map((leg, i) => ({ optionType: leg.optionType, iv: ctx.quotes[i]?.iv ?? null })));
  const ivAtLock = trade.snapshot?.ivMean ?? meanOptionIv(trade.legs);
  const ivChangePercent = ivNow !== null && ivAtLock !== null ? round2((ivNow / ivAtLock - 1) * 100) : null;
  const netDeltaNow = netDelta(trade.legs, ctx.quotes.map((q) => q?.delta), units);
  const remainingRiskReward = pnl !== null && maxProfitTotal !== null && maxLossTotal !== null && maxLossTotal + pnl > 0 ? round2((maxProfitTotal - pnl) / (maxLossTotal + pnl)) : null;

  // Profit rules run on NET P&L - after the round-trip charges of the open lots - so a "profit" the costs
  // would eat is never booked or protected. Risk rules (stop, max loss) stay on the executable P&L.
  const charges = trade.chargesEstimate && trade.lots > 0 ? round2((trade.chargesEstimate * remainingLots) / trade.lots) : 0;
  const net = pnl !== null ? round2(pnl - charges) : null;
  const peakNet = round2(peakPnl - charges);
  const credit = trade.exitPlan.kind === "CREDIT";
  const target2 = Math.max(target, round2((trade.exitPlan.target2Pnl ?? 0) * remainingLots));
  const capture = BOOK_FULL_CAPTURE[trade.strategy] ?? null;
  const protectConfirmMs = prefs.protectConfirmMinutes * MINUTE;
  // A day's typical move for this underlying, from the lock's expected move to expiry - so a 1.5% move
  // isn't treated the same on an index as on a volatile stock.
  const daysAtLock = trade.snapshot?.lockedAt ? (expiryTime(expiryDate) - Date.parse(trade.snapshot.lockedAt)) / 86_400_000 : null;
  const dailyMovePercent = trade.snapshot?.expectedMovePercent && daysAtLock && daysAtLock > 0 ? trade.snapshot.expectedMovePercent / Math.sqrt(Math.max(1, daysAtLock)) : null;
  const moveThreshold = Math.max(prefs.adverseMovePercent, dailyMovePercent !== null ? 0.75 * dailyMovePercent : 0);

  const baseValues = (): AlertDraft["values"] => ({
    pnl: { original: 0, current: pnl },
    strategyValuePerUnit: { original: valuation.entryValuePerUnit, current: valuation.valuePerUnit },
    spot: { original: trade.snapshot?.spot ?? null, current: spot },
    view: { original: viewThen, current: viewNow },
    confidence: { original: confidenceThen, current: confidenceNow },
    score: { original: trade.snapshot?.score ?? null, current: ctx.radar?.sameStrategy?.score ?? null },
    ivMean: { original: ivAtLock, current: ivNow },
  });

  // --- expiry & lifecycle ---------------------------------------------------
  const expired = hoursToExpiry <= 0;
  let expiryOutcome: ExpiryOutcome | null = null;
  if (expired) {
    expiryOutcome = expiryOutcomeEstimate(trade.legs, entries, units, expiryDate, ctx.spot, isIndex);
    const estimate = expiryOutcome.resolved ? ` Estimated settlement from the closing price ${expiryOutcome.spotAtExpiry}: ${inr(expiryOutcome.pnlEstimate!)} - an estimate; your broker's contract note is the final figure.` : "";
    reasons.push(entered ? `Contract expired - confirm the settlement with your broker, then record the exit.${estimate}` : `Expired. ${expiryOutcome.note}`.trim());
  }

  const finalStatus = (): MonitorStatus | null => {
    if (trade.archived) return "ARCHIVED";
    if (trade.tradeState === "EXITED") return "CLOSED";
    if (expired) return "EXPIRED";
    if (trade.paused && !entered) return "PAUSED";
    return null;
  };

  const fixed = finalStatus();
  if (fixed && fixed !== "EXPIRED") {
    return { monitorStatus: fixed, reasons: [fixed === "PAUSED" ? "Monitoring paused by you - no alerts until you resume." : label(fixed)], valuation, pnlKind: null, reliable: false, dataStale: false, spot, ivChangePercent, netDeltaNow, remainingRiskReward, hoursToExpiry, peakPnl: trade.peakPnl, troughPnl: trade.troughPnl, peakChanged: false, troughChanged: false, targetReached: false, alerts: [], alertState: state, expired, expiryOutcome: null, recommendation: null };
  }

  // Episode alerts are numbered; keyed alerts (expiry threshold, event, alternative) carry their key.
  const pushAlert = (rule: AlertRule, severity: AlertSeverity, title: string, message: string, ruleReasons: string[], suggestedAction: string, extraValues: AlertDraft["values"] = {}, key?: string) => {
    // Pausing an entered position only quiets routine notifications; risk evaluation continues.
    if (trade.paused && entered && severity !== "HIGH" && severity !== "CRITICAL" && !CRITICAL_EPISODE_RULES.has(rule)) return;
    const episode = state.rules[rule]?.episode ?? 1;
    alerts.push({
      id: `${trade.id}:${rule}:${key ? `k-${key.replace(/[^A-Za-z0-9_.-]/g, "")}` : episode}`,
      rule,
      severity,
      title,
      message,
      reasons: ruleReasons,
      suggestedAction,
      values: { ...baseValues(), ...extraValues },
      previousState: trade.monitorStatus,
      newState: trade.monitorStatus, // filled in below once the new status is known
      recommendation: null,
    });
  };

  if (expired) {
    if (stepKeyed(state, "EXPIRED", expiryDate, { now: ctx.now })) {
      const outcomeText = expiryOutcome?.resolved ? `Estimated expiry value ${inr(expiryOutcome.pnlEstimate)} (${pnlWord}). ${expiryOutcome.note}` : expiryOutcome?.note ?? "";
      pushAlert(
        "EXPIRED",
        severityFor(entered, "INFO", "HIGH"),
        `${trade.underlyingSymbol} ${strategyLabel} has expired`,
        entered ? `The ${expiryDate} contracts have expired. Settlement depends on the exchange's final price${isIndex ? "" : " and, for in-the-money stock options, physical delivery"} - confirm it with your broker and record the exit.` : `The locked idea reached expiry on ${expiryDate}. ${outcomeText}`.trim(),
        reasons,
        entered ? "Check the settlement in your broker account, then mark the trade exited." : "Review the outcome; the idea is no longer monitored.",
        {},
        expiryDate
      );
    }
    const result = { monitorStatus: "EXPIRED" as MonitorStatus, reasons, valuation, pnlKind: null, reliable: false, dataStale: false, spot, ivChangePercent, netDeltaNow, remainingRiskReward, hoursToExpiry, peakPnl: trade.peakPnl, troughPnl: trade.troughPnl, peakChanged: false, troughChanged: false, targetReached: false, alerts, alertState: state, expired, expiryOutcome, recommendation: null };
    for (const alert of alerts) alert.newState = "EXPIRED";
    return result;
  }

  // --- expiry reminders (also outside market hours) -----------------------
  const reminders = trade.rules?.expiryReminderHours?.length ? [...trade.rules.expiryReminderHours].sort((a, b) => b - a) : prefs.expiryReminderHours;
  const crossed = reminders.filter((h) => hoursToExpiry <= h);
  const hasOptionLegs = trade.legs.some((leg) => leg.optionType !== "EQ");
  const settlementRisk = entered && !isIndex && spot !== null && hoursToExpiry <= 24 && trade.legs.some((leg) => isInTheMoney(leg, spot));
  if (settlementRisk && stepKeyed(state, "EXPIRY_REMINDER", "settlement", { now: ctx.now })) {
    pushAlert(
      "EXPIRY_REMINDER",
      "CRITICAL",
      `${trade.underlyingSymbol}: physical settlement risk`,
      `Expiry is in ${Math.max(0, Math.round(hoursToExpiry))}h and at least one leg is in the money. In-the-money stock options are physically settled. If held to expiry, ${settlementObligations(trade.legs, spot!, remainingLots * trade.lotSize, trade.underlyingSymbol).join("; and ") || "you may have to deliver or take delivery of shares"} - and the broker may square it off for you, or block extra margin, before then.`,
      [`In-the-money leg(s) at spot ${spot}`, `${Math.round(hoursToExpiry * 10) / 10}h to expiry`],
      "Close the in-the-money leg (or the whole position) today, unless you really mean to buy or deliver the shares.",
      {},
      "settlement"
    );
  } else if (crossed.length > 0 && !(hasOptionLegs && hoursToExpiry <= EXPIRY_DAY_HOURS)) {
    // Inside the expiry-day cut-off window the EXPIRY_DAY alert says what to do; a reminder on top is noise.
    const threshold = crossed[crossed.length - 1];
    if (stepKeyed(state, "EXPIRY_REMINDER", `${threshold}h`, { now: ctx.now })) {
      const severity: AlertSeverity = threshold > 24 ? "INFO" : threshold > 4 ? "WARNING" : entered ? "HIGH" : "WARNING";
      pushAlert(
        "EXPIRY_REMINDER",
        severity,
        `${trade.underlyingSymbol} ${strategyLabel} expires in ${threshold <= 1 ? "under an hour" : `${threshold}h or less`}`,
        `Expiry ${expiryDate} 15:30 IST. Near expiry, premiums move faster, spreads widen and gamma risk rises.${entered ? (hasOptionLegs ? " The plan closes option positions by 14:45 IST on expiry day - plan your exit, or roll, before then." : " Decide whether to close or hold.") : ""}`,
        [`${Math.round(hoursToExpiry * 10) / 10}h to expiry`],
        entered ? "Review liquidity and decide whether to exit before expiry." : "Review whether this idea still makes sense this close to expiry.",
        {},
        `${threshold}h`
      );
    }
  }

  if (!ctx.marketOpen) {
    reasons.push("Market closed - figures are from the last session and no price alerts are sent.");
    // Prices stopping at the close is not stale data - end any stale episode so its alert is cleared, not left open overnight.
    if (state.rules.DATA_STALE?.active) state.rules.DATA_STALE = { ...state.rules.DATA_STALE, active: false, since: null };
    // What the plan said to do in the last session is not "hold" just because prices stopped - an exit, a booking or a
    // protection stands until the open says otherwise. A time stop with the last net P&L in profit is a booking.
    const active = (rules: AlertRule[]) => rules.filter((rule) => state.rules[rule]?.active);
    const lastNet = trade.lastPnl !== null ? trade.lastPnl - charges : null;
    const timeStopBook = !!state.rules.TIME_STOP?.active && lastNet !== null && lastNet > 0;
    const openExits = active(EXIT_RULES).filter((rule) => !(rule === "TIME_STOP" && timeStopBook));
    const openBooks = [...active(["TARGET_2", "REWARD_TOO_SMALL"]), ...(timeStopBook ? (["TIME_STOP"] as AlertRule[]) : [])];
    const openProtects = active(PROTECT_RULES);
    const carried: AlertRule[] = openExits.length ? openExits : openBooks.length ? openBooks : openProtects;
    const closedAction: RecommendationAction = openExits.length ? "EXIT" : openBooks.length ? "BOOK_FULL" : openProtects.length ? "PROTECT_PROFIT" : hoursToExpiry <= 24 ? "EXPIRY_WARNING" : "HOLD";
    const status: MonitorStatus = openExits.length ? "REVIEW_REQUIRED" : openBooks.length ? "PROFIT_TARGET_REACHED" : openProtects.length ? "WEAKENING" : hoursToExpiry <= 24 ? "EXPIRY_APPROACHING" : trade.monitorStatus === "DATA_STALE" ? "MONITORING" : trade.monitorStatus;
    for (const alert of alerts) alert.newState = status;
    const recommendation: Recommendation = {
      action: closedAction,
      headline: `${(entered ? RECOMMENDATION_HEADLINE : IDEA_HEADLINE)[closedAction]} - market closed`,
      whatChanged: carried.map((rule) => `In the last session ${EXIT_RULE_TEXT[rule] ?? label(rule).toLowerCase()}`),
      whyItMatters: carried.length ? `${(entered ? WHY_IT_MATTERS : IDEA_WHY)[closedAction]} Prices are re-checked at the open.` : `The market is closed; the ${entered ? "position" : "idea"} is re-checked against fresh prices at the open.`,
      signals: pred ? [`Last prediction: ${viewLabel(pred.direction)}, ${pred.directionConfidence}/100 confidence`] : [],
      risk: { pnl: null, remainingUpside: null, remainingDownside: null, rewardRisk: null },
      invalidatesIf: [],
      view: { original: viewThen, current: viewNow },
      confidence: { original: confidenceThen, current: confidenceNow },
      dataAsOf: valuation.oldestQuoteAt !== null ? new Date(valuation.oldestQuoteAt).toISOString() : null,
      freshnessSeconds: valuation.oldestQuoteAt !== null ? Math.round((ctx.now - valuation.oldestQuoteAt) / 1000) : null,
    };
    for (const alert of alerts) alert.recommendation = closedAction;
    return { monitorStatus: status, reasons, valuation, pnlKind: null, reliable: false, dataStale: false, spot, ivChangePercent, netDeltaNow, remainingRiskReward, hoursToExpiry, peakPnl: trade.peakPnl, troughPnl: trade.troughPnl, peakChanged: false, troughChanged: false, targetReached: false, alerts, alertState: state, expired: false, expiryOutcome: null, recommendation };
  }

  // --- contract integrity -------------------------------------------------------
  if (contractIssues.length) {
    reasons.push(...contractIssues);
    conditions.add("CONTRACT_CHANGED");
    if (stepKeyed(state, "CONTRACT_CHANGED", contractIssues.join("|").slice(0, 200), { now: ctx.now })) {
      pushAlert(
        "CONTRACT_CHANGED",
        severityFor(entered, "HIGH", "CRITICAL"),
        `${trade.underlyingSymbol} ${strategyLabel}: contract details changed`,
        `${contractIssues.join(". ")}. P&L and price alerts for this position are paused, because they would use terms that no longer apply.`,
        contractIssues,
        entered ? "Check the position in your broker, then record its exit or lock the current setup again." : "Lock the current setup again if you still want to follow it."
      );
    }
  }

  // --- legging: only part of the strategy is filled -------------------------------
  if (legged && entered) {
    const short = trade.legs.map((leg, i) => ({ leg, i, filled: legLots![i] })).filter(({ filled }) => filled !== trade.lots);
    const what = short.map(({ leg, i, filled }) => `${legName(leg, i)} ${filled} of ${trade.lots} lot(s)`).join(", ");
    reasons.push(`Only part of the strategy is filled: ${what}`);
    conditions.add("LEGGED");
    if (stepKeyed(state, "LEGGED", legLots!.join(","), { now: ctx.now })) {
      pushAlert(
        "LEGGED",
        "CRITICAL",
        `${trade.underlyingSymbol} ${strategyLabel}: only part of the position is filled`,
        `Filled so far: ${what}. Until every leg is filled this is not the planned ${strategyLabel} - its maximum loss is not capped the way the plan assumes, and the P&L shown is for the legs actually held.`,
        reasons.slice(-1),
        "Fill the missing leg(s) or close what is filled, then record it here."
      );
    }
  }

  // --- data quality ---------------------------------------------------------
  // The card says "No fresh data" at once; the alert waits until it has lasted - a quiet option leg often skips a scan.
  const staleFor = persisted(state, "DATA_STALE", dataStale, ctx.now, STALE_ALERT_AFTER_MS);
  if (dataStale) {
    const which = [...new Set([...valuation.staleLegs, ...valuation.missingLegs])].map((i) => legName(trade.legs[i], i));
    reasons.push(`Data unreliable - ${[...which, ...(!spotFresh ? ["underlying price"] : [])].join(", ")} stale, missing or invalid. P&L and price-based exit signals are paused until valid prices return.`);
    conditions.add("DATA_STALE");
  }
  const staleSince = state.rules.DATA_STALE?.since ?? null;
  const staleMs = staleSince !== null ? ctx.now - staleSince : 0;
  // Always stepped, so the episode ends (and its alert is marked cleared) the moment fresh prices return.
  if (stepEpisode(state, "DATA_STALE", { trigger: staleFor, hold: dataStale, now: ctx.now, cooldownMs, urgent: entered })) {
    pushAlert(
      "DATA_STALE",
      severityFor(entered, "INFO", "WARNING"), // an idea's prices pausing in a feed hiccup is not worth a popup
      `${trade.underlyingSymbol} ${strategyLabel}: market data is stale`,
      "Required prices are stale, missing or invalid. P&L and price-based exit claims are unavailable until valid data returns; time and expiry controls remain active.",
      reasons.slice(-1),
      "Check the price in your broker app before acting."
    );
  }
  // Keyed by when this stale run started, so it fires once per run.
  const longStaleKey = `long-${staleSince}`;
  if (entered && dataStale && staleMs >= 5 * MINUTE && stepKeyed(state, "DATA_STALE", longStaleKey, { now: ctx.now })) {
    pushAlert(
      "DATA_STALE",
      severityFor(entered, "INFO", "HIGH"),
      `${trade.underlyingSymbol}: no live prices for an open position for 5+ minutes`,
      "Your entered position cannot be monitored right now. Risk limits and exit conditions are not being checked.",
      reasons.slice(-1),
      "Monitor the position directly in your broker app until data returns.",
      {},
      longStaleKey
    );
  }

  // --- liquidity (only meaningful when quotes are fresh) -------------------
  const illiquidLegs = trade.legs
    .map((leg, i) => ({ leg, i, spread: legSpreadPercent(ctx.quotes[i]), close: closingPrice(leg, ctx.quotes[i]) }))
    // Cash-equity ticks often carry no depth (valued at LTP) - that alone is not illiquidity; an option needs a two-sided quote.
    .filter(({ leg, spread, close }) => close === null || (spread === null && leg.optionType !== "EQ") || (spread !== null && spread > prefs.maxSpreadPercent));
  const illiquidPersisted = persisted(state, "LEG_ILLIQUID", illiquidLegs.length > 0, ctx.now, 45_000);
  if (illiquidLegs.length > 0) {
    reasons.push(`Illiquid: ${illiquidLegs.map(({ leg, i, spread }) => `${legName(leg, i)} ${spread === null ? "has no executable quote" : `spread ${Math.round(spread)}%`}`).join("; ")}`);
    conditions.add("LEG_ILLIQUID");
  }
  if (stepEpisode(state, "LEG_ILLIQUID", { trigger: illiquidPersisted, hold: illiquidLegs.length > 0, now: ctx.now, cooldownMs })) {
    pushAlert(
      "LEG_ILLIQUID",
      severityFor(entered, "WARNING", "HIGH"),
      `${trade.underlyingSymbol} ${strategyLabel}: a leg is illiquid`,
      `${reasons[reasons.length - 1]}. Closing at a fair price may not be possible right now.`,
      reasons.slice(-1),
      entered ? "Use limit orders and check the depth before exiting." : "Treat the simulated value with caution."
    );
  }

  // --- short strike at the price close to expiry (gamma / pin risk) --------
  if (spotFresh && spot !== null && hoursToExpiry <= 24) {
    const pinned = trade.legs.filter((leg) => leg.action === "SELL" && leg.optionType !== "EQ" && Math.abs(spot - leg.strike) / spot <= PIN_DISTANCE);
    if (pinned.length) {
      conditions.add("EXPIRY_RISK");
      reasons.push(`Short ${pinned.map((leg) => `${leg.strike} ${leg.optionType}`).join(", ")} within 0.5% of spot ${spot} with ${Math.round(hoursToExpiry * 10) / 10}h to expiry`);
      if (stepKeyed(state, "EXPIRY_RISK", expiryDate, { now: ctx.now })) {
        pushAlert(
          "EXPIRY_RISK",
          severityFor(entered, "WARNING", "HIGH"),
          `${trade.underlyingSymbol} ${strategyLabel}: short strike at the price near expiry`,
          `Spot ${spot} is within 0.5% of your short ${pinned.map((leg) => `${leg.strike} ${leg.optionType}`).join(", ")} with ${Math.round(hoursToExpiry * 10) / 10}h left. Small moves now swing the outcome sharply and time value is collapsing - holding to expiry is not automatically profitable.`,
          reasons.slice(-1),
          entered ? "Decide before the close whether to exit or roll - nothing is done automatically." : "Review what this idea would do at expiry."
        );
      }
    }
  }

  // --- thesis / invalidation (spot or radar based) --------------------------
  const levels = trade.invalidationLevels;
  const levelBroken = spotFresh && spot !== null && levels ? (levels.below !== null && spot < levels.below ? `Spot ${spot} broke below the invalidation level ${levels.below}` : levels.above !== null && spot > levels.above ? `Spot ${spot} broke above the invalidation level ${levels.above}` : null) : null;
  const radarInvalid = ctx.radar?.live && ctx.radar.invalidatedReason ? `Radar dropped this setup: ${ctx.radar.invalidatedReason}` : null;
  // Radar rejection is discovery context, not evidence that the saved thesis broke.
  if (radarInvalid) reasons.push(`${radarInvalid}. This is a new-entry observation; the locked trade is assessed against its own plan.`);
  const invalidReason = levelBroken;
  if (invalidReason) {
    reasons.push(invalidReason);
    conditions.add("STRATEGY_INVALID");
  }
  if (stepEpisode(state, "STRATEGY_INVALID", { trigger: !!invalidReason, hold: !!invalidReason, now: ctx.now, cooldownMs, urgent: entered })) {
    pushAlert(
      "STRATEGY_INVALID",
      severityFor(entered, "HIGH", "CRITICAL"),
      `${trade.underlyingSymbol} ${strategyLabel}: original setup no longer valid`,
      `${invalidReason}. The original strategy's conditions are no longer met. Your locked legs are unchanged.`,
      [invalidReason!],
      entered ? "Review the position now - the reason for the trade has gone." : "Review the original vs current comparison before deciding anything.",
      { invalidationLevel: { original: levels?.below ?? levels?.above ?? null, current: spot } }
    );
  }

  const marketThesis = ctx.marketState ? thesisBroken(lean, ctx.marketState) : null;
  // The market-state read and the prediction are separate evidence. While the prediction still backs a directional
  // position with real confidence, a conflicting market-state read is mixed evidence - noted, never called a direction change.
  const modelBacks = !!pred && ((lean === "UP" && pred.direction === "UP") || (lean === "DOWN" && pred.direction === "DOWN")) && pred.directionConfidence >= PROFIT_REVERSAL_CONFIDENCE;
  const thesis = marketThesis && !modelBacks ? marketThesis : null;
  if (marketThesis && modelBacks) reasons.push(`Mixed evidence: ${marketThesis.replace(/^REGIME CHANGED - /, "the market state reads ")}, but the prediction still supports this position (${viewLabel(pred!.direction).toLowerCase()}, ${pred!.directionConfidence}/100) - not treated as a direction change`);
  const thesisHeld = persisted(state, "DIRECTION_CHANGED", !!thesis, ctx.now, ctx.marketState?.state === "PANIC" ? 0 : prefs.predictionPersistSeconds * 1000);
  if (thesisHeld && thesis) {
    reasons.push(thesis);
    conditions.add("DIRECTION_CHANGED");
  }
  if (stepEpisode(state, "DIRECTION_CHANGED", { trigger: thesisHeld, hold: !!thesis, now: ctx.now, cooldownMs })) {
    pushAlert("DIRECTION_CHANGED", severityFor(entered, "WARNING", "HIGH"), `${trade.underlyingSymbol}: market direction changed`, `${thesis}. The view this ${strategyLabel} was built on no longer matches the market.`, [thesis!], "Compare the original strategy with the current market before acting.", {
      marketState: { original: null, current: ctx.marketState?.state ?? null },
    });
  }

  // --- prediction engine: lock-time read vs latest ------------------------------
  // Each change must persist (no alert on a one-scan flicker) and needs real confidence.
  const persistMs = prefs.predictionPersistSeconds * 1000;
  // A model read against a WINNING trade has to be more confident to invalidate it; a weaker one only tightens its trailing floor.
  let modelAgainst = false;
  if (pred && (lean === "UP" || lean === "DOWN")) {
    const leanWord = lean === "UP" ? "bullish" : "bearish";
    const against = (lean === "UP" && pred.direction === "DOWN") || (lean === "DOWN" && pred.direction === "UP");
    const reversed = against && pred.directionConfidence >= (net !== null && net > 0 ? PROFIT_REVERSAL_CONFIDENCE : MIN_REVERSAL_CONFIDENCE);
    if (against && !reversed && net !== null && net > 0) {
      modelAgainst = true;
      reasons.push(`Prediction leaning ${viewLabel(pred.direction).toLowerCase()} (${pred.directionConfidence}/100) against this winning ${leanWord} position - trailing floor tightened`);
    }
    const reversedHeld = persisted(state, "PREDICTION_REVERSED", reversed, ctx.now, persistMs);
    if (reversedHeld) {
      reasons.push(`Prediction turned ${viewLabel(pred.direction).toLowerCase()} (${pred.directionConfidence}/100 confidence) - against this ${leanWord} position`);
      conditions.add("PREDICTION_REVERSED");
    }
    if (stepEpisode(state, "PREDICTION_REVERSED", { trigger: reversedHeld, hold: against, now: ctx.now, cooldownMs })) {
      pushAlert("PREDICTION_REVERSED", severityFor(entered, "WARNING", "HIGH"), `${trade.underlyingSymbol} ${strategyLabel}: prediction reversed`, `The model now reads ${trade.underlyingSymbol} as ${viewLabel(pred.direction).toLowerCase()} (${pred.directionConfidence}/100 confidence), the opposite of the ${leanWord} view this position was locked on. ${pred.summary}`, reasons.slice(-1), "Review the position - the original thesis is no longer supported.");
    }

    const weakened = !against && (pred.direction === "NEUTRAL" || pred.direction === "UNCERTAIN");
    const weakenedHeld = persisted(state, "PREDICTION_WEAKENED", weakened, ctx.now, persistMs);
    if (weakenedHeld) {
      reasons.push(`Prediction now ${viewLabel(pred.direction).toLowerCase()} - the ${leanWord} view has faded`);
      conditions.add("PREDICTION_WEAKENED");
    }
    if (stepEpisode(state, "PREDICTION_WEAKENED", { trigger: weakenedHeld, hold: weakened, now: ctx.now, cooldownMs })) {
      pushAlert("PREDICTION_WEAKENED", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: ${leanWord} view weakening`, `The model's read moved from ${viewThen.toLowerCase()} to ${viewLabel(pred.direction).toLowerCase()}. The trend this position needs is no longer clear.`, reasons.slice(-1), "Review whether to keep the position.");
    }

    const drop = confidenceThen !== null && confidenceNow !== null ? confidenceThen - confidenceNow : null;
    const dropped = drop !== null && drop >= prefs.confidenceDropPoints;
    const droppedHeld = persisted(state, "CONFIDENCE_DROP", dropped, ctx.now, persistMs);
    if (droppedHeld) {
      reasons.push(`Model probability for this position's direction ${confidenceThen}% -> ${confidenceNow}%`);
      conditions.add("CONFIDENCE_DROP");
    }
    // A reversal or a faded view already carries this news at the same or a higher severity - one notification per change.
    const covered = conditions.has("PREDICTION_REVERSED") || conditions.has("PREDICTION_WEAKENED");
    if (stepEpisode(state, "CONFIDENCE_DROP", { trigger: droppedHeld && !covered, hold: drop !== null && drop >= prefs.confidenceDropPoints * 0.75, now: ctx.now, cooldownMs })) {
      pushAlert("CONFIDENCE_DROP", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: model confidence fell`, `The model's probability of the ${leanWord} move this position needs fell from ${confidenceThen}% to ${confidenceNow}%. This is a model estimate, not a certainty.`, reasons.slice(-1), "Review whether the original thesis still holds.");
    }
  } else if (pred && lean === "NEUTRAL" && (pred.direction === "UP" || pred.direction === "DOWN") && pred.directionConfidence >= 60) {
    const challenged = persisted(state, "PREDICTION_WEAKENED", true, ctx.now, persistMs);
    if (challenged) {
      reasons.push(`Strong ${viewLabel(pred.direction).toLowerCase()} read (${pred.directionConfidence}/100) challenges this range position`);
      conditions.add("PREDICTION_WEAKENED");
    }
    if (stepEpisode(state, "PREDICTION_WEAKENED", { trigger: challenged, hold: true, now: ctx.now, cooldownMs })) {
      pushAlert("PREDICTION_WEAKENED", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: range thesis challenged`, `The model now expects a ${viewLabel(pred.direction).toLowerCase()} move (${pred.directionConfidence}/100 confidence); this position profits from a range.`, reasons.slice(-1), "Review whether the range still holds.");
    }
  } else if (pred && lean === "NEUTRAL") {
    persisted(state, "PREDICTION_WEAKENED", false, ctx.now, persistMs);
    stepEpisode(state, "PREDICTION_WEAKENED", { trigger: false, hold: false, now: ctx.now, cooldownMs });
  } else if (!pred) {
    // No fresh read is not a change: a reading after the gap must persist again on its own, and an open alert stays open - nothing cleared.
    for (const rule of ["PREDICTION_REVERSED", "PREDICTION_WEAKENED", "CONFIDENCE_DROP"] as const) {
      const episode = state.rules[rule];
      if (episode?.since) state.rules[rule] = { ...episode, since: null };
    }
  }

  // Your own max acceptable loss: told once if the position can exceed it at all.
  const userLimit = prefs.maxAcceptableLoss && prefs.maxAcceptableLoss > 0 ? prefs.maxAcceptableLoss : null;
  if (userLimit !== null && (maxLossTotal === null || maxLossTotal > userLimit) && stepKeyed(state, "RISK_EXPOSURE", "exposure", { now: ctx.now })) {
    pushAlert("RISK_EXPOSURE", "INFO", `${trade.underlyingSymbol} ${strategyLabel}: can lose more than your limit`, `This position's maximum loss (${maxLossTotal === null ? "unlimited" : inr(-maxLossTotal)}) is beyond your max acceptable loss of ${inr(-userLimit)}. You will be alerted if the loss reaches your limit.`, [`Max loss ${maxLossTotal === null ? "unlimited" : inr(maxLossTotal)} > your limit ${inr(userLimit)}`], "Consider whether the size fits your limit.", {}, "exposure");
  }

  // Shared by the profit rules and the recommendation below.
  const tighten = net !== null && net > 0 && (modelAgainst || conditions.has("PREDICTION_WEAKENED") || conditions.has("CONFIDENCE_DROP"));
  const trailPct = ((credit ? prefs.trailPercentCredit : prefs.trailPercentDebit) / 100) * (tighten ? 0.5 : 1);
  const bookLots = remainingLots >= 2 && trade.exitedLots === 0 ? Math.ceil(remainingLots / 2) : null;
  let trailFloor: number | null = null;

  // --- price-based rules: only on reliable executable P&L -------------------
  if (pnl !== null) {
    const netPnl = net!;

    // Opening gap: the first reliable price of a new session against the last one of the previous session.
    // A gap jumps past levels before any intraday rule can act - the fill is worse than the level.
    const today = istDay(ctx.now);
    if (state.sessionDay !== today) {
      const hadSession = !!state.sessionDay;
      state.sessionDay = today;
      const previous = trade.lastPnl;
      const gapBase = Math.max(maxLossTotal ?? 0, Math.abs(target), Math.abs(stop), 1);
      const pnlGap = previous !== null && Math.abs(pnl - previous) >= gapBase * (prefs.bigMovePercent / 100);
      // The underlying's own gap, against a normal day's move for it.
      const prevClose = ctx.spot?.prevClose ?? null;
      const open = ctx.spot?.dayOpen ?? spot;
      const underlyingGap = prevClose && open ? round2(((open - prevClose) / prevClose) * 100) : null;
      const bigUnderlyingGap = underlyingGap !== null && Math.abs(underlyingGap) >= (dailyMovePercent ?? moveThreshold);
      if (hadSession && (pnlGap || bigUnderlyingGap)) {
        const gap = previous !== null ? round2(pnl - previous) : null;
        const throughStop = previous !== null && stop < 0 && pnl <= stop && previous > stop;
        const throughTarget = previous !== null && target > 0 && netPnl >= target && previous - charges < target;
        const gapText = underlyingGap !== null ? `${trade.underlyingSymbol} opened ${underlyingGap > 0 ? "+" : ""}${underlyingGap}% from the last close${dailyMovePercent !== null ? ` (a normal day is about ${round2(dailyMovePercent)}%)` : ""}` : null;
        reasons.push([gapText, previous !== null ? `${pnlWord} P&L ${inr(previous)} at the last close -> ${inr(pnl)} at the open` : null].filter(Boolean).join("; ") + (throughStop ? " - straight through the risk limit" : throughTarget ? " - straight past Target 1" : ""));
        conditions.add("GAP_OPEN");
        if (stepKeyed(state, "GAP_OPEN", today, { now: ctx.now })) {
          pushAlert(
            "GAP_OPEN",
            throughStop ? severityFor(entered, "HIGH", "CRITICAL") : "WARNING",
            `${trade.underlyingSymbol} ${strategyLabel}: ${pnlGap && gap !== null ? (gap > 0 ? "gapped in your favour" : "gapped against you") : "big opening gap"}`,
            throughStop
              ? `The price opened beyond the risk limit, so closing now fills at ${inr(pnl)} - worse than the ${inr(stop)} limit. A stop is a level to act at, not a guaranteed price.`
              : throughTarget
                ? `The price opened past Target 1 (${inr(target)}). Opening gaps often fade during the session.`
                : pnlGap && gap !== null
                  ? `The P&L moved ${gap > 0 ? "+" : ""}${inr(gap)} overnight, before any intraday rule could act.${gapText ? ` ${gapText}.` : ""}`
                  : `${gapText}. Moves this large at the open often carry on or reverse sharply in the first hour.`,
            reasons.slice(-1),
            throughStop ? (entered ? "The plan says exit - expect a fill worse than the limit." : "This idea gapped through its risk limit.") : throughTarget ? "Book per the plan before the gap fades." : "Check the position against its plan.",
            { gap: { original: previous, current: pnl }, underlyingGapPercent: { original: 0, current: underlyingGap } },
            today
          );
        }
      }
    }
    // Your own max acceptable loss reached.
    const overUser = userLimit !== null && pnl <= -userLimit;
    if (overUser) {
      reasons.push(`Loss ${inr(pnl)} reached your max acceptable loss ${inr(-userLimit!)}`);
      conditions.add("USER_RISK_LIMIT");
    }
    if (stepEpisode(state, "USER_RISK_LIMIT", { trigger: overUser, hold: userLimit !== null && pnl <= -0.9 * userLimit, now: ctx.now, cooldownMs, urgent: entered })) {
      pushAlert("USER_RISK_LIMIT", severityFor(entered, "HIGH", "CRITICAL"), `${trade.underlyingSymbol} ${strategyLabel}: your max acceptable loss reached`, `The ${pnlWord} P&L is ${inr(pnl)}, at or beyond the ${inr(-userLimit!)} you set as your maximum acceptable loss.`, reasons.slice(-1), entered ? "Review the position now." : "This idea has reached your loss limit.");
    }

    // D3: right after the lock the position is marked at the bid, so it shows the spread paid as a loss. While the loss
    // is no more than that entry spread, the risk-limit and approaching alerts wait (a loss beyond it alerts as usual).
    const grace = entered ? spreadGrace({ pnl, entrySpreadCost: entrySpreadCost(trade.legs.filter((leg) => leg.action === "BUY"), units) }) : { active: false, note: null };
    if (grace.note) spreadNote = grace.note;
    // Stop / risk limit.
    const stopHit = !grace.active && stop < 0 && pnl <= stop;
    if (stopHit) {
      reasons.push(`Risk limit hit: ${pnlWord} P&L ${inr(pnl)} <= ${inr(stop)}`);
      conditions.add("STOP_HIT");
    }
    if (stepEpisode(state, "STOP_HIT", { trigger: stopHit, hold: stop < 0 && pnl <= stop * 0.9, now: ctx.now, cooldownMs, urgent: entered })) {
      pushAlert("STOP_HIT", severityFor(entered, "HIGH", "CRITICAL"), `${trade.underlyingSymbol} ${strategyLabel}: risk limit reached`, `The ${pnlWord} P&L is ${inr(pnl)}, at or beyond the plan's risk limit of ${inr(stop)}.`, reasons.slice(-1), entered ? "The plan says exit here - review the position now." : "This idea would have hit its risk limit.", { riskLimit: { original: stop, current: pnl } });
    }

    // Approaching the risk limit / max loss.
    const lossAlert = trade.rules?.lossAlertPnl ?? round2(stop * 0.75);
    const approaching = !grace.active && !stopHit && lossAlert < 0 && pnl <= lossAlert;
    if (approaching) {
      reasons.push(`${pnlWord} P&L ${inr(pnl)} is past ${Math.round((lossAlert / stop) * 100)}% of the risk limit (${inr(stop)})`);
      conditions.add("LOSS_APPROACHING");
    }
    if (stepEpisode(state, "LOSS_APPROACHING", { trigger: approaching, hold: lossAlert < 0 && pnl <= lossAlert * 0.85, now: ctx.now, cooldownMs })) {
      pushAlert("LOSS_APPROACHING", "HIGH", `${trade.underlyingSymbol} ${strategyLabel}: approaching the risk limit`, `The ${pnlWord} P&L is ${inr(pnl)}; the risk limit is ${inr(stop)}.`, reasons.slice(-1), "Decide in advance what you will do if the risk limit is reached.", { riskLimit: { original: stop, current: pnl } });
    }
    const nearMax = !isStock && maxLossTotal !== null && maxLossTotal > 0 && pnl <= -0.9 * maxLossTotal;
    if (nearMax) {
      reasons.push(`Within 10% of the maximum loss (${inr(-maxLossTotal!)})`);
      conditions.add("MAX_LOSS_NEAR");
    }
    if (stepEpisode(state, "MAX_LOSS_NEAR", { trigger: nearMax, hold: maxLossTotal !== null && pnl <= -0.8 * maxLossTotal, now: ctx.now, cooldownMs, urgent: entered })) {
      pushAlert("MAX_LOSS_NEAR", severityFor(entered, "HIGH", "CRITICAL"), `${trade.underlyingSymbol} ${strategyLabel}: near maximum loss`, `The ${pnlWord} P&L ${inr(pnl)} is within 10% of the structure's maximum loss ${inr(-maxLossTotal!)}.`, reasons.slice(-1), entered ? "Review the position immediately." : "This idea is close to its worst case.", { maxLoss: { original: -maxLossTotal!, current: pnl } });
    }

    // --- profit: Target 1, Target 2 / capture, breakeven, trailing floor, give-back - all on NET P&L ---
    const targetHit = target > 0 && netPnl >= target;
    if (targetHit) {
      reasons.push(`Target 1 reached: net ${inr(netPnl)} >= ${inr(target)}`);
      conditions.add("PROFIT_TARGET");
    }
    if (stepEpisode(state, "PROFIT_TARGET", { trigger: targetHit, hold: target > 0 && netPnl >= target * 0.9, now: ctx.now, cooldownMs })) {
      pushAlert(
        "PROFIT_TARGET",
        "WARNING",
        `${trade.underlyingSymbol} ${strategyLabel}: Target 1 reached`,
        `The ${pnlWord} P&L after estimated charges reached ${inr(netPnl)} against Target 1 of ${inr(target)}, at executable bid/ask prices. The profit is not locked in until the position is actually closed.`,
        reasons.slice(-1),
        !entered ? "If you are trading this, review it now." : bookLots ? `Book ${bookLots} of ${remainingLots} ${unitsWord} and let the rest trail ${Math.round(trailPct * 100)}% below its peak.` : "Book it - or, while the setup is still intact, hold it on the trailing floor.",
        { target: { original: target, current: netPnl } }
      );
    }

    // Target 2, or most of a capped maximum profit captured: book the rest.
    const t2Hit = target2 > target && netPnl >= target2;
    const captured = capture !== null && maxProfitTotal !== null && maxProfitTotal > 0 && netPnl >= capture * maxProfitTotal;
    if (t2Hit || captured) {
      reasons.push(t2Hit ? `Target 2 reached: net ${inr(netPnl)} >= ${inr(target2)}` : `${Math.round((netPnl / maxProfitTotal!) * 100)}% of the maximum profit captured - the book-full level for a ${strategyLabel} is ${Math.round(capture! * 100)}%`);
      conditions.add("TARGET_2");
    }
    const fullHold = (target2 > target && netPnl >= target2 * 0.9) || (capture !== null && maxProfitTotal !== null && maxProfitTotal > 0 && netPnl >= capture * maxProfitTotal * 0.9);
    if (stepEpisode(state, "TARGET_2", { trigger: t2Hit || captured, hold: fullHold, now: ctx.now, cooldownMs })) {
      pushAlert(
        "TARGET_2",
        "WARNING",
        `${trade.underlyingSymbol} ${strategyLabel}: book the full profit`,
        `${reasons[reasons.length - 1]}. What is left to gain is small next to what could still be lost before expiry.`,
        reasons.slice(-1),
        entered ? "Book the remaining profit." : "This idea reached its full-profit level.",
        { target2: { original: t2Hit ? target2 : round2(capture! * maxProfitTotal!), current: netPnl } }
      );
    }

    // Protection arms once the gain is real: half of Target 1, and worth several times the charges.
    const armAt = trade.rules?.protectArmPnl ?? round2(target * prefs.protectArmFraction);
    const giveBack = trade.rules?.giveBackPercent ?? prefs.giveBackPercent;
    const armed = target > 0 && armAt > 0 && peakNet >= armAt && peakNet >= PROTECT_MIN_CHARGES_MULTIPLE * charges;
    if (stepEpisode(state, "PROFIT_PROTECTION_ARMED", { trigger: armed, hold: armed, now: ctx.now, cooldownMs: 0 })) {
      pushAlert("PROFIT_PROTECTION_ARMED", "INFO", `${trade.underlyingSymbol} ${strategyLabel}: profit protection active`, `The ${pnlWord} P&L after charges has reached ${inr(peakNet)}. From here you are alerted if it falls back to breakeven, gives back ${giveBack}% of its peak, or - past Target 1 - falls to its trailing floor.`, [`Peak ${inr(peakNet)} >= protection level ${inr(armAt)}`], "No action needed - this is an update.", { protectionLevel: { original: armAt, current: peakNet } });
    }

    // A break through a protection level by more than a quarter of the protection level, on this reading and the
    // previous one, is decisive: it fires without the confirmation minutes. Those only filter noise at the level - in
    // a fast reversal they let the gain go. Two readings, so one bad quote never closes a winner.
    const decisive = round2(PROTECT_DECISIVE_FRACTION * armAt);
    const prevNet = trade.lastPnl !== null ? round2(trade.lastPnl - charges) : null;
    const throughTwice = (level: number) => netPnl <= level - decisive && prevNet !== null && prevNet <= level - decisive;

    // Breakeven: an armed gain back to zero after charges, held - a winner must not become a loser.
    const beBreach = armed && netPnl <= 0;
    const beFast = beBreach && throughTwice(0);
    const beHeld = persisted(state, "BREAKEVEN_STOP", beBreach, ctx.now, protectConfirmMs) || beFast;
    if (beHeld) {
      reasons.push(`Net P&L back to ${inr(netPnl)} after peaking at ${inr(peakNet)} - breakeven protection`);
      conditions.add("BREAKEVEN_STOP");
    }
    if (stepEpisode(state, "BREAKEVEN_STOP", { trigger: beHeld, hold: armed && netPnl <= 0.1 * armAt, now: ctx.now, cooldownMs })) {
      pushAlert("BREAKEVEN_STOP", severityFor(entered, "WARNING", "HIGH"), `${trade.underlyingSymbol} ${strategyLabel}: gain gone - back to breakeven`, beFast ? `The ${pnlWord} P&L after charges peaked at ${inr(peakNet)} and fell straight through breakeven to ${inr(netPnl)}.` : `The ${pnlWord} P&L after charges peaked at ${inr(peakNet)} and has been at ${inr(netPnl)} for ${prefs.protectConfirmMinutes} min.`, reasons.slice(-1), entered ? "Close to stop the gain turning into a loss." : "This idea's gain is gone.", { peak: { original: peakNet, current: netPnl } });
    }

    // Past Target 1 the gain trails its peak; a model read against it tightens the floor.
    trailFloor = target > 0 && peakNet >= target ? round2(Math.max(0, peakNet * (1 - trailPct))) : null;
    const trailBreach = trailFloor !== null && netPnl <= trailFloor && !beBreach;
    const trailFast = trailBreach && throughTwice(trailFloor!);
    const trailHeld = persisted(state, "TRAIL_STOP", trailBreach, ctx.now, protectConfirmMs) || trailFast;
    if (trailHeld) {
      reasons.push(`Net P&L ${inr(netPnl)} at or below the trailing floor ${inr(trailFloor!)} (${Math.round(trailPct * 100)}% below the ${inr(peakNet)} peak)`);
      conditions.add("TRAIL_STOP");
    }
    if (stepEpisode(state, "TRAIL_STOP", { trigger: trailHeld, hold: trailFloor !== null && netPnl <= trailFloor + 0.05 * peakNet, now: ctx.now, cooldownMs })) {
      pushAlert("TRAIL_STOP", severityFor(entered, "WARNING", "HIGH"), `${trade.underlyingSymbol} ${strategyLabel}: trailing floor hit`, trailFast ? `The ${pnlWord} P&L after charges peaked at ${inr(peakNet)} and fell straight through its trailing floor of ${inr(trailFloor!)} to ${inr(netPnl)}.` : `The ${pnlWord} P&L after charges peaked at ${inr(peakNet)} and has held at ${inr(netPnl)}, at or below its trailing floor of ${inr(trailFloor!)} for ${prefs.protectConfirmMinutes} min.`, reasons.slice(-1), entered ? "Close to keep the remaining profit." : "This idea fell to its trailing floor.", { trailFloor: { original: trailFloor, current: netPnl } });
    }

    // Between arming and Target 1: a meaningful give-back of the peak, held.
    const givenBack = armed && trailFloor === null && peakNet > 0 && netPnl <= peakNet * (1 - giveBack / 100) && !beBreach;
    const givenBackFast = givenBack && throughTwice(peakNet * (1 - giveBack / 100));
    const givenBackHeld = persisted(state, "PROFIT_GIVEBACK", givenBack, ctx.now, protectConfirmMs) || givenBackFast;
    if (givenBackHeld) {
      reasons.push(`Gave back ${Math.round((1 - netPnl / peakNet) * 100)}% of the peak ${inr(peakNet)} (net now ${inr(netPnl)})`);
      conditions.add("PROFIT_GIVEBACK");
    }
    if (stepEpisode(state, "PROFIT_GIVEBACK", { trigger: givenBackHeld, hold: armed && netPnl <= peakNet * (1 - (giveBack * 0.8) / 100), now: ctx.now, cooldownMs })) {
      pushAlert(
        "PROFIT_GIVEBACK",
        "WARNING",
        `${trade.underlyingSymbol} ${strategyLabel}: open profit declining`,
        `The ${pnlWord} P&L after charges fell from a peak of ${inr(peakNet)} to ${inr(netPnl)} ${givenBackFast ? "in one fast move" : `and stayed there for ${prefs.protectConfirmMinutes} min`}. Earlier profit is not guaranteed while the position is open.`,
        reasons.slice(-1),
        entered ? "Close to protect the remaining profit." : "The idea's simulated profit is shrinking.",
        { peak: { original: peakNet, current: netPnl } }
      );
    }

    // Big move: a large P&L swing in a short window, either way - noticeable
    // before any target or limit is reached. The window re-bases after each
    // alert and every 30 minutes, so slow drift never counts as a swing. At most
    // one per BIG_MOVE_COOLDOWN_MS, and none in the last BIG_MOVE_QUIET_BEFORE_EXPIRY_MS:
    // near expiry gamma swings the P&L back and forth, and "in your favour" / "against
    // you" every minute is noise - the expiry-day rule already says close, and a move
    // against the position is the risk-limit rules' job.
    const swingBase = Math.max(maxLossTotal ?? 0, Math.abs(target), Math.abs(stop), 1);
    const ref = state.swingRef && ctx.now - state.swingRef.at <= SWING_WINDOW_MS ? state.swingRef : { pnl, at: ctx.now };
    const swing = pnl - ref.pnl;
    if (Math.abs(swing) >= swingBase * (prefs.bigMovePercent / 100) && expiryTime(expiryDate) - ctx.now > BIG_MOVE_QUIET_BEFORE_EXPIRY_MS) {
      const minutes = Math.max(1, Math.round((ctx.now - ref.at) / MINUTE));
      if (stepKeyed(state, "BIG_MOVE", String(ref.at), { now: ctx.now, cooldownMs: BIG_MOVE_COOLDOWN_MS })) {
        const favourable = swing > 0;
        pushAlert(
          "BIG_MOVE",
          "WARNING",
          `${trade.underlyingSymbol} ${strategyLabel}: ${favourable ? "sharp move in your favour" : "sharp move against you"}`,
          `The ${pnlWord} P&L moved ${favourable ? "+" : ""}${inr(swing)} in about ${minutes} min (${inr(ref.pnl)} -> ${inr(pnl)}). ${favourable ? "Gains can reverse just as fast - the profit is not locked in until the position is closed." : "Check whether the original setup still holds."}`,
          [`P&L ${inr(ref.pnl)} -> ${inr(pnl)} in ${minutes} min`],
          favourable ? "Review whether to protect the gain." : "Review the position and its risk limit.",
          { swing: { original: ref.pnl, current: pnl } },
          String(ref.at)
        );
      }
      state.swingRef = { pnl, at: ctx.now };
    } else {
      state.swingRef = ref;
    }

    // Reward/risk at the lock - the yardstick for both rules below.
    const rr0 = trade.snapshot?.riskRewardRatio ?? (trade.maxProfit && trade.maxLoss ? trade.maxProfit / trade.maxLoss : null);
    // In profit, but most of the reward is already captured: little left to gain for what is still at risk. Measured
    // against what the structure offered at entry too - a far-OTM credit spread starts below the absolute level, and
    // would otherwise be "booked" on the first rupee of noise.
    const littleLeftLevel = rr0 !== null && rr0 > 0 ? Math.min(prefs.minRemainingRewardRisk, 0.5 * rr0) : prefs.minRemainingRewardRisk;
    const littleLeft = netPnl > 0 && remainingRiskReward !== null && remainingRiskReward < littleLeftLevel;
    if (littleLeft) {
      reasons.push(`Little left to gain: remaining reward is ${remainingRiskReward}x the remaining risk`);
      conditions.add("REWARD_TOO_SMALL");
    }
    if (stepEpisode(state, "REWARD_TOO_SMALL", { trigger: littleLeft, hold: netPnl > 0 && remainingRiskReward !== null && remainingRiskReward < littleLeftLevel * 1.2, now: ctx.now, cooldownMs })) {
      pushAlert("REWARD_TOO_SMALL", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: little upside left for the risk`, `The ${pnlWord} P&L is ${inr(pnl)}. From here the remaining possible gain (${inr(maxProfitTotal! - pnl)}) is only ${remainingRiskReward}x what could still be lost (${inr(maxLossTotal! + pnl)}). Profit is not locked in until the position is closed.`, reasons.slice(-1), "Book the profit - the rest is not worth its risk.", { rewardRisk: { original: trade.snapshot?.riskRewardRatio ?? null, current: remainingRiskReward } });
    }

    // Remaining risk/reward while losing.
    const rrWorse = remainingRiskReward !== null && rr0 !== null && rr0 > 0 && pnl < 0 && remainingRiskReward < 0.5 * rr0 && remainingRiskReward < 1;
    if (rrWorse) {
      reasons.push(`Remaining reward/risk ${remainingRiskReward} vs ${round2(rr0!)} at lock`);
      conditions.add("RISK_REWARD_WORSE");
    }
    if (stepEpisode(state, "RISK_REWARD_WORSE", { trigger: rrWorse, hold: remainingRiskReward !== null && rr0 !== null && remainingRiskReward < 0.6 * rr0, now: ctx.now, cooldownMs })) {
      pushAlert("RISK_REWARD_WORSE", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: risk/reward deteriorating`, `From here, the remaining reward is ${remainingRiskReward}x the remaining risk, down from ${round2(rr0!)}x when locked.`, reasons.slice(-1), "Check whether the remaining upside still justifies the risk.", { riskReward: { original: round2(rr0!), current: remainingRiskReward } });
    }
  }

  // --- the plan's clock ---------------------------------------------------------
  // Time stop (§46): a debit position that hasn't made half its target by then has run out of time for its
  // move; a credit position is closed by it (the day before expiry). A time stop at expiry itself (older
  // single-leg locks) is left to the expiry-day cut-off below.
  // A hard time stop (a scalp's minutes, an intraday square-off - the trader type's holding period) closes the
  // position whatever its P&L: in profit it's booked (timeStopInProfit below), in loss it's an exit.
  const hardStop = trade.exitPlan.timeStopHard === true;
  const timeStopAt = BUTTERFLIES.has(trade.strategy) && !credit && !hardStop ? butterflyTimeStop(expiryDate) : Date.parse(trade.exitPlan.timeStopAt ?? "");
  const pastTimeStop = Number.isFinite(timeStopAt) && timeStopAt < expiryTime(expiryDate) && ctx.now >= timeStopAt;
  const timeStopHit = pastTimeStop && (credit || hardStop || (net !== null && net < 0.5 * target));
  if (timeStopHit) {
    reasons.push(credit ? `Time stop ${istTime(timeStopAt)} passed - credit positions are closed before the last day` : `Time stop ${istTime(timeStopAt)} passed with the net ${pnlWord} P&L at ${inr(net!)}, below half the ${inr(target)} target`);
    conditions.add("TIME_STOP");
  }
  if (stepEpisode(state, "TIME_STOP", { trigger: timeStopHit, hold: pastTimeStop && (credit || hardStop || net === null || net < 0.6 * target), now: ctx.now, cooldownMs })) {
    pushAlert(
      "TIME_STOP",
      severityFor(entered, "WARNING", "HIGH"),
      `${trade.underlyingSymbol} ${strategyLabel}: time stop reached`,
      hardStop
        ? `${trade.exitPlan.timeStopRule} It is now past ${istTime(timeStopAt)}; the net ${pnlWord} P&L is ${net !== null ? inr(net) : "unknown"}.`
        : credit
        ? `The plan closes this position by ${istTime(timeStopAt)}: on the last day the premium left is small next to the gamma risk.`
        : `At the plan's time stop (${istTime(timeStopAt)}) the net ${pnlWord} P&L is ${inr(net!)}, below half the ${inr(target)} target. The move it needed hasn't come, and time decay takes more of the premium every day from here.`,
      reasons.slice(-1),
      entered ? (net !== null && net > 0 ? "The plan says close - book the small profit before decay takes it." : "The plan says exit - close the position.") : "This idea reached its time stop - don't enter it now.",
      { timeStop: { original: new Date(timeStopAt).toISOString(), current: net } }
    );
  }

  // Cash shorts: a retail short sale in the NSE cash market is intraday only - the broker squares it off around
  // 15:15-15:20 IST, with a charge, and a short it can't cover goes to auction. From 15:00 the plan says cover.
  const istNow = new Date(ctx.now + 5.5 * HOUR);
  const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  const cashShort = trade.legs.some((leg) => leg.optionType === "EQ" && leg.action === "SELL");
  const squareOff = cashShort && ctx.marketOpen && istMinutes >= 15 * 60;
  if (squareOff) {
    reasons.push("Cash short: retail short sales must be covered the same day - the broker squares off around 15:15-15:20 IST");
    conditions.add("INTRADAY_SQUARE_OFF");
  }
  if (stepEpisode(state, "INTRADAY_SQUARE_OFF", { trigger: squareOff, hold: squareOff, now: ctx.now, cooldownMs })) {
    pushAlert(
      "INTRADAY_SQUARE_OFF",
      severityFor(entered, "WARNING", "CRITICAL"),
      `${trade.underlyingSymbol}: cover the short before the close`,
      "A short sale in the cash market can't be held overnight. Cover it yourself by 15:15 IST - otherwise the broker squares it off at around 15:20 with a charge, and a short that can't be covered goes to the exchange auction at a penalty price.",
      reasons.slice(-1),
      entered ? "Buy the shares back now." : "Don't open a cash short this late in the session.",
    );
  }

  // Expiry-day cut-off: whatever the P&L, option positions are closed by 14:45 IST - the final hour's gamma
  // and settlement risk are not worth what is left.
  const lastHours = trade.legs.some((leg) => leg.optionType !== "EQ") && hoursToExpiry <= EXPIRY_DAY_HOURS;
  if (lastHours) {
    reasons.push(`Expiry-day cut-off: ${Math.max(0, Math.round(hoursToExpiry * 60))} min to expiry - the plan closes by 14:45 IST`);
    conditions.add("EXPIRY_DAY");
  }
  if (stepEpisode(state, "EXPIRY_DAY", { trigger: lastHours, hold: lastHours, now: ctx.now, cooldownMs })) {
    pushAlert(
      "EXPIRY_DAY",
      severityFor(entered, "WARNING", "CRITICAL"),
      `${trade.underlyingSymbol} ${strategyLabel}: close before expiry`,
      `Expiry is at 15:30 IST today. The plan closes expiry-day positions by 14:45 IST whatever the P&L - in the final hour small moves swing the result sharply${isIndex ? "" : " and in-the-money stock options settle physically"}.`,
      reasons.slice(-1),
      entered ? "Close the position by 14:45 IST." : "This idea expires today - don't enter it now."
    );
  }

  // --- underlying move against the strategy --------------------------------
  const spot0 = trade.snapshot?.spot ?? null;
  const moveSinceLock = spotFresh && spot !== null && spot0 ? ((spot - spot0) / spot0) * 100 : null;
  const favour = moveSinceLock === null ? null : lean === "UP" ? moveSinceLock : lean === "DOWN" ? -moveSinceLock : null;
  if (spotFresh && spot !== null && spot0 && !LONG_VOL.has(trade.strategy)) {
    const move = moveSinceLock!;
    const adverse = lean === "UP" ? -move : lean === "DOWN" ? move : lean === "NEUTRAL" ? Math.abs(move) : 0;
    const triggered = adverse >= moveThreshold;
    if (triggered) {
      reasons.push(`Underlying moved ${round2(move)}% since lock (${spot0} -> ${spot}), against this ${lean === "NEUTRAL" ? "range" : lean.toLowerCase()} strategy`);
      conditions.add("ADVERSE_MOVE");
    }
    if (stepEpisode(state, "ADVERSE_MOVE", { trigger: triggered, hold: adverse >= moveThreshold * 0.75, now: ctx.now, cooldownMs })) {
      pushAlert("ADVERSE_MOVE", "WARNING", `${trade.underlyingSymbol} moving against ${strategyLabel}`, `${reasons[reasons.length - 1]}.`, reasons.slice(-1), "Check the original assumptions against the current market.", { movePercent: { original: 0, current: round2(move) } });
    }
  }

  // The underlying went the trade's way, yet the position isn't paid for it (time decay or falling IV).
  const lagging = favour !== null && net !== null && favour >= moveThreshold && net <= 0;
  const laggingHeld = persisted(state, "PREMIUM_LAGGING", lagging, ctx.now, protectConfirmMs);
  if (laggingHeld) {
    reasons.push(`Underlying moved ${round2(favour!)}% your way since lock, yet the net P&L is ${inr(net!)} - time decay or falling IV is eating the move`);
    conditions.add("PREMIUM_LAGGING");
  }
  if (stepEpisode(state, "PREMIUM_LAGGING", { trigger: laggingHeld, hold: favour !== null && net !== null && favour >= moveThreshold * 0.75 && net <= 0.1 * Math.abs(target), now: ctx.now, cooldownMs })) {
    pushAlert("PREMIUM_LAGGING", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: the move isn't being paid for`, `${reasons[reasons.length - 1]}. The position needs more than the move it has had, in less time.`, reasons.slice(-1), "Review whether it can still reach its target before expiry.", { movePercent: { original: 0, current: round2(favour!) } });
  }

  // The support / resistance level a directional debit plan was built to: book there, trail through it.
  const level = !credit && (lean === "UP" || lean === "DOWN") ? trade.exitPlan.targetUnderlying ?? null : null;
  const levelTol = isIndex ? 0.003 : 0.005;
  // Held clearly beyond the level for 15 minutes = a confirmed break: no booking at the level, the rest rides the trailing floor.
  const beyondLevel = level !== null && spotFresh && spot !== null && (lean === "UP" ? spot > level * (1 + levelTol) : spot < level * (1 - levelTol));
  const brokeOut = persisted(state, "LEVEL_BROKEN", beyondLevel, ctx.now, LEVEL_BREAK_CONFIRM_MS);
  if (brokeOut) {
    reasons.push(`${trade.underlyingSymbol} broke through ${level} and held beyond it for 15 min - the rest rides the trailing floor`);
    conditions.add("LEVEL_BROKEN");
  }
  if (stepEpisode(state, "LEVEL_BROKEN", { trigger: brokeOut, hold: beyondLevel, now: ctx.now, cooldownMs })) {
    pushAlert("LEVEL_BROKEN", "INFO", `${trade.underlyingSymbol} ${strategyLabel}: breakout through the target level`, `${reasons[reasons.length - 1]}. A confirmed break often carries further, so the plan stops booking at the level.`, reasons.slice(-1), "No booking at the level - keep the rest on the trailing floor.", { level: { original: level, current: spot } });
  }
  const atLevel = !brokeOut && level !== null && spotFresh && spot !== null && net !== null && net > 0 && (lean === "UP" ? spot >= level * (1 - levelTol) : spot <= level * (1 + levelTol));
  if (atLevel) {
    reasons.push(`Underlying ${spot} reached the plan's target level ${level}`);
    conditions.add("LEVEL_REACHED");
  }
  const nearLevel = level !== null && spot !== null && net !== null && net > 0 && (lean === "UP" ? spot >= level * (1 - 2 * levelTol) : spot <= level * (1 + 2 * levelTol));
  if (stepEpisode(state, "LEVEL_REACHED", { trigger: atLevel, hold: nearLevel, now: ctx.now, cooldownMs })) {
    pushAlert("LEVEL_REACHED", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: underlying at the target level`, `${trade.underlyingSymbol} reached ${level}, the ${lean === "UP" ? "resistance" : "support"} level this plan was built to, with the net P&L at ${inr(net!)}. Prices often stall or turn at such levels.`, reasons.slice(-1), entered ? (bookLots ? `Book ${bookLots} of ${remainingLots} ${unitsWord}; trail the rest in case it breaks through.` : "Book it - or trail it if the level breaks.") : "This idea reached its target level.", { level: { original: level, current: spot } });
  }

  // --- odds of finishing in profit (model, from IV) --------------------------------
  const yearsLeft = Math.max(hoursToExpiry, 0) / 24 / 365;
  const oddsNow = spotFresh && ivNow !== null ? profitProbability(trade.legs, entries, spot, ivNow, yearsLeft) : null;
  const yearsAtLock = daysAtLock !== null ? daysAtLock / 365 : null;
  const oddsAtLock = yearsAtLock !== null && ivAtLock !== null ? profitProbability(trade.legs, entries, trade.snapshot?.spot ?? null, ivAtLock, yearsAtLock) : null;
  const oddsFell = oddsNow !== null && oddsAtLock !== null && oddsAtLock > 0 && oddsNow < 0.5 * oddsAtLock && oddsNow < 0.25;
  const oddsHeld = persisted(state, "ODDS_FALLEN", oddsFell, ctx.now, protectConfirmMs);
  if (oddsHeld) {
    reasons.push(`Chance of finishing in profit fell to ${Math.round(oddsNow! * 100)}% from ${Math.round(oddsAtLock! * 100)}% at lock (model, from IV)`);
    conditions.add("ODDS_FALLEN");
  }
  if (stepEpisode(state, "ODDS_FALLEN", { trigger: oddsHeld, hold: oddsNow !== null && oddsAtLock !== null && oddsNow < 0.6 * oddsAtLock, now: ctx.now, cooldownMs })) {
    pushAlert("ODDS_FALLEN", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: odds of a profit have fallen`, `${reasons[reasons.length - 1]}. The price, time left and volatility now make the profit zone much harder to reach - a model estimate, not a certainty.`, reasons.slice(-1), "Review whether the position can still reach its profit zone.", { oddsPercent: { original: Math.round(oddsAtLock! * 100), current: Math.round(oddsNow! * 100) } });
  }

  // --- IV / Greeks ------------------------------------------------------------
  if (!dataStale) {
    // Direction-aware IV: long options lose when IV falls with no move, credit trades when it rises.
    const ivAgainst = ivChangePercent !== null && ((credit && ivChangePercent >= prefs.ivChangePercent) || (LONG_VOL_IV.has(trade.strategy) && ivChangePercent <= -prefs.ivChangePercent && (net === null || net < 0.25 * target)));
    const ivAgainstHeld = persisted(state, "IV_AGAINST", ivAgainst, ctx.now, protectConfirmMs);
    if (ivAgainstHeld) {
      reasons.push(credit ? `IV up ${ivChangePercent}% since lock - the premium you sold is being repriced against you` : `IV down ${Math.abs(ivChangePercent!)}% since lock while the P&L is short of a quarter of Target 1 - the move is no longer being paid for`);
      conditions.add("IV_AGAINST");
    }
    const ivHold = ivChangePercent !== null && (credit ? ivChangePercent >= 0.75 * prefs.ivChangePercent : LONG_VOL_IV.has(trade.strategy) && ivChangePercent <= -0.75 * prefs.ivChangePercent);
    if (stepEpisode(state, "IV_AGAINST", { trigger: ivAgainstHeld, hold: ivHold, now: ctx.now, cooldownMs })) {
      pushAlert("IV_AGAINST", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: volatility moving against the position`, `${reasons[reasons.length - 1]}.`, reasons.slice(-1), "Review exit - the volatility condition this plan relies on no longer holds.", { ivChangePercent: { original: 0, current: ivChangePercent } });
    }

    // The plan's Greek exits. A sold option past 0.40 delta has turned the trade into a directional bet against you.
    const shortDeltas = trade.legs.map((leg, i) => (leg.action === "SELL" && leg.optionType !== "EQ" ? ctx.quotes[i]?.delta : null)).filter((d): d is number => typeof d === "number");
    const atmShort = ATM_SHORT_STRATEGIES.has(trade.strategy);
    const shortExposure = shortDeltaExposure(trade.strategy, trade.legs, trade.legs.map((_, i) => ctx.quotes[i]?.delta));
    const shortNetDelta = atmShort ? (shortExposure[0] ?? null) : null;
    const shortBreach = credit && shortExposure.some((d) => Math.abs(d) > SHORT_DELTA_EXIT);
    const shortHeld = persisted(state, "SHORT_DELTA", shortBreach, ctx.now, protectConfirmMs);
    if (shortHeld) {
      reasons.push(
        atmShort
          ? `The sold pair's net delta is ${Math.abs(shortNetDelta!)} - past the plan's 0.40 exit`
          : `A sold option's delta is ${shortDeltas.map((d) => Math.abs(round2(d))).sort((a, b) => b - a)[0]} - past the plan's 0.40 exit`
      );
      conditions.add("SHORT_DELTA");
    }
    if (stepEpisode(state, "SHORT_DELTA", { trigger: shortHeld, hold: credit && shortExposure.some((d) => Math.abs(d) > SHORT_DELTA_CLEAR), now: ctx.now, cooldownMs })) {
      pushAlert("SHORT_DELTA", severityFor(entered, "WARNING", "HIGH"), `${trade.underlyingSymbol} ${strategyLabel}: a sold option has turned against you`, `${reasons[reasons.length - 1]}. From here the position behaves like a directional bet against you, and losses grow faster as it moves.`, reasons.slice(-1), entered ? "The plan says exit." : "This idea passed its delta exit.");
    }

    // Iron condor, tested side: a sold option past 0.30 delta, or the price within half the remaining expected move
    // of a sold strike - a review before it becomes the 0.40-delta exit.
    let testedReason: string | null = null;
    if (atmShort && TESTED_SIDE_STRATEGIES.has(trade.strategy)) {
      if (shortNetDelta !== null && Math.abs(shortNetDelta) > 0.3) testedReason = `The ${shortNetDelta > 0 ? "call" : "put"} side is being tested: the sold pair's net delta is ${Math.abs(shortNetDelta)}, past 0.30`;
    } else if (TESTED_SIDE_STRATEGIES.has(trade.strategy) && spot !== null) {
      const remainingMovePercent = dailyMovePercent !== null ? dailyMovePercent * Math.sqrt(Math.max(hoursToExpiry / 24, 1 / 24)) : null;
      trade.legs.forEach((leg, i) => {
        if (testedReason || leg.action !== "SELL" || leg.optionType === "EQ") return;
        const d = ctx.quotes[i]?.delta;
        const distancePercent = (Math.abs(spot - leg.strike) / spot) * 100;
        if (typeof d === "number" && Math.abs(d) > 0.3) testedReason = `The sold ${leg.strike} ${leg.optionType} is being tested: delta ${Math.abs(round2(d))}, past 0.30`;
        else if (remainingMovePercent !== null && distancePercent <= 0.5 * remainingMovePercent) testedReason = `The sold ${leg.strike} ${leg.optionType} is being tested: spot ${spot} is ${round2(distancePercent)}% away, inside half the ${round2(remainingMovePercent)}% move still expected before expiry`;
      });
    }
    const testedHeld = persisted(state, "TESTED_SIDE", testedReason !== null, ctx.now, protectConfirmMs);
    if (testedHeld) {
      reasons.push(testedReason!);
      conditions.add("TESTED_SIDE");
    }
    if (stepEpisode(state, "TESTED_SIDE", { trigger: testedHeld, hold: testedReason !== null, now: ctx.now, cooldownMs })) {
      pushAlert("TESTED_SIDE", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: one side is being tested`, `${testedReason}. The position is turning directional on that side.`, reasons.slice(-1), "Review exit before it reaches the plan's 0.40-delta exit.");
    }

    // Directional debit plans: the bought option no longer expresses the view, or decay outruns a stalled price.
    let greekReason: string | null = null;
    if (!credit && (lean === "UP" || lean === "DOWN")) {
      const longDeltas = trade.legs.map((leg, i) => (leg.action === "BUY" && leg.optionType !== "EQ" ? ctx.quotes[i]?.delta : null)).filter((d): d is number => typeof d === "number");
      let theta = 0;
      let thetaKnown = true;
      trade.legs.forEach((leg, i) => {
        if (leg.optionType === "EQ") return;
        const t = ctx.quotes[i]?.theta;
        if (typeof t !== "number") thetaKnown = false;
        else theta += (leg.action === "BUY" ? 1 : -1) * t;
      });
      const value = valuation.valuePerUnit;
      const stalled = favour !== null && favour < moveThreshold;
      if (longDeltas.length > 0 && longDeltas.every((d) => Math.abs(d) < 0.15)) greekReason = `The bought option's delta is down to ${Math.max(...longDeltas.map((d) => Math.abs(round2(d))))} - below the plan's 0.15 - it no longer expresses the view`;
      else if (thetaKnown && value !== null && value > 0 && -theta > 0.05 * value && stalled) greekReason = `Time decay is ${round2((-theta / value) * 100)}% of the position's value a day while the price hasn't moved your way`;
    }
    const greekHeld = persisted(state, "GREEK_REVIEW", greekReason !== null, ctx.now, protectConfirmMs);
    if (greekHeld) {
      reasons.push(greekReason!);
      conditions.add("GREEK_REVIEW");
    }
    if (stepEpisode(state, "GREEK_REVIEW", { trigger: greekHeld, hold: greekReason !== null, now: ctx.now, cooldownMs })) {
      pushAlert("GREEK_REVIEW", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: the option is losing its edge`, `${greekReason}.`, reasons.slice(-1), "Review exit - the plan's Greek condition no longer holds.");
    }

    const deltaAtLock = netDelta(trade.legs, trade.legs.map((leg) => leg.delta), units);
    const deltaFlipped = deltaAtLock !== null && netDeltaNow !== null && (lean === "UP" || lean === "DOWN") && Math.sign(deltaAtLock) !== 0 && Math.sign(netDeltaNow) === -Math.sign(deltaAtLock);
    const ivShift = ivChangePercent !== null && Math.abs(ivChangePercent) >= prefs.ivChangePercent;
    if (ivShift) reasons.push(`Mean IV ${ivChangePercent! > 0 ? "up" : "down"} ${Math.abs(ivChangePercent!)}% since lock`);
    if (deltaFlipped) reasons.push(`Net delta flipped from ${deltaAtLock} to ${netDeltaNow}`);
    if (ivShift || deltaFlipped) conditions.add("IV_GREEKS_SHIFT");
    const hold = (ivChangePercent !== null && Math.abs(ivChangePercent) >= prefs.ivChangePercent * 0.75) || deltaFlipped;
    if (stepEpisode(state, "IV_GREEKS_SHIFT", { trigger: ivShift || deltaFlipped, hold, now: ctx.now, cooldownMs })) {
      pushAlert("IV_GREEKS_SHIFT", severityFor(entered, "INFO", "WARNING"), `${trade.underlyingSymbol} ${strategyLabel}: ${ivShift ? "volatility" : "Greeks"} changed materially`, `${[ivShift ? `Mean IV of the legs moved ${ivChangePercent}% since lock` : null, deltaFlipped ? `net delta flipped from ${deltaAtLock} to ${netDeltaNow}` : null].filter(Boolean).join("; ")}.`, reasons.slice(-1), "Check how the change affects this structure.", {
        ivChangePercent: { original: 0, current: ivChangePercent },
        netDelta: { original: deltaAtLock, current: netDeltaNow },
      });
    }
  }

  // --- radar view: score, edge, events, alternatives ------------------------
  const radar = ctx.radar;
  if (radar?.live && trade.snapshot) {
    // A fresh radar structure is a different trade, even under the same strategy name.
    // Its lower edge/score must not become an exit warning on the frozen contracts.
    const same = radar.sameStrategy?.structureKey === structureKey(trade.underlyingSymbol, trade.strategy, trade.legs) ? radar.sameStrategy : null;
    // Like with like: the lock's score without the user's risk-profile adjustment vs the shared radar's base score.
    const score0 = trade.snapshot.baseScore ?? trade.snapshot.score;
    const scoreNow = same ? same.baseScore ?? same.score : null;
    const drop = scoreNow !== null ? score0 - scoreNow : null;
    const dropped = drop !== null && drop >= prefs.scoreDropPoints;
    if (dropped) {
      reasons.push(`Radar score ${Math.round(score0)} -> ${Math.round(scoreNow!)}${same!.structureKey !== structureKey(trade.underlyingSymbol, trade.strategy, trade.legs) ? " (radar's current strikes differ from yours)" : ""}`);
      conditions.add("SCORE_DROP");
    }
    if (stepEpisode(state, "SCORE_DROP", { trigger: dropped, hold: drop !== null && drop >= prefs.scoreDropPoints * 0.75, now: ctx.now, cooldownMs })) {
      pushAlert("SCORE_DROP", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: confidence dropped`, `The radar's score for this strategy fell from ${Math.round(score0)} to ${Math.round(scoreNow!)}.`, reasons.slice(-1), "Review what changed before relying on the original setup.");
    }

    const edge0 = trade.snapshot.expectedEdge?.netEdge ?? null;
    const edgeGone = edge0 !== null && edge0 > 0 && same?.netEdge !== null && same?.netEdge !== undefined && same.netEdge <= 0;
    if (edgeGone) {
      reasons.push(`Expected edge ${inr(edge0)} -> ${inr(same!.netEdge)}`);
      conditions.add("EDGE_BELOW");
    }
    if (stepEpisode(state, "EDGE_BELOW", { trigger: edgeGone, hold: same?.netEdge !== null && same?.netEdge !== undefined && same.netEdge <= 0, now: ctx.now, cooldownMs })) {
      pushAlert("EDGE_BELOW", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: expected edge gone`, `The radar's expected edge after costs for this strategy fell from ${inr(edge0)} to ${inr(same!.netEdge)}.`, reasons.slice(-1), "Without an edge, the setup's reason to exist is weaker.", { expectedEdge: { original: edge0, current: same!.netEdge } });
    }

    const eventName = radar.event?.name ?? null;
    if (eventName && eventName !== (trade.snapshot.eventRisk?.name ?? null)) {
      conditions.add("EVENT_CHANGED");
      reasons.push(`New event before expiry: ${eventName} (${radar.event!.riskLevel})`);
      if (stepKeyed(state, "EVENT_CHANGED", eventName, { now: ctx.now })) {
        pushAlert("EVENT_CHANGED", "WARNING", `${trade.underlyingSymbol}: ${eventName} now affects this setup`, `${eventName} (${label(radar.event!.riskLevel)} risk) falls before this expiry and was not part of the original setup. Premiums and direction can change sharply around it.`, reasons.slice(-1), "Review the event exposure before the event.", {}, eventName);
      }
    }
  }

  // --- scheduled events -------------------------------------------------------
  const events = ctx.events ?? [];
  const lockedAtMs = trade.snapshot?.lockedAt ? Date.parse(trade.snapshot.lockedAt) : null;
  // Built for an event (long straddle / strangle): exit in the first session after it - the IV crush removes what is left.
  const passed = lean === "VOLATILITY" ? events.find((event) => event.riskLevel !== "LOW" && event.endAt <= ctx.now && (lockedAtMs === null || event.endAt > lockedAtMs)) ?? null : null;
  if (passed) {
    reasons.push(`${passed.name} has passed - the volatility this trade was built for is being priced out`);
    conditions.add("EVENT_PASSED");
  }
  if (stepEpisode(state, "EVENT_PASSED", { trigger: !!passed, hold: !!passed, now: ctx.now, cooldownMs })) {
    pushAlert("EVENT_PASSED", severityFor(entered, "WARNING", "HIGH"), `${trade.underlyingSymbol} ${strategyLabel}: the event has passed`, `${passed!.name} is over. A ${strategyLabel} is built for the move around it; afterwards implied volatility usually drops and takes the remaining time value with it.`, reasons.slice(-1), entered ? "The plan says exit in the first session after the event." : "This idea's event has passed.");
  }
  // Ahead of a HIGH-impact event this trade was not built for: from 15:00 IST the session before, protect a gain or review a loss.
  const ahead =
    lean !== "VOLATILITY"
      ? events.find(
          (event) =>
            event.riskLevel === "HIGH" &&
            event.startAt > ctx.now &&
            event.startAt < expiryTime(expiryDate) &&
            ctx.now >= Date.parse(istTimeOn(event.startAt - 86_400_000, 15, 0)) &&
            // Only if the trader will still be holding when it starts - one who is out before it is not exposed.
            (ctx.holdExitAt == null || event.startAt <= ctx.holdExitAt)
        ) ?? null
      : null;
  if (ahead) {
    reasons.push(`${ahead.name} (high impact) starts ${istTime(ahead.startAt)}, before this expiry`);
    conditions.add("EVENT_AHEAD");
  }
  if (stepEpisode(state, "EVENT_AHEAD", { trigger: !!ahead, hold: !!ahead, now: ctx.now, cooldownMs })) {
    pushAlert("EVENT_AHEAD", severityFor(entered, "INFO", "WARNING"), `${trade.underlyingSymbol} ${strategyLabel}: ${ahead!.name} is next`, `${ahead!.name} starts ${istTime(ahead!.startAt)}. Premiums and direction can change sharply around it, and this ${strategyLabel} was not built for it.`, reasons.slice(-1), net !== null && net > 0 ? "Book or protect the profit before the event." : "Decide whether to hold through the event.");
  }

  // --- your whole book today (entered positions) ------------------------------
  const book = entered ? ctx.portfolio ?? null : null;
  if (book) {
    const day = istDay(ctx.now);
    if (book.lossLimit !== null && book.lossLimit > 0 && book.dayNet <= -book.lossLimit) {
      reasons.push(`Today's net across your positions is ${inr(book.dayNet)} - past your daily loss limit of ${inr(-book.lossLimit)}`);
      conditions.add("PORTFOLIO_LOSS");
      if (book.alertHere && stepKeyed(state, "PORTFOLIO_LOSS", day, { now: ctx.now })) {
        pushAlert("PORTFOLIO_LOSS", "HIGH", "Daily loss limit reached", `Realised and open positions together are at ${inr(book.dayNet)} today, past your ${inr(-book.lossLimit)} limit. Losses on a bad day tend to come together.`, reasons.slice(-1), "Review every open position and stop opening new ones today.", { dayNet: { original: -book.lossLimit, current: book.dayNet } }, day);
      }
    }
    if (book.profitGoal !== null && book.profitGoal > 0 && book.dayNet >= book.profitGoal && net !== null && net > 0) {
      reasons.push(`Today's net across your positions is ${inr(book.dayNet)} - your daily profit goal of ${inr(book.profitGoal)} is reached`);
      conditions.add("PORTFOLIO_PROFIT");
      if (book.alertHere && stepKeyed(state, "PORTFOLIO_PROFIT", day, { now: ctx.now })) {
        pushAlert("PORTFOLIO_PROFIT", "WARNING", "Daily profit goal reached", `Realised and open positions together are at ${inr(book.dayNet)} today, past your ${inr(book.profitGoal)} goal.`, reasons.slice(-1), "Book the profitable positions you can - a good day can turn.", { dayNet: { original: book.profitGoal, current: book.dayNet } }, day);
      }
    }
    // Once the goal is reached, the day's total trails its peak - a good day is not allowed to turn into a flat one.
    if (book.profitGoal !== null && book.profitGoal > 0) {
      const peak = state.bookPeak?.day === day ? Math.max(state.bookPeak.peak, book.dayNet) : book.dayNet;
      if (state.bookPeak?.day !== day || peak !== state.bookPeak.peak) state.bookPeak = { day, peak };
      const dayGaveBack = peak >= book.profitGoal && book.dayNet <= peak * (1 - prefs.dayTrailPercent / 100);
      if (dayGaveBack && net !== null && net > 0) {
        reasons.push(`Today's total fell from ${inr(peak)} to ${inr(book.dayNet)} - more than ${prefs.dayTrailPercent}% off the day's peak after reaching your goal`);
        conditions.add("PORTFOLIO_GIVEBACK");
      }
      if (dayGaveBack && book.alertHere && stepKeyed(state, "PORTFOLIO_GIVEBACK", day, { now: ctx.now })) {
        pushAlert("PORTFOLIO_GIVEBACK", "HIGH", "Today's profit is slipping away", `Your positions together peaked at ${inr(peak)} today, past your ${inr(book.profitGoal)} goal, and are now at ${inr(book.dayNet)}.`, [`Day's peak ${inr(peak)} -> ${inr(book.dayNet)}`], "Book the winners still in profit.", { dayNet: { original: peak, current: book.dayNet } }, day);
      }
    }
    const breaches = book.exposureBreaches ?? [];
    if (breaches.length) {
      reasons.push(...breaches);
      conditions.add("PORTFOLIO_EXPOSURE");
      if (book.alertHere && stepKeyed(state, "PORTFOLIO_EXPOSURE", `${day}:${breaches.join("|")}`.slice(0, 200), { now: ctx.now })) {
        pushAlert("PORTFOLIO_EXPOSURE", "HIGH", "Account exposure above your limits", `${breaches.join(". ")}. The open positions together carry more directional risk than the limits allow - one move hits all of them.`, breaches, "Reduce the largest same-direction positions until the exposure is back under the limits.", {}, `${day}:${breaches.join("|")}`.slice(0, 200));
      }
    }
    if (book.correlatedWith.length > 0) {
      const others = [...book.correlatedWith].sort().join(", ");
      if (stepKeyed(state, "CORRELATED", others, { now: ctx.now })) {
        pushAlert("CORRELATED", "INFO", `${trade.underlyingSymbol}: moves together with ${others}`, `You hold other positions with the same direction in the same group (${others}). They tend to win and lose together, so the combined risk is larger than each one shows.`, [`Same direction and group: ${others}`], "Consider the combined size of these positions.", {}, others);
      }
    }
  }

  // --- what to do: exit > book full > protect > book partial > warnings > review > hold ---
  const timeStopInProfit = conditions.has("TIME_STOP") && net !== null && net > 0;
  const exitNow = EXIT_RULES.some((rule) => conditions.has(rule) && !(rule === "TIME_STOP" && timeStopInProfit));
  const t1Reached = conditions.has("PROFIT_TARGET") || conditions.has("LEVEL_REACHED");
  // Holding a winner is a decision too: only when the reason for the trade still holds and what is left is worth its risk.
  const challenged: AlertRule[] = ["STRATEGY_INVALID", "DIRECTION_CHANGED", "PREDICTION_REVERSED", "PREDICTION_WEAKENED", "CONFIDENCE_DROP", "ADVERSE_MOVE", "IV_AGAINST", "PREMIUM_LAGGING", "GREEK_REVIEW", "TESTED_SIDE", "ODDS_FALLEN", "LEG_ILLIQUID", "SCORE_DROP", "EDGE_BELOW", "EVENT_AHEAD", "CONTRACT_CHANGED", "LEGGED", "PORTFOLIO_EXPOSURE"];
  const thesisIntact =
    !challenged.some((rule) => conditions.has(rule)) &&
    !modelAgainst &&
    (lean === "UP" || lean === "DOWN" ? pred !== null && sameWayAsLean(pred.direction) : true) &&
    (remainingRiskReward === null ? maxProfitTotal === null : remainingRiskReward >= 1) &&
    !pastTimeStop;
  // On an untraded idea there is nothing to split or trail: a reached target means the move already happened.
  const bookFull = conditions.has("TARGET_2") || conditions.has("REWARD_TOO_SMALL") || timeStopInProfit || (t1Reached && !entered) || (t1Reached && bookLots === null && trade.exitedLots === 0 && !thesisIntact);
  // "Protect profit" only while there is a gain left to protect: a trade that peaked and has since fallen into a
  // loss is a risk warning, not a profit decision (a protection level crossed earlier may still be active).
  // At or near breakeven, "close to protect it" is still right; past a quarter of the way to the risk limit it is a loss to manage.
  const deepInLoss = net !== null && stop < 0 && net <= 0.25 * stop;
  const protectCrossed = PROTECT_RULES.some((rule) => conditions.has(rule));
  const protect = !deepInLoss && (protectCrossed || (conditions.has("EVENT_AHEAD") && net !== null && net > 0));
  const bookPartial = t1Reached && bookLots !== null && entered;
  const profitAction = bookFull || protect || bookPartial;

  // --- status ------------------------------------------------------------------
  const targetReached = conditions.has("PROFIT_TARGET");
  const has = (...rules: AlertRule[]) => rules.some((rule) => conditions.has(rule));
  let monitorStatus: MonitorStatus;
  if (dataStale) monitorStatus = "DATA_STALE";
  else if (exitNow) monitorStatus = "REVIEW_REQUIRED";
  else if (has("STRATEGY_INVALID", "PREDICTION_REVERSED")) monitorStatus = "INVALID";
  else if (has("DIRECTION_CHANGED", "LOSS_APPROACHING", "MAX_LOSS_NEAR", "PORTFOLIO_LOSS", "PORTFOLIO_EXPOSURE", "CONTRACT_CHANGED", "LEGGED") || (entered && has("LEG_ILLIQUID"))) monitorStatus = "REVIEW_REQUIRED";
  else if (targetReached || has("TARGET_2", "LEVEL_REACHED") || timeStopInProfit) monitorStatus = "PROFIT_TARGET_REACHED";
  else if (hoursToExpiry <= 24) monitorStatus = "EXPIRY_APPROACHING";
  else if (has(...PROTECT_RULES, "SCORE_DROP", "EDGE_BELOW", "RISK_REWARD_WORSE", "ADVERSE_MOVE", "LEG_ILLIQUID", "PREDICTION_WEAKENED", "CONFIDENCE_DROP", "IV_AGAINST", "PREMIUM_LAGGING", "GREEK_REVIEW", "TESTED_SIDE", "ODDS_FALLEN", "EVENT_AHEAD")) monitorStatus = "WEAKENING";
  else if (net !== null && target > 0 && net >= 0.25 * target) monitorStatus = "IMPROVING";
  else monitorStatus = "MONITORING";

  // Status dwell: advisory reads flicker around their thresholds. A warning (WEAKENING) shows at once - those
  // conditions carry their own confirmation - but the all-clear back to MONITORING / IMPROVING, and moves between
  // those two, show only once they have held STATUS_DWELL_MS. Every other status (stale data, exit rules,
  // invalidation, risk, target, expiry) applies at once.
  if (SOFT_STATUSES.has(monitorStatus) && SOFT_STATUSES.has(trade.monitorStatus) && monitorStatus !== trade.monitorStatus && monitorStatus !== "WEAKENING") {
    const pending = state.pendingStatus?.status === monitorStatus ? state.pendingStatus : { status: monitorStatus, since: ctx.now };
    const held = ctx.now - pending.since < STATUS_DWELL_MS;
    state.pendingStatus = held ? pending : null;
    if (held) monitorStatus = trade.monitorStatus;
  } else {
    state.pendingStatus = null;
  }

  // A materially different setup is offered only when the original is in trouble (and the user wants them) -
  // never while the position's own profit is to be booked or protected: banking a gain comes before switching.
  const troubled = (monitorStatus === "WEAKENING" || monitorStatus === "REVIEW_REQUIRED" || monitorStatus === "INVALID") && !profitAction;
  const alt = radar?.live && prefs.includeAlternatives ? radar.alternative : null;
  if (alt && troubled && stepKeyed(state, "ALTERNATIVE_AVAILABLE", alt.key, { now: ctx.now, cooldownMs: 60 * MINUTE })) {
    const where = alt.symbol && alt.symbol !== trade.underlyingSymbol ? `${alt.symbol} ${alt.label}` : `${alt.label} on ${trade.underlyingSymbol}`;
    pushAlert("ALTERNATIVE_AVAILABLE", "WARNING", `${trade.underlyingSymbol}: a different setup now qualifies`, `The radar currently rates ${where} (model fit ${Math.round(alt.score)}) as a valid setup that passes liquidity and risk checks. It is shown separately - your locked ${strategyLabel} is unchanged. Switching has its own costs, and a newer setup is not guaranteed to do better.`, alt.why?.length ? alt.why : [`Alternative: ${where}`], "Compare both side by side before deciding.", {}, alt.key);
  }

  // --- recommendation ------------------------------------------------------------
  let action: RecommendationAction;
  // V2.3 MON-01: a time exit does not depend on price, so stale quotes cannot postpone it; every price-dependent
  // read waits for fresh data (NO_DATA) - an exit already latched stays (settleAction).
  if (dataStale) action = entered && pastTimeStop ? "EXIT" : "NO_DATA";
  // The plan's own exit rules first: they are what was agreed at the lock, not a model's changing opinion.
  else if (exitNow) action = "EXIT";
  else if (has("STRATEGY_INVALID", "PREDICTION_REVERSED")) action = "INVALIDATED";
  else if (bookFull) action = "BOOK_FULL";
  else if (protect) action = "PROTECT_PROFIT";
  else if (bookPartial) action = "BOOK_PARTIAL";
  else if (has("DIRECTION_CHANGED", "LOSS_APPROACHING", "MAX_LOSS_NEAR", "PORTFOLIO_LOSS", "PORTFOLIO_EXPOSURE", "CONTRACT_CHANGED", "LEGGED") || (entered && has("LEG_ILLIQUID")) || (protectCrossed && deepInLoss)) action = "RISK_WARNING";
  else if (has("EXPIRY_RISK") || settlementRisk || hoursToExpiry <= 4) action = "EXPIRY_WARNING";
  // The trade's own warning comes before "look at something else": a tested strike is the news, an alternative is not.
  else if (has("PREDICTION_WEAKENED", "CONFIDENCE_DROP", "SCORE_DROP", "EDGE_BELOW", "RISK_REWARD_WORSE", "ADVERSE_MOVE", "IV_AGAINST", "PREMIUM_LAGGING", "GREEK_REVIEW", "TESTED_SIDE", "ODDS_FALLEN", "EVENT_AHEAD")) action = "REVIEW_EXIT";
  else if (alt && troubled) action = "COMPARE_ALTERNATIVES";
  else if (hoursToExpiry <= 24) action = "EXPIRY_WARNING";
  else action = "HOLD";
  // Calmer advice waits its dwell, so a price flickering around a level never flips close / hold / close.
  const computedAction = action;
  const settled = settleAction(action, trade.recommendation, state, ctx.now);
  action = settled.action;

  // V2.3 MON-01 / MON-04 on the live path: planned risk = the plan's stop loss + estimated round-trip charges; consumed =
  // the NET (after-charges) adverse loss over it - may exceed 100% (a gap through the stop), never capped.
  const rc = entered && stop < 0 ? riskConsumption({ side: "LONG", entry: 0, originalStop: 0, qty: 0, exitPrice: null, override: { plannedRisk: Math.abs(stop) + Math.max(0, charges), netPnl: net } }) : null;
  const riskConsumedPct = rc?.consumedPct ?? null;
  const positionStatus = livePositionStatus({
    action, entered, dataStale, riskConsumedPct, netPnl: net, trailFloor, protectArmed: protect || trailFloor !== null, protectCrossed: protectCrossed && !deepInLoss,
    momentumWeakening: has("PREDICTION_WEAKENED", "CONFIDENCE_DROP", "PREMIUM_LAGGING"),
  });
  if (action === "HOLD" && entered && positionStatus === "RISK_INCREASING") {
    reasons.unshift(`RISK INCREASING - ${Math.round(riskConsumedPct!)}% of the ${inr(rc!.plannedRisk!)} planned risk (stop + charges) is used. The original stop-loss has not been reached and still applies; nothing here is a reason to widen it.`);
  } else if (action === "HOLD" && entered && pnl !== null && pnl < 0 && stop < 0) {
    reasons.unshift(
      `HOLD - temporary adverse move within planned risk (${Math.round(riskConsumedPct ?? 0)}% of ${inr(rc?.plannedRisk ?? -stop)} planned risk used, after charges); original setup and stop-loss remain valid.`
    );
  }
  if (entered && positionStatus === "RISK_INCREASING" && stepEpisode(state, "RISK_INCREASING", { trigger: true, hold: (riskConsumedPct ?? 0) >= RISK_INCREASING_PCT * 0.9, now: ctx.now, cooldownMs: 30 * MINUTE })) {
    pushAlert("RISK_INCREASING", "WARNING", `${trade.underlyingSymbol} ${strategyLabel}: risk increasing`, `${Math.round(riskConsumedPct!)}% of the planned risk is used (net of charges). The stop-loss has not been reached.`, reasons.slice(0, 1), "Keep the original stop. Decide now what you will do if it is reached - do not move it further away.", {});
  }

  const signals: string[] = [];
  if (pred) signals.push(`Prediction: ${viewLabel(pred.direction)} - ${pred.directionConfidence}/100 confidence, ${Math.round(pred.probabilityUp * 100)}% chance up (model estimate)`);
  else signals.push("No fresh prediction for this underlying");
  const ms = ctx.marketState;
  if (ms) {
    const trendBits = [ms.trend?.trendScore !== null && ms.trend?.trendScore !== undefined ? `trend score ${Math.round(ms.trend.trendScore * 100) / 100}` : null, ms.trend?.adx ? `ADX ${Math.round(ms.trend.adx)}` : null].filter(Boolean);
    signals.push(`Underlying trend ${label(ms.state)}${trendBits.length ? ` (${trendBits.join(", ")})` : ""}`);
    const lv0 = trade.snapshot?.levels;
    if (ms.structure && (ms.structure.support !== null || ms.structure.resistance !== null)) {
      signals.push(`Support / resistance ${ms.structure.support ?? "-"} / ${ms.structure.resistance ?? "-"}${lv0 ? ` (at lock ${lv0.support ?? "-"} / ${lv0.resistance ?? "-"})` : ""}`);
    }
  }
  if (spot !== null && trade.snapshot?.spot) signals.push(`Underlying ${trade.snapshot.spot} -> ${spot} (${(((spot - trade.snapshot.spot) / trade.snapshot.spot) * 100).toFixed(2)}%)`);
  if (ivChangePercent !== null) signals.push(`Mean IV of the legs ${ivChangePercent > 0 ? "+" : ""}${ivChangePercent}% since lock`);
  if (netDeltaNow !== null) signals.push(`Net delta ${netDeltaNow}`);
  const oiBits = trade.legs.map((leg, i) => (leg.optionType === "EQ" ? null : ctx.quotes[i]?.oi ? `${leg.strike} ${leg.optionType} OI ${Math.round(ctx.quotes[i]!.oi!).toLocaleString("en-IN")}${ctx.quotes[i]?.volume ? `, vol ${Math.round(ctx.quotes[i]!.volume!).toLocaleString("en-IN")}` : ""}` : null)).filter(Boolean);
  if (oiBits.length) signals.push(oiBits.join("; "));
  if (oddsNow !== null) signals.push(`Chance of finishing in profit at expiry: ${Math.round(oddsNow * 100)}% now${oddsAtLock !== null ? ` (${Math.round(oddsAtLock * 100)}% at lock)` : ""} - model estimate from IV`);
  const sold = trade.legs.filter((leg) => leg.action === "SELL" && leg.optionType !== "EQ");
  if (sold.length && spot !== null) signals.push(`Distance to sold strikes: ${sold.map((leg) => `${leg.strike} ${leg.optionType} ${round2(Math.abs(((leg.strike - spot) / spot) * 100))}% ${leg.strike >= spot ? "above" : "below"}`).join(" · ")}`);
  if (pnl !== null && valuation.pnlMid !== null) {
    const widest = Math.max(0, ...trade.legs.map((leg, i) => (leg.optionType === "EQ" ? 0 : legSpreadPercent(ctx.quotes[i]) ?? 0)));
    const gap = round2(valuation.pnlMid - pnl);
    if (widest > 3 && Math.abs(gap) >= Math.max(100, 0.2 * Math.abs(valuation.pnlMid))) {
      signals.unshift(`Mark-to-market is not executable: ${inr(valuation.pnlMid)} at mid prices, but closing now at bid/ask gives ${inr(pnl)} - a ${inr(Math.abs(gap))} gap from spreads up to ${Math.round(widest)}%`);
    }
  }
  if (spot !== null) {
    let timeValue = 0;
    let theta = 0;
    let complete = true;
    trade.legs.forEach((leg, i) => {
      if (leg.optionType === "EQ") return;
      const m = midPrice(ctx.quotes[i]);
      if (m === null) return void (complete = false);
      const intrinsic = leg.optionType === "CE" ? Math.max(0, spot - leg.strike) : Math.max(0, leg.strike - spot);
      const sign = leg.action === "BUY" ? 1 : -1;
      timeValue += sign * Math.max(0, m - intrinsic);
      if (typeof ctx.quotes[i]?.theta === "number") theta += sign * (ctx.quotes[i]!.theta as number);
      else complete = false;
    });
    const value = valuation.valuePerUnit;
    if (complete) signals.push(`Time value ${inr(timeValue * units)} left on the position, changing about ${inr(theta * units)} per day (theta)${value !== null && value > 0 && theta < 0 ? ` - ${round2((-theta / value) * 100)}% of its value a day` : ""}`);
  }
  if (radar?.marketSentiment) {
    signals.push(`Broad-market sentiment (separate from this underlying's trend): ${label(radar.marketSentiment)}`);
    const trendDirection = ms?.state.includes("BEAR") ? "DOWN" : ms?.state.includes("BULL") ? "UP" : null;
    const sentimentDirection = radar.marketSentiment.includes("BEAR") ? "DOWN" : radar.marketSentiment.includes("BULL") ? "UP" : null;
    if (trendDirection && sentimentDirection && trendDirection !== sentimentDirection) signals.unshift("Mixed evidence: this underlying's trend and broad-market sentiment disagree. Neither is a confirmed entry signal on its own.");
  }

  if (settled.held) signals.unshift(`Still showing "${label(action)}": the calmer read ("${label(computedAction)}") has to hold for ${ACTION_DWELL_MS / MINUTE} minutes first, so a brief move back doesn't flip the advice.`);

  const invalidatesIf: string[] = [];
  if (levels?.below !== null && levels?.below !== undefined) invalidatesIf.push(`Spot below ${levels.below}`);
  if (levels?.above !== null && levels?.above !== undefined) invalidatesIf.push(`Spot above ${levels.above}`);
  if (lean === "UP" || lean === "DOWN") invalidatesIf.push(`The prediction turning ${lean === "UP" ? "bearish" : "bullish"} with conviction`);
  if (stop < 0) invalidatesIf.push(`Loss reaching the risk limit ${inr(stop)}`);
  for (const condition of (trade.snapshot?.invalidationConditions ?? []).slice(0, 2)) if (!invalidatesIf.includes(condition)) invalidatesIf.push(condition);

  // --- how to act on it, and when not to ---------------------------------------------
  const execution: string[] = [];
  const exceptions: string[] = [];
  // A real position being closed gets the exact orders, not just advice about them.
  const closing = ["EXIT", "BOOK_FULL", "BOOK_PARTIAL", "PROTECT_PROFIT", "INVALIDATED"].includes(action);
  const ticket = entered && closing && !legged ? closingTicket(trade.legs, ctx.quotes, (action === "BOOK_PARTIAL" && bookLots ? bookLots : remainingLots) * trade.lotSize) : null;
  if (action !== "HOLD" && action !== "NO_DATA") {
    const optionLegs = trade.legs.map((leg, i) => ({ leg, i })).filter(({ leg }) => leg.optionType !== "EQ");
    const widest = optionLegs
      .map(({ leg, i }) => ({ leg, i, spread: legSpreadPercent(ctx.quotes[i]) }))
      .filter((x): x is { leg: StrategyLegDto; i: number; spread: number } => x.spread !== null)
      .sort((a, b) => b.spread - a.spread)[0];
    if (widest && widest.spread > prefs.maxSpreadPercent) execution.push(`${label(legName(widest.leg, widest.i))} has a ${Math.round(widest.spread)}% bid/ask spread - a market order gives away much of the value. Work a limit order near the middle and expect partial fills.`);
    else if (widest && widest.spread > 3) execution.push(`Widest bid/ask spread ${Math.round(widest.spread)}% (${legName(widest.leg, widest.i)}) - use limit orders near the middle, not market orders.`);
    if (optionLegs.some(({ leg }) => leg.action === "SELL") && optionLegs.some(({ leg }) => leg.action === "BUY")) {
      execution.push("Close the sold legs first, or all legs together - never the bought (hedge) legs first: that leaves the sold ones uncovered and blocks more margin.");
    }
    if (BUTTERFLIES.has(trade.strategy)) execution.push("Close it as one unit - the body is two sold options.");
    if (lean === "VOLATILITY" && !["EXIT", "BOOK_FULL", "PROTECT_PROFIT", "INVALIDATED"].includes(action)) {
      for (const { leg, i } of optionLegs) {
        const bid = ctx.quotes[i]?.bid;
        if (leg.action === "BUY" && typeof bid === "number" && entries[i] > 0 && bid < 0.05 * entries[i]) execution.push(`The ${leg.strike} ${leg.optionType} side is worth under 5% of what it cost - don't close the other side just to tidy up; that side carries the profit.`);
      }
    }
    if (trade.strategy === "IRON_CONDOR") {
      for (const type of ["CE", "PE"] as const) {
        const soldAt = trade.legs.findIndex((leg) => leg.action === "SELL" && leg.optionType === type);
        const boughtAt = trade.legs.findIndex((leg) => leg.action === "BUY" && leg.optionType === type);
        const ask = soldAt >= 0 ? ctx.quotes[soldAt]?.ask : null;
        const bid = boughtAt >= 0 ? ctx.quotes[boughtAt]?.bid : null;
        if (soldAt < 0 || boughtAt < 0 || typeof ask !== "number" || typeof bid !== "number") continue;
        const sideCredit = entries[soldAt] - entries[boughtAt];
        const toClose = ask - bid;
        if (sideCredit > 0 && toClose >= 0 && toClose < 0.1 * sideCredit) execution.push(`The ${type === "CE" ? "call" : "put"} side is worth under 10% of its credit - buying it back now costs little and removes its risk.`);
      }
    }
    if (action === "BOOK_PARTIAL" && bookLots) execution.push(isStock ? `Sell ${bookLots} of your ${remainingLots} shares; keep the rest on the trailing floor.` : `Close ${bookLots} of ${remainingLots} lots on every leg alike, so what stays open is still the same ${strategyLabel}.`);
    if (ticket) execution.unshift(`${ticket}${net !== null && action !== "BOOK_PARTIAL" ? ` At ${isStock ? "the current price" : "today's bid/ask"} that closes for about ${inr(net)} after charges.` : ""}`);
    if (hoursToExpiry <= 24) execution.push("Close to expiry, spreads widen and fills get worse into the close - act early in the session.");
    if (!isIndex && hoursToExpiry <= 48 && optionLegs.length > 0) execution.push("Stock options settle physically - an in-the-money leg held to expiry means delivering or taking shares.");

    if (has("STOP_HIT", "USER_RISK_LIMIT")) exceptions.push("None - the risk limit is the plan's hard rule. Holding past it is a new, unplanned bet.");
    else if (has("EXPIRY_DAY")) exceptions.push(isIndex ? "None for index options - holding into the last minutes only adds gamma risk." : "Only if you intend to take physical settlement - for stock options that means delivering or taking shares.");
    else if (has("TIME_STOP")) exceptions.push("Only if something new supports the trade since it was planned - then lock it again as a new trade with its own plan, rather than overriding this one.");
    if (action === "PROTECT_PROFIT" && !has("EVENT_AHEAD")) exceptions.push("Only on a fresh, confirmed signal - and then as a new locked trade with its own plan, not by ignoring the floor.");
    if (has("EVENT_AHEAD") && !exitNow) exceptions.push("The upcoming event can gap past your planned levels. It does not override a stop or loss limit.");
    if (action === "BOOK_FULL" && has("TARGET_2")) exceptions.push("If you keep a small remainder, put it on a trailing floor - never leave it unprotected.");
    if (action === "BOOK_PARTIAL") exceptions.push("With strong momentum you may keep more lots open - but they must still trail.");
    if (action === "INVALIDATED") exceptions.push("Model and regime reads can be wrong - but the reason for this trade no longer holds, so holding needs a new one.");
  }

  const closeRecommended = ["EXIT", "BOOK_FULL", "PROTECT_PROFIT", "BOOK_PARTIAL", "INVALIDATED"].includes(action);
  if (!entered) {
    execution.splice(0, execution.length);
    exceptions.splice(0, exceptions.length);
    if (action !== "HOLD" && action !== "NO_DATA") execution.push("This is an untraded idea. Review the current setup; use Stop monitoring to archive it. If you already traded it, record the entry first.");
  } else if (!closeRecommended && action !== "HOLD" && action !== "NO_DATA") {
    for (let i = 0; i < execution.length; i++) execution[i] = `If you decide to close: ${execution[i]}`;
    execution.unshift("This is a review warning, not a triggered instruction to close. Check the latest broker position and the risk trigger first.");
  }
  const planLimit = stop < 0 ? -stop : null;
  const lossLimit = planLimit === null ? userLimit : userLimit === null ? planLimit : Math.min(planLimit, userLimit);
  const distanceToLossLimit = pnl !== null && lossLimit !== null ? round2(Math.max(0, lossLimit + pnl)) : null;
  const lossLimitUsedPercent = pnl !== null && lossLimit !== null ? Math.round(Math.max(0, -pnl) / lossLimit * 100) : null;
  const warningReason = has("LEGGED") ? "Some strategy legs are not fully filled. The planned hedge and maximum-loss estimate may not apply. Verify each leg in your broker."
    : has("CONTRACT_CHANGED") ? "Contract details changed. Verify the expiry, lot size and open quantity in your broker before acting."
    : has("PORTFOLIO_LOSS") ? "Your daily portfolio loss limit has been reached. Review all open positions and avoid adding new exposure."
    : has("PORTFOLIO_EXPOSURE") ? "Your combined exposure exceeds a portfolio limit. Review position sizes across the account."
    : has("LEG_ILLIQUID") ? "A leg has poor liquidity. Check executable quotes and available quantity before attempting to close."
    : has("LOSS_APPROACHING") && lossLimit !== null && distanceToLossLimit !== null ? `The estimated loss has used ${lossLimitUsedPercent}% of your ${inr(lossLimit)} loss limit. About ${inr(distanceToLossLimit)} remains before that limit, excluding charges and price changes. The limit has not yet triggered an exit.`
    : has("MAX_LOSS_NEAR") ? "The position is near its theoretical maximum loss. Review the remaining risk and your broker prices now."
    : WHY_IT_MATTERS.RISK_WARNING;

  if (action === "HOLD" && net !== null) {
    if (thesisIntact) signals.unshift(`${entered ? "Holding: the setup is intact" : "Setup intact"} - no invalidation, the model agrees${remainingRiskReward !== null ? `, ${remainingRiskReward}x reward left for the risk` : ""}`);
    if (trailFloor !== null) signals.unshift(`Past Target 1 - the gain trails ${Math.round(trailPct * 100)}% below its ${inr(peakNet)} peak: floor ${inr(trailFloor)}`);
  }
  const recommendation: Recommendation = {
    action,
    headline: (entered ? RECOMMENDATION_HEADLINE : IDEA_HEADLINE)[action],
    whatChanged: reasons.slice(0, 6),
    whyItMatters: !entered
      ? action === "HOLD" && !pred ? "No rule has triggered, but a fresh directional prediction is unavailable - this is not a confirmation to enter. Check broker prices first." : IDEA_WHY[action]
      : action === "RISK_WARNING" ? warningReason : action === "HOLD" && !pred ? "No exit rule has triggered, but a fresh directional prediction is unavailable. Keep monitoring and check broker prices; this is not confirmation of the original signal." : WHY_IT_MATTERS[action],
    signals,
    risk: {
      pnl,
      remainingUpside: pnl !== null && maxProfitTotal !== null ? round2(Math.max(0, maxProfitTotal - pnl)) : null,
      remainingDownside: pnl !== null && maxLossTotal !== null ? round2(Math.max(0, maxLossTotal + pnl)) : null,
      rewardRisk: remainingRiskReward,
      netPnl: net,
      lossLimit,
      lossLimitSource: lossLimit === null ? null : userLimit !== null && userLimit === lossLimit ? "PERSONAL" : "PLAN",
      distanceToLossLimit,
      lossLimitUsedPercent,
      charges,
      chargesBreakdown: trade.chargesBreakdown && trade.lots > 0 ? Object.fromEntries(Object.entries(trade.chargesBreakdown).map(([k, v]) => [k, round2((v * remainingLots) / trade.lots)])) : null,
      peakNetPnl: peakNet,
      targetProgressPercent: net !== null && target > 0 ? Math.round((net / target) * 100) : null,
      target: target > 0 ? target : null,
      target2: target2 > target ? target2 : null,
    },
    bookLots: action === "BOOK_PARTIAL" && entered ? bookLots : null,
    positionStatus,
    riskConsumedPct,
    execution,
    exceptions,
    invalidatesIf,
    view: { original: viewThen, current: viewNow },
    confidence: { original: confidenceThen, current: confidenceNow },
    dataAsOf: valuation.oldestQuoteAt !== null ? new Date(valuation.oldestQuoteAt).toISOString() : null,
    freshnessSeconds: valuation.oldestQuoteAt !== null ? Math.round((ctx.now - valuation.oldestQuoteAt) / 1000) : null,
  };

  for (const alert of alerts) {
    alert.newState = monitorStatus;
    alert.recommendation = action;
    // A lower-priority event/target alert must not contradict the current hard exit.
    const settlement = alert.id.endsWith(":k-settlement");
    if (action === "EXIT" && !EXIT_RULES.includes(alert.rule) && !settlement) alert.suggestedAction = entered
      ? "A higher-priority exit rule has triggered. Review the broker position, close according to the plan, then record the actual fills here."
      : "This idea has triggered an exit rule. Do not treat it as an active entry signal; review or stop monitoring it.";
    if (action === "NO_DATA") alert.suggestedAction = "Check current prices and positions in your broker. Fresh data is needed before relying on a trade recommendation.";
    // The alert that says "close" carries the orders, so the popup alone is enough to act on.
    if (ticket && alert.severity !== "INFO" && (EXIT_RULES.includes(alert.rule) || CLOSE_ALERT_RULES.has(alert.rule) || settlement || (action === "EXIT" && alert.severity === "CRITICAL"))) alert.suggestedAction = `${alert.suggestedAction} ${ticket}`;
  }
  // Same headline the card shows: an idea at mid vs mid at lock, an entered position at bid/ask vs its fills.
  const headline = entered ? pnl : ideaMarkPnl(trade.legs, entries, valuation.pnlMid, units).mark ?? pnl;
  if (reasons.length === 0) {
    reasons.push(pnl === null || headline === null
      ? "Monitoring"
      // No P&L in this line: it is taken at this pass, on its own basis, and next to the card's live figure (and its
      // close-now breakdown) a second number read as a contradiction. The card and pnl object carry the money.
      : "Conditions unchanged since entry - holding to plan.");
  }

  return {
    monitorStatus,
    reasons,
    spreadNote,
    valuation,
    pnlKind: pnl !== null ? (entered ? "ESTIMATED" : "SIMULATED") : null,
    reliable,
    dataStale,
    spot,
    ivChangePercent,
    netDeltaNow,
    remainingRiskReward,
    hoursToExpiry,
    peakPnl,
    troughPnl,
    peakChanged,
    troughChanged,
    targetReached,
    alerts,
    alertState: state,
    expired: false,
    expiryOutcome: null,
    recommendation,
  };
}

/** Planned-risk use at which an open position is flagged RISK_INCREASING (operational assumption, V2.3 MON-04). */
export const RISK_INCREASING_PCT = 75;

/**
 * The V2.3 MON-01 status for the live locked-trade evaluation, derived from the action the monitor already chose (so the
 * plan's exit rules keep precedence) plus the profit-protection and planned-risk reads:
 *   EXIT / INVALIDATED -> EXIT_REQUIRED / EXIT_NOW; NO_DATA -> DATA_UNAVAILABLE; BOOK_FULL -> TARGET_HIT;
 *   PROTECT_PROFIT after the protected floor was crossed -> PROFIT_EXIT; a floor armed but not crossed -> PROFIT_PROTECTION_ACTIVE;
 *   BOOK_PARTIAL -> PARTIAL_EXIT; otherwise risk used >= RISK_INCREASING_PCT -> RISK_INCREASING; weakening reads ->
 *   MOMENTUM_WEAKENING; a loss inside the plan -> NORMAL_FLUCTUATION; else HOLD. Not entered -> POSITION_OPEN is not used
 *   (an untraded idea has no position): it reports HOLD / DATA_UNAVAILABLE / EXIT_NOW only. Pure.
 */
export function livePositionStatus(i: {
  action: RecommendationAction; entered: boolean; dataStale: boolean; riskConsumedPct: number | null; netPnl: number | null;
  trailFloor: number | null; protectArmed: boolean; protectCrossed: boolean; momentumWeakening: boolean;
}): PositionStatus {
  if (i.action === "EXIT") return "EXIT_REQUIRED";
  if (i.action === "INVALIDATED") return "EXIT_NOW";
  if (i.action === "NO_DATA" || i.dataStale) return "DATA_UNAVAILABLE";
  if (!i.entered) return "HOLD";
  if (i.action === "BOOK_FULL") return "TARGET_HIT";
  if (i.action === "PROTECT_PROFIT" && i.protectCrossed && (i.netPnl ?? 0) > 0) return "PROFIT_EXIT";
  if (i.action === "BOOK_PARTIAL") return "PARTIAL_EXIT";
  if (i.protectArmed && (i.netPnl ?? 0) > 0 && i.action !== "RISK_WARNING") return "PROFIT_PROTECTION_ACTIVE";
  if ((i.riskConsumedPct ?? 0) >= RISK_INCREASING_PCT) return "RISK_INCREASING";
  if (i.momentumWeakening) return "MOMENTUM_WEAKENING";
  if ((i.netPnl ?? 0) < 0) return "NORMAL_FLUCTUATION";
  return "HOLD";
}

/** Realized P&L for closing `lots` at the given exit prices (INR, before charges). */
/** `legLots`: lots closed on each leg, for a legged position; otherwise `lots` on every leg. */
export function realizedPnl(legs: StrategyLegDto[], entries: number[], exits: number[], lots: number, lotSize: number, legLots?: number[]): number {
  let total = 0;
  legs.forEach((leg, index) => {
    const perUnit = leg.action === "BUY" ? exits[index] - entries[index] : entries[index] - exits[index];
    total += perUnit * (legLots?.[index] ?? lots) * lotSize;
  });
  return round2(total);
}

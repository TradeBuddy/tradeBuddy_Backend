import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { trackJob } from "../utils/stallWatch.js";
import { summarizeOutcomes, type OutcomeInput } from "./outcomes.js";
import { Prisma, type TrackedTrade, type TradeAlert, type TraderType } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { AppError, BadRequestError, ConflictError, NotFoundError } from "../utils/errors.js";
import { isIndianMarketOpen, istDateKey } from "../utils/marketHours.js";
import { isSchemaCurrent } from "./schemaState.js";
import type { StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import type { RadarSummaryDto } from "../models/radar.model.js";
import type { EnterTradeInput, ExitTradeInput, ListTradesQuery, LockTradeInput, RollTradeInput, TradeRulesInput } from "../models/trackedTrade.model.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import * as userRepository from "../repositories/user.repository.js";
import * as marketService from "./market.service.js";
import * as radarService from "./radar.service.js";
import * as portfolioService from "./portfolio.service.js";
import * as tradeAlertService from "./tradeAlert.service.js";
import { toAlertDto } from "./tradeAlert.service.js";
import { deliverExternally } from "./alertChannels.service.js";
import { asAutoPilotUser, findOpportunity } from "./strategy.service.js";
import { prisma } from "../config/database.js";
import { autoSignalsNow } from "./autoSignals.service.js";
import { entryState, executionSplit } from "./signalQuality.js";
import * as optionChainService from "./optionChain.service.js";
import { buildLeg, findAtmIndex } from "./strategyLegs.js";
import { eventAffects } from "./eventScope.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import { exposureBreaches, getRiskContext, sectorBucket } from "./portfolioRisk.service.js";
import { getLastMarketState, type MarketStateDto } from "./marketState.service.js";
import { perTradeLossLimit, planTimeStop, type ExitPlanDto } from "./strategyGates.js";
import { holdingTimeStop } from "./planClock.js";
import { holdingPeriodFor } from "./traderProfile.js";
import { firstExpiryOf, holdingHorizon } from "./holdingOutlook.js";
import { estimateTransactionCost, transactionCostBreakdown } from "./payoff.service.js";
import { keyForUnderlyingSymbol } from "./instrumentRegistry.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketSnapshotRepository from "../repositories/marketSnapshot.repository.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import * as upstoxClient from "../integrations/upstox/upstox.client.js";
import { mapQuoteToTick } from "../integrations/upstox/upstox.mapper.js";
import { contractDriftIssues, contractMismatch, expiryCalendarIssue, legConsistencyIssues, type InstrumentMeta } from "./contractChecks.js";
import { getLatestPrediction, type PredictionReading } from "./predictionCache.js";
import type { OpportunityResponseDto, ScoredOpportunityDto } from "../models/strategy.model.js";
import {
  ACTIVE_MONITOR_STATUSES,
  SEVERITY_ORDER,
  alertPrefsFor,
  buildLockSnapshot,
  leanOf,
  legSpreadPercent,
  pickAlternatives,
  type AlternativeCandidate,
  type LockKind,
  type Recommendation,
  type AlertRule,
  type DisplayStatus,
  ADVISORY_RULES,
  toDisplayStatus,
  earliestExpiry,
  entryPrices,
  entryShortDelta,
  SHORT_DELTA_CLEAR,
  SHORT_DELTA_EXIT,
  ideaMarkPnl,
  evaluateLockedTrade,
  IDEA_HEADLINE,
  pickNextSetups,
  meanOptionIv,
  midPrice,
  netDelta,
  realizedPnl,
  structureKey,
  thesisBroken,
  valueStrategy,
  type AlertPrefs,
  type AlertSeverity,
  type AlertState,
  type ExpiryOutcome,
  type Fill,
  type LegQuote,
  type LockSnapshot,
  type LockedTradeInput,
  type MonitorContext,
  type MonitorEvent,
  type MonitorResult,
  type PortfolioView,
  type MonitorStatus,
  type RecommendationAction,
  RULESET_VERSION,
  type RadarView,
  type TradeRules,
  type TradeState,
} from "./lockedTradeRules.js";

/**
 * Live monitoring of trades the user actually took (rulebook §§45-48):
 * target, risk limit, time stop, profit protection, invalidation levels and
 * regime change - each evaluation says ACTIVE / STRENGTHENING / WEAKENING /
 * EXIT / INVALIDATED / EXPIRED, with the reasons. EXIT is a signal to the
 * user; closing is always the user's action.
 */
export type TradeStatus = "ACTIVE" | "STRENGTHENING" | "WEAKENING" | "EXIT" | "INVALIDATED" | "EXPIRED" | "CLOSED";

export interface TradeView {
  strategy: StrategyType;
  lean: string;
  expiry: string;
  lots: number;
  lotSize: number;
  legs: StrategyLegDto[];
  exitPlan: ExitPlanDto;
  invalidationLevels: { below: number | null; above: number | null } | null;
  peakPnl: number;
  lastPnl: number | null;
}

export interface TradeEvaluation {
  status: TradeStatus;
  pnl: number | null;
  reasons: string[];
  evaluatedAt: string;
}

type Quote = { bid: number | null; ask: number | null; ltp: number | null; iv?: number | null };

/** Mean IV of the option legs: at entry (from the legs) vs now (from quotes). Null when either is unknown. */
export function ivChange(legs: StrategyLegDto[], quotes: Map<string, Quote>): number | null {
  const options = legs.filter((leg) => leg.optionType !== "EQ");
  const entry = options.map((leg) => leg.iv).filter((iv): iv is number => typeof iv === "number" && iv > 0);
  const current = options.map((leg) => quotes.get(leg.instrumentKey)?.iv).filter((iv): iv is number => typeof iv === "number" && iv > 0);
  if (entry.length !== options.length || current.length !== options.length) return null;
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  return mean(current) / mean(entry) - 1;
}

const IV_EXIT_MOVE = 0.2;

/** Mark-to-market P&L (INR) closing at mid; null if any leg has no usable quote. */
export function markToMarket(trade: Pick<TradeView, "legs" | "lots" | "lotSize">, quotes: Map<string, Quote>): number | null {
  let pnlPerUnit = 0;
  for (const leg of trade.legs) {
    if (leg.optionType === "EQ") continue;
    const q = quotes.get(leg.instrumentKey);
    const value = q?.bid && q.ask && q.ask >= q.bid ? (q.bid + q.ask) / 2 : q?.ltp ?? null;
    if (value === null || !(value >= 0)) return null;
    const entry = leg.entryPrice ?? leg.ltp;
    pnlPerUnit += leg.action === "BUY" ? value - entry : entry - value;
  }
  return Math.round(pnlPerUnit * trade.lotSize * trade.lots * 100) / 100;
}

export { thesisBroken };

export function evaluateTrade(trade: TradeView, ctx: { quotes: Map<string, Quote>; spot: number | null; marketState: MarketStateDto | null; now: number }): TradeEvaluation {
  const evaluatedAt = new Date(ctx.now).toISOString();
  const plan = trade.exitPlan;
  const scale = trade.lots;
  const expiryAt = new Date(`${trade.expiry.slice(0, 10)}T10:00:00.000Z`).getTime();
  if (ctx.now >= expiryAt) return { status: "EXPIRED", pnl: trade.lastPnl, reasons: ["Expiry has passed"], evaluatedAt };

  const pnl = markToMarket(trade, ctx.quotes);
  const levels = trade.invalidationLevels;
  if (ctx.spot !== null && levels) {
    if (levels.below !== null && ctx.spot < levels.below) return { status: "INVALIDATED", pnl, reasons: [`Spot ${ctx.spot} broke below the invalidation level ${levels.below}`], evaluatedAt };
    if (levels.above !== null && ctx.spot > levels.above) return { status: "INVALIDATED", pnl, reasons: [`Spot ${ctx.spot} broke above the invalidation level ${levels.above}`], evaluatedAt };
  }
  const broken = thesisBroken(trade.lean, ctx.marketState);
  if (broken) return { status: "EXIT", pnl, reasons: [broken], evaluatedAt };
  if (pnl === null) return { status: "ACTIVE", pnl: null, reasons: ["Leg quotes unavailable - P&L rules paused until quotes return"], evaluatedAt };

  const target = plan.targetPnl * scale;
  const stop = plan.stopPnl * scale;
  const peak = Math.max(trade.peakPnl, pnl);
  if (pnl <= stop) return { status: "EXIT", pnl, reasons: [`Risk limit hit: P&L ₹${pnl} <= ₹${stop}`], evaluatedAt };
  if (target > 0 && pnl >= target) return { status: "EXIT", pnl, reasons: [`Target reached: ₹${pnl} >= ₹${target} - take profit or trail at 50% of the peak`], evaluatedAt };
  if (target > 0 && peak >= 0.5 * target && pnl <= 0) return { status: "EXIT", pnl, reasons: [`Profit protection: peaked at ₹${Math.round(peak)} and is now back to ₹${pnl}`], evaluatedAt };
  // §47 - the volatility thesis: a credit trade is being repriced against it when IV jumps; a debit trade stops being paid for when IV collapses while price stalls.
  const iv = ivChange(trade.legs, ctx.quotes);
  if (iv !== null && plan.kind === "CREDIT" && iv >= IV_EXIT_MOVE) {
    return { status: "EXIT", pnl, reasons: [`IV up ${Math.round(iv * 100)}% since entry - the range/premium thesis is being repriced`], evaluatedAt };
  }
  if (iv !== null && plan.kind === "DEBIT" && iv <= -IV_EXIT_MOVE && pnl < 0.25 * target) {
    return { status: "EXIT", pnl, reasons: [`IV down ${Math.round(-iv * 100)}% since entry with price stalling - the move is no longer being paid for`], evaluatedAt };
  }
  if (ctx.now >= new Date(plan.timeStopAt).getTime() && (plan.kind === "CREDIT" || plan.timeStopHard || pnl < 0.5 * target)) {
    return { status: "EXIT", pnl, reasons: [`Time stop (${plan.timeStopRule})`], evaluatedAt };
  }
  if (target > 0 && pnl >= 0.25 * target && pnl >= (trade.lastPnl ?? -Infinity)) return { status: "STRENGTHENING", pnl, reasons: [`P&L ₹${pnl} building toward the ₹${target} target`], evaluatedAt };
  if (pnl < 0 && pnl <= 0.5 * stop) return { status: "WEAKENING", pnl, reasons: [`P&L ₹${pnl} is past half the risk limit (₹${stop})`], evaluatedAt };
  const reasons = ctx.marketState && (ctx.marketState.state === "EVENT_MODE" || ctx.marketState.state === "UNSTABLE") ? [`Market ${ctx.marketState.state} - watch closely`] : [];
  return { status: reasons.length ? "WEAKENING" : "ACTIVE", pnl, reasons, evaluatedAt };
}

export function toView(trade: TrackedTrade): TradeView {
  return {
    strategy: trade.strategy as StrategyType,
    lean: trade.lean,
    expiry: trade.expiry,
    lots: trade.lots,
    lotSize: trade.lotSize,
    legs: trade.legs as unknown as StrategyLegDto[],
    exitPlan: trade.exitPlan as unknown as ExitPlanDto,
    invalidationLevels: (trade.invalidationLevels as unknown as TradeView["invalidationLevels"]) ?? null,
    peakPnl: trade.peakPnl,
    lastPnl: trade.lastPnl,
  };
}

// ---------------------------------------------------------------------------
// Locked trades: lock -> monitor -> (enter -> exit) or archive / expiry.
// The legacy evaluateTrade above is kept for its callers; the monitor below
// uses lockedTradeRules.ts (executable prices, stale-data gates, episodes).
// ---------------------------------------------------------------------------

export interface LockedTradeDto {
  id: string;
  /**
   * Auto-pilot's own exit levels when it manages this position (autoPilot.service autoPilotLevels) - tighter than the
   * radar's exitPlan; null/absent = not an auto-pilot position. Set by the list / detail endpoints.
   */
  autoPilot?: {
    rule: "PLAN" | "GAP_FADE" | "MIDDAY_MOMENTUM" | "INDICATOR";
    targetNetPnl: number | null;
    stopNetPnl: number | null;
    indexStop: number | null;
    timeExit: string | null;
    detail: string;
  } | null;
  underlyingSymbol: string;
  strategy: StrategyType;
  expiry: string;
  /** Earliest leg expiry - what reminders and expiry handling use. */
  nearestExpiry: string;
  lots: number;
  exitedLots: number;
  lotSize: number;
  /** The original legs, exactly as locked. */
  legs: StrategyLegDto[];
  entryNetPerUnit: number;
  maxLoss: number | null;
  maxProfit: number | null;
  exitPlan: ExitPlanDto;
  invalidationLevels: { below: number | null; above: number | null } | null;
  tradeState: TradeState;
  monitorStatus: MonitorStatus;
  /** The card badge: ACTIVE / TARGET_REACHED / REVIEW_REQUIRED / CLOSED (detail stays in monitorStatus). */
  displayStatus: DisplayStatus;
  /** Legacy evaluation status (ACTIVE / EXIT / ...). */
  status: string;
  paused: boolean;
  snapshot: LockSnapshot | null;
  /** Latest monitor output (current quotes, values, reasons) - null before the first pass. */
  current: StoredEvaluation | null;
  pnl: {
    /** The headline number, at mid: an idea vs mid at lock (≈ 0 when locked), an entered position vs its fills - so it tracks the market move, not the spread. The realistic "close now at bid/ask" figure is pnlNetExecutable. */
    value: number | null;
    /** Mark-to-market at mid/LTP (an idea vs mid at lock, an entered position vs its fills). Indicative - never used for alerts. */
    pnlMid?: number | null;
    /** What closing everything now would net: executable bid/ask, minus the round-trip charges of the open lots. Exit rules run on this basis. */
    pnlNetExecutable?: number | null;
    /** Where the headline and the net executable value differ (INR, all >= 0): entry spread + slippage already paid (ideas only), the spread to exit now, and charges. */
    costs?: { entrySpread: number | null; exitSpread: number | null; charges: number; total: number | null } | null;
    kind: "SIMULATED" | "ESTIMATED" | "VERIFIED_UNREALIZED" | "REALIZED" | null;
    asOf: string | null;
    note: string;
    /** true = the market is closed and this is the last session's value, not a live one. */
    atClose?: boolean;
  };
  realizedPnl: number | null;
  chargesEstimate: number | null;
  peakPnl: number;
  peakAt: string | null;
  troughPnl: number | null;
  troughAt: string | null;
  targetReachedAt: string | null;
  verification: string;
  verifiedAt: string | null;
  verificationNote: string | null;
  enteredAt: string | null;
  entryFills: Fill[] | null;
  /** Lots filled per leg when only part of the strategy filled (legged); null = all legs filled. */
  legLots: number[] | null;
  legged: boolean;
  /** Rule set in force at the lock and now; alert settings that changed since the lock. */
  rulesetVersion: string | null;
  currentRulesetVersion: string;
  settingsChangedSinceLock: string[];
  /** Roll lineage: the trade this replaced, and the one that replaced it. */
  rolledFrom: string | null;
  rolledTo: string | null;
  exits: ExitRecord[];
  outcome: string | null;
  expiryOutcome: ExpiryOutcome | null;
  missedProfitEstimate: number | null;
  alertRules: TradeRules | null;
  effectiveRules: { targetPnl: number; stopPnl: number; protectArmPnl: number; giveBackPercent: number; lossAlertPnl: number; expiryReminderHours: number[] };
  dataStale: boolean;
  lastQuoteAt: string | null;
  lockedAt: string;
  closedAt: string | null;
  closeReason: string | null;
  updatedAt: string;
  pendingAlerts: number;
  pendingSeverity: AlertSeverity | null;
  lockKind: LockKind;
  sourceStrategy: string | null;
  /** Latest recommendation action (details in current.recommendation). */
  recommendation: string;
}

export interface StoredEvaluation {
  evaluatedAt: string;
  rulesetVersion?: string;
  marketOpen: boolean;
  /**
   * The latest value seen at any quotes, reliable or not - carried forward when a pass has none (a restart after the
   * close loses the in-memory quotes). Display only: shown as "at last close" once the market is closed, never used by rules.
   */
  lastKnown?: { pnl: number | null; pnlMid: number | null; at: string } | null;
  monitorStatus: MonitorStatus;
  reasons: string[];
  /** D3: the initial dip is the entry spread - alerts held back meanwhile (signalQuality.spreadGrace). */
  spreadNote?: string | null;
  pnl: number | null;
  pnlMid: number | null;
  pnlKind: "SIMULATED" | "ESTIMATED" | null;
  reliable: boolean;
  valuePerUnit: number | null;
  entryValuePerUnit: number;
  spot: number | null;
  ivChangePercent: number | null;
  netDelta: number | null;
  remainingRiskReward: number | null;
  hoursToExpiry: number;
  oldestQuoteAt: string | null;
  missingLegs: number[];
  staleLegs: number[];
  legs: Array<{ bid: number | null; ask: number | null; ltp: number | null; iv: number | null; delta: number | null; oi?: number | null; volume?: number | null; capturedAt: string | null; pnl?: number | null }>;
  radar: { live: boolean; score: number | null; alternative: string | null } | null;
  recommendation?: Recommendation | null;
  /** The prediction engine's read used for this check. */
  prediction?: { direction: string; probabilityUp: number; directionConfidence: number; summary: string; at: string } | null;
}

export interface ExitRecord {
  lots: number;
  at: string;
  fills: Fill[];
  gross: number;
  charges: number;
  net: number;
  reason: string | null;
}

class ServiceUnavailable extends AppError {
  constructor(message: string) {
    super(message, 503, "SCHEMA_OUTDATED");
  }
}

const requireSchema = () => {
  if (!isSchemaCurrent()) throw new ServiceUnavailable("Trade tracking is unavailable until the database migrations are applied");
};

function quoteFor(instrumentKey: string): LegQuote | undefined {
  const tick = marketService.getCurrentTick(instrumentKey);
  if (!tick) return undefined;
  return { bid: tick.bid, ask: tick.ask, ltp: tick.ltp, iv: tick.iv, delta: tick.delta, theta: tick.theta, oi: tick.oi, volume: tick.volume, capturedAt: tick.capturedAt instanceof Date ? tick.capturedAt.getTime() : Number(tick.capturedAt) };
}

function spotFor(symbol: string): { price: number; capturedAt: number; prevClose: number | null; dayOpen: number | null } | null {
  const key = keyForUnderlyingSymbol(symbol);
  const tick = key ? marketService.getCurrentTick(key) : undefined;
  if (!tick || !(tick.ltp > 0)) return null;
  return { price: tick.ltp, capturedAt: tick.capturedAt instanceof Date ? tick.capturedAt.getTime() : Number(tick.capturedAt), prevClose: tick.prevClose ?? null, dayOpen: tick.dayOpen ?? null };
}

const legsOf = (trade: TrackedTrade) => trade.legs as unknown as StrategyLegDto[];
const snapshotOf = (trade: TrackedTrade) => (trade.snapshot as unknown as LockSnapshot | null) ?? null;
const exitsOf = (trade: TrackedTrade) => ((trade.exits as unknown as ExitRecord[] | null) ?? []);

export function toLockedInput(trade: TrackedTrade): LockedTradeInput {
  const snapshot = snapshotOf(trade);
  return {
    id: trade.id,
    tradeState: trade.tradeState as TradeState,
    underlyingSymbol: trade.underlyingSymbol,
    strategy: trade.strategy as StrategyType,
    expiry: trade.expiry,
    legs: legsOf(trade),
    lots: trade.lots,
    exitedLots: trade.exitedLots,
    lotSize: trade.lotSize,
    entryFills: (trade.entryFills as unknown as Fill[] | null) ?? null,
    exitPlan: trade.exitPlan as unknown as ExitPlanDto,
    invalidationLevels: (trade.invalidationLevels as unknown as LockedTradeInput["invalidationLevels"]) ?? null,
    maxLoss: trade.maxLoss,
    maxProfit: trade.maxProfit,
    snapshot: snapshot
      ? {
          score: snapshot.score,
          baseScore: snapshot.baseScore,
          spot: snapshot.spot,
          ivMean: snapshot.ivMean,
          eventRisk: snapshot.eventRisk,
          expectedEdge: snapshot.expectedEdge,
          riskRewardRatio: snapshot.riskRewardRatio,
          prediction: snapshot.prediction ?? null,
          levels: snapshot.levels ?? null,
          invalidationConditions: snapshot.invalidationConditions ?? [],
          expectedMovePercent: snapshot.expectedMovePercent ?? null,
          lockedAt: snapshot.lockedAt,
        }
      : null,
    rules: (trade.alertRules as unknown as TradeRules | null) ?? null,
    alertState: (trade.alertState as unknown as AlertState | null) ?? null,
    peakPnl: trade.peakPnl,
    troughPnl: trade.troughPnl,
    lastPnl: trade.lastPnl,
    monitorStatus: trade.monitorStatus as MonitorStatus,
    recommendation: (trade.recommendation as RecommendationAction | null) ?? null,
    paused: trade.pausedAt !== null,
    archived: trade.archivedAt !== null,
    chargesEstimate: trade.chargesEstimate,
    legLots: legLotsOf(trade),
    chargesBreakdown: chargesBreakdownOf(trade),
  };
}

/** Round-trip charges by component for all the position's lots, at its entry prices (stock legs at cash-equity rates). */
function chargesBreakdownOf(trade: TrackedTrade): Record<string, number> | null {
  const legs = legsOf(trade);
  const prices = entryPrices(legs, (trade.entryFills as unknown as Fill[] | null) ?? null);
  const priced = legs.map((leg, i) => ({ ...leg, entryPrice: prices[i] }));
  if (!priced.length) return null;
  const breakdown = transactionCostBreakdown(priced, trade.lotSize);
  return Object.fromEntries(Object.entries(breakdown).map(([k, v]) => [k, Math.round(v * trade.lots * 100) / 100]));
}

/** A radar row as an alternative candidate for pickAlternatives. */
export function toCandidate(item: RadarSummaryDto["topOpportunities"][number], blocked = new Set<string>()): AlternativeCandidate {
  const spreads = item.legs.filter((leg) => leg.optionType !== "EQ").map((leg) => legSpreadPercent({ bid: leg.bid, ask: leg.ask, ltp: leg.ltp, iv: null, delta: null, capturedAt: null }));
  return {
    key: structureKey(item.underlyingSymbol, item.strategy, item.legs),
    symbol: item.underlyingSymbol.toUpperCase(),
    strategy: item.strategy,
    label: item.strategyLabel,
    lean: leanOf(item.strategy),
    status: item.status,
    baseScore: item.confidenceScore - (item.scoreBreakdown?.riskLevelAdjustment ?? 0),
    edgePerRisk: item.expectedEdge?.edgePerRisk ?? null,
    netEdge: item.expectedEdge?.netEdge ?? null,
    maxLoss: item.maxLoss,
    confidence: item.confidenceLevels?.overall ?? null,
    worstSpreadPercent: spreads.some((value) => value === null) ? null : spreads.length ? Math.max(...(spreads as number[])) : 0,
    dataQualityStatus: item.dataQuality?.status ?? null,
    blockedForUser: blocked.has(`${item.underlyingSymbol}|${item.strategy}`),
  };
}

/** Candidates per radar summary - built once per scan, not once per monitored trade. */
const candidateCache = new WeakMap<RadarSummaryDto, AlternativeCandidate[]>();
function candidatesOf(summary: RadarSummaryDto): AlternativeCandidate[] {
  let candidates = candidateCache.get(summary);
  if (!candidates) candidateCache.set(summary, (candidates = summary.topOpportunities.map((item) => toCandidate(item))));
  return candidates;
}

/**
 * What the shared radar scan currently says about this trade's underlying,
 * and - when `checks` is given - the best alternative across every
 * underlying that passes the liquidity / risk / reliability checks.
 */
export function radarViewFor(
  trade: Pick<TrackedTrade, "underlyingSymbol" | "strategy"> & { legs: unknown; lockKind?: string; snapshot?: unknown },
  summary: RadarSummaryDto | null,
  checks?: { lossLimit: number; prefs: AlertPrefs }
): RadarView | null {
  if (!summary) return null;
  const symbol = trade.underlyingSymbol.toUpperCase();
  const items = summary.topOpportunities.filter((item) => item.underlyingSymbol.toUpperCase() === symbol);
  const ownKey = structureKey(symbol, trade.strategy, trade.legs as StrategyLegDto[]);
  // A single leg or a stock setup is not a radar strategy - there is no "same strategy" score to compare with.
  const wholeStrategy = (trade.lockKind ?? "STRATEGY") === "STRATEGY";
  const same = wholeStrategy ? items.find((item) => item.strategy === trade.strategy) ?? null : null;
  const invalidated = wholeStrategy ? summary.recentlyInvalidated?.find((item) => item.underlyingSymbol.toUpperCase() === symbol && item.strategy === trade.strategy) ?? null : null;
  const event = (same ?? items[0])?.marketEvidence?.eventRisk ?? null;
  const snapshot = (trade.snapshot as LockSnapshot | null | undefined) ?? null;
  const sameBase = same ? same.confidenceScore - (same.scoreBreakdown?.riskLevelAdjustment ?? 0) : null;

  let alternative: RadarView["alternative"] = null;
  if (checks) {
    const { accepted } = pickAlternatives(candidatesOf(summary), {
      ownKey,
      ownSymbol: symbol,
      lean: leanOf(trade.strategy),
      scoreToBeat: sameBase ?? snapshot?.baseScore ?? snapshot?.score ?? 0,
      currentEdgePerRisk: same?.expectedEdge?.edgePerRisk ?? snapshot?.expectedEdge?.edgePerRisk ?? null,
      lossLimit: checks.lossLimit,
      maxAcceptableLoss: checks.prefs.maxAcceptableLoss,
      maxSpreadPercent: checks.prefs.maxSpreadPercent,
    });
    const best = accepted[0];
    if (best) alternative = { key: best.key, strategy: best.strategy, label: best.label, score: best.baseScore, symbol: best.symbol, why: best.why };
  }
  return {
    live: summary.isMarketOpen && (summary.dataStatus ?? "LIVE") === "LIVE",
    sameStrategy: same ? { score: same.confidenceScore, baseScore: sameBase ?? undefined, netEdge: same.expectedEdge?.netEdge ?? null, structureKey: structureKey(symbol, same.strategy, same.legs), status: same.status } : null,
    invalidatedReason: invalidated?.reason ?? null,
    alternative,
    event: event ? { name: event.name, riskLevel: event.riskLevel } : null,
    marketSentiment: summary.marketMode?.sentiment ?? null,
  };
}

function effectiveRules(trade: TrackedTrade, prefs: AlertPrefs) {
  const rules = (trade.alertRules as unknown as TradeRules | null) ?? {};
  const plan = trade.exitPlan as unknown as ExitPlanDto;
  const remaining = Math.max(1, trade.lots - trade.exitedLots);
  const targetPnl = rules.targetPnl ?? Math.round(plan.targetPnl * remaining * 100) / 100;
  const stopPnl = Math.round(plan.stopPnl * remaining * 100) / 100;
  return {
    targetPnl,
    stopPnl,
    protectArmPnl: rules.protectArmPnl ?? Math.round(targetPnl * prefs.protectArmFraction * 100) / 100,
    giveBackPercent: rules.giveBackPercent ?? prefs.giveBackPercent,
    lossAlertPnl: rules.lossAlertPnl ?? Math.round(stopPnl * 0.75 * 100) / 100,
    expiryReminderHours: rules.expiryReminderHours?.length ? rules.expiryReminderHours : prefs.expiryReminderHours,
  };
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** Alert settings that differ from the ones in force at the lock ("giveBackPercent 35 -> 30"). */
/** Plain names for the settings a trader changes; anything else keeps its key. */
const PREF_NAMES: Partial<Record<keyof AlertPrefs, string>> = {
  giveBackPercent: "Profit give-back %",
  protectArmFraction: "Protect-profit arming (share of target)",
  protectConfirmMinutes: "Protect-profit confirmation (minutes)",
  trailPercentDebit: "Trailing floor, debit trades %",
  trailPercentCredit: "Trailing floor, credit trades %",
  dayTrailPercent: "Day give-back %",
  legTargetPercent: "Single-leg target %",
  legStopPercent: "Single-leg stop % (bought)",
  legStopPercentSold: "Single-leg stop % (sold)",
  maxAcceptableLoss: "Max loss per position",
  dailyLossLimit: "Daily loss limit",
  dailyProfitGoal: "Daily profit goal",
  adverseMovePercent: "Adverse move %",
  scoreDropPoints: "Score drop (points)",
  confidenceDropPoints: "Confidence drop (points)",
  minRemainingRewardRisk: "Minimum remaining reward/risk",
  sensitivity: "Alert sensitivity",
  expiryReminderHours: "Expiry reminders (hours)",
};

function settingsChanges(atLock: Partial<AlertPrefs> | null, now: AlertPrefs): string[] {
  if (!atLock) return [];
  return (Object.keys(atLock) as Array<keyof AlertPrefs>)
    .filter((key) => JSON.stringify(atLock[key]) !== JSON.stringify(now[key]))
    .map((key) => `${PREF_NAMES[key] ?? key} ${JSON.stringify(atLock[key])} -> ${JSON.stringify(now[key])}`);
}

/** A position's value at the last saved prices - what "at last close" shows when nothing else is left. */
export interface ClosingValue { pnl: number | null; pnlMid: number | null; at: string }

/** Broker quotes fetched for closed-market valuation, per instrument key - reused for a while (the card polls every 15 s). */
const brokerCloseQuotes = new Map<string, { quote: LegQuote; fetchedAt: number }>();
const BROKER_CLOSE_TTL_MS = 10 * 60_000;

/** The legs' last prices from the broker (works after the close too). Missing connection or error: an empty map. */
async function brokerQuotes(keys: string[], now: number): Promise<Map<string, LegQuote>> {
  const result = new Map<string, LegQuote>();
  const missing = keys.filter((key) => {
    const cached = brokerCloseQuotes.get(key);
    if (cached && now - cached.fetchedAt < BROKER_CLOSE_TTL_MS) result.set(key, cached.quote);
    return !result.has(key);
  });
  if (missing.length === 0) return result;
  const connection = await connectionRepository.findAnyConnected();
  if (!connection?.accessToken) return result;
  const response = await upstoxClient.getFullQuote(missing, connection.accessToken);
  for (const raw of Object.values(response.data ?? {})) {
    // The response is keyed by trading symbol; instrument_token is the instrument key the legs carry.
    const tick = mapQuoteToTick(raw.instrument_token, raw);
    const quote: LegQuote = { bid: tick.bid, ask: tick.ask, ltp: tick.ltp, iv: null, delta: null, capturedAt: tick.capturedAt instanceof Date ? tick.capturedAt.getTime() : now };
    brokerCloseQuotes.set(raw.instrument_token, { quote, fetchedAt: now });
    result.set(raw.instrument_token, quote);
  }
  return result;
}

/**
 * With the market closed, positions that have no value left in memory or on their last evaluation (a restart after
 * the close loses the live quotes) are valued from the latest saved price of each leg - the per-minute market
 * snapshots. One query for every leg of every such trade; open-market and already-valued trades are skipped.
 */
export async function closingValues(trades: TrackedTrade[], now = Date.now()): Promise<Map<string, ClosingValue>> {
  const result = new Map<string, ClosingValue>();
  if (isIndianMarketOpen(new Date(now))) return result;
  const needed = trades.filter((trade) => {
    if (trade.tradeState === "EXITED" || trade.archivedAt) return false;
    const current = trade.lastEvaluation as unknown as StoredEvaluation | null;
    return trade.lastPnl === null && current?.pnl == null && current?.pnlMid == null && current?.lastKnown?.pnl == null && current?.lastKnown?.pnlMid == null;
  });
  if (needed.length === 0) return result;
  try {
    const keys = [...new Set(needed.flatMap((trade) => legsOf(trade).map((leg) => leg.instrumentKey)))];
    const instruments = await instrumentRepository.findByInstrumentKeys(keys);
    const idByKey = new Map(instruments.map((instrument) => [instrument.instrumentKey, instrument.id]));
    const snapshots = await marketSnapshotRepository.findLatestByInstrumentIds([...idByKey.values()]);
    const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
    const fromSnapshot = (key: string): LegQuote | undefined => {
      const snapshot = snapshots.get(idByKey.get(key) ?? "");
      return snapshot ? { bid: num(snapshot.bid), ask: num(snapshot.ask), ltp: num(snapshot.ltp), iv: null, delta: null, capturedAt: snapshot.capturedAt.getTime() } : undefined;
    };
    // Legs never saved (not on the live feed today): ask the broker once for their last prices.
    const unsaved = keys.filter((key) => !fromSnapshot(key));
    const broker = unsaved.length ? await brokerQuotes(unsaved, now).catch((error) => (logger.warn({ err: error }, "Broker closing quotes unavailable"), new Map<string, LegQuote>())) : new Map<string, LegQuote>();
    for (const trade of needed) {
      const legs = legsOf(trade);
      const quotes: Array<LegQuote | undefined> = legs.map((leg) => fromSnapshot(leg.instrumentKey) ?? broker.get(leg.instrumentKey));
      if (quotes.some((quote) => !quote)) continue;
      const legLots = legLotsOf(trade);
      const valuation = valueStrategy(legs, quotes, {
        entries: entryPrices(legs, (trade.entryFills as unknown as Fill[] | null) ?? null),
        units: Math.max(0, trade.lots - trade.exitedLots) * trade.lotSize,
        now,
        staleAfterMs: Number.POSITIVE_INFINITY,
        feedConnected: true,
        legUnits: legLots?.map((lots) => Math.max(0, lots - trade.exitedLots) * trade.lotSize),
      });
      if (valuation.pnl === null && valuation.pnlMid === null) continue;
      result.set(trade.id, { pnl: valuation.pnl, pnlMid: valuation.pnlMid, at: new Date(valuation.oldestQuoteAt ?? now).toISOString() });
    }
  } catch (error) {
    // Display only - a failed lookup leaves the card as it was.
    logger.warn({ err: error }, "Closing values unavailable");
  }
  return result;
}

export function toTradeDto(trade: TrackedTrade, extras: { prefs?: AlertPrefs; pending?: { count: number; severity: AlertSeverity | null }; closing?: ClosingValue | null } = {}): LockedTradeDto {
  const current = (trade.lastEvaluation as unknown as StoredEvaluation | null) ?? null;
  const prefs = extras.prefs ?? alertPrefsFor("MODERATE");
  const legs = legsOf(trade);
  const state = trade.tradeState as TradeState;
  const fresh = current !== null && current.reliable && !trade.dataStale;
  let pnl: LockedTradeDto["pnl"];
  const remainingLots = Math.max(0, trade.lots - trade.exitedLots);
  const charges = trade.chargesEstimate && trade.lots > 0 ? round((trade.chargesEstimate * remainingLots) / trade.lots) : 0;
  const executable = fresh ? current!.pnl : null;
  const midVsEntry = fresh ? (current!.pnlMid ?? null) : null;
  const pnlNetExecutable = executable === null ? null : round(executable - charges);
  const exitSpread = executable !== null && midVsEntry !== null ? round(Math.max(0, midVsEntry - executable)) : null;
  // Market closed: prices stop, but the last session's value still stands until the open - shown as that, never as live.
  // The most recent value at bid/ask first, then the last reliable one; if a leg never had a bid or ask (illiquid stock
  // options), the value at mid / last traded prices - always labelled. (While the market is open, stale prices still
  // show nothing: an old number then could be acted on as current.)
  const closing = extras.closing ?? null;
  const closed = !fresh && (current?.marketOpen === false || closing !== null);
  const known = current?.lastKnown ?? closing;
  const atBidAsk = closed ? current?.pnl ?? known?.pnl ?? trade.lastPnl ?? closing?.pnl ?? null : null;
  const atMid = closed && atBidAsk === null ? current?.pnlMid ?? known?.pnlMid ?? closing?.pnlMid ?? null : null;
  const lastClose = atBidAsk ?? atMid;
  const closeNet = lastClose === null ? null : round(lastClose - charges);
  const closeAt = current?.oldestQuoteAt ?? known?.at ?? closing?.at ?? iso(trade.lastQuoteAt);
  const closeNote = (what: string) => `${what} at ${atMid !== null ? "mid / last traded prices" : "bid/ask"} at the last close${closeAt ? ` (prices as of ${new Date(closeAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })})` : ""} - market closed, re-valued at the open.`;
  if (state === "EXITED") {
    pnl = { value: trade.realizedPnl, pnlMid: trade.realizedPnl, pnlNetExecutable: trade.realizedPnl, costs: null, kind: trade.realizedPnl === null ? null : "REALIZED", asOf: iso(trade.closedAt), note: trade.realizedPnl === null ? "Closed without exit prices - realized P&L unknown." : "Realized, after estimated charges." };
  } else if (state === "ENTERED") {
    const verified = trade.verification === "BROKER_MATCHED";
    pnl = {
      // Headline at mid vs the recorded fills, so a freshly entered position reflects the market move
      // rather than opening at minus the spread. "after spread & charges" (pnlNetExecutable) stays
      // alongside as the realistic close-now figure, and the exit rules run on that executable basis.
      value: fresh ? (midVsEntry ?? executable) : lastClose,
      pnlMid: midVsEntry,
      pnlNetExecutable: pnlNetExecutable ?? closeNet,
      costs: fresh ? { entrySpread: null, exitSpread, charges, total: exitSpread === null ? null : round(exitSpread + charges) } : null,
      kind: fresh || lastClose !== null ? (verified ? "VERIFIED_UNREALIZED" : "ESTIMATED") : null,
      asOf: lastClose !== null ? closeAt : current?.evaluatedAt ?? null,
      ...(lastClose !== null ? { atClose: true } : {}),
      note: lastClose !== null
        ? closeNote("Estimated")
        : current?.marketOpen === false
        ? "Market closed - no price was recorded for these contracts at the close. Check them in your broker; re-valued at the open."
        : !fresh
        ? "Not available - live prices are stale or incomplete."
        : verified
          ? "Unrealized, at mid vs your entry; \"after spread & charges\" is what closing now at bid/ask would give. Broker-verified position."
          : "At mid vs the entry you recorded, so it reflects the market move rather than the spread; \"after spread & charges\" is what closing now at bid/ask would give, and the exit rules use that - not broker-verified.",
    };
  } else {
    // An idea was never traded, so its headline is measured from the mid at lock: it starts at ≈ ₹0 instead of
    // opening at minus the spread it would have crossed. The executable value and the cost gap stay alongside.
    const { mark, entrySpread } = ideaMarkPnl(legs, entryPrices(legs, null), midVsEntry, remainingLots * trade.lotSize);
    pnl = {
      value: fresh ? mark ?? executable : lastClose,
      pnlMid: mark,
      pnlNetExecutable: pnlNetExecutable ?? closeNet,
      costs: fresh ? { entrySpread, exitSpread, charges, total: exitSpread === null ? null : round((entrySpread ?? 0) + exitSpread + charges) } : null,
      kind: fresh || lastClose !== null ? "SIMULATED" : null,
      asOf: lastClose !== null ? closeAt : current?.evaluatedAt ?? null,
      ...(lastClose !== null ? { atClose: true } : {}),
      note: lastClose !== null
        ? closeNote("Simulated")
        : current?.marketOpen === false
        ? "Market closed - no price was recorded for these contracts at the close; re-valued at the open."
        : !fresh
        ? "Not available - live prices are stale or incomplete."
        : mark === null
          ? "Simulated - this idea was not traded. Executable bid/ask vs the lock-time prices."
          : "Simulated - this idea was not traded. Shown at mid prices vs mid at lock, so it starts near ₹0; \"after spread & charges\" is what closing it now at bid/ask would give, and the exit rules use that.",
    };
  }
  return {
    id: trade.id,
    underlyingSymbol: trade.underlyingSymbol,
    strategy: trade.strategy as StrategyType,
    expiry: trade.expiry,
    nearestExpiry: earliestExpiry(legs, trade.expiry),
    lots: trade.lots,
    exitedLots: trade.exitedLots,
    lotSize: trade.lotSize,
    legs,
    entryNetPerUnit: trade.entryNetPerUnit,
    maxLoss: trade.maxLoss,
    maxProfit: trade.maxProfit,
    exitPlan: trade.exitPlan as unknown as ExitPlanDto,
    invalidationLevels: (trade.invalidationLevels as unknown as LockedTradeDto["invalidationLevels"]) ?? null,
    tradeState: state,
    monitorStatus: trade.monitorStatus as MonitorStatus,
    displayStatus: state === "EXITED" || trade.archivedAt !== null ? "CLOSED" : toDisplayStatus(trade.monitorStatus as MonitorStatus),
    status: trade.status,
    paused: trade.pausedAt !== null,
    snapshot: snapshotOf(trade),
    current,
    pnl,
    realizedPnl: trade.realizedPnl,
    chargesEstimate: trade.chargesEstimate,
    peakPnl: trade.peakPnl,
    peakAt: iso(trade.peakAt),
    troughPnl: trade.troughPnl,
    troughAt: iso(trade.troughAt),
    targetReachedAt: iso(trade.targetReachedAt),
    verification: trade.verification,
    verifiedAt: iso(trade.verifiedAt),
    verificationNote: trade.verificationNote,
    enteredAt: iso(trade.enteredAt),
    entryFills: (trade.entryFills as unknown as Fill[] | null) ?? null,
    legLots: legLotsOf(trade),
    legged: (legLotsOf(trade) ?? []).some((filled) => filled !== trade.lots),
    rulesetVersion: snapshotOf(trade)?.rulesetVersion ?? null,
    currentRulesetVersion: RULESET_VERSION,
    settingsChangedSinceLock: settingsChanges(snapshotOf(trade)?.settingsAtLock?.prefs ?? null, prefs),
    rolledFrom: snapshotOf(trade)?.rolledFrom ?? null,
    rolledTo: /^Rolled to (\S+)/.exec(trade.closeReason ?? "")?.[1] ?? null,
    exits: exitsOf(trade),
    outcome: trade.outcome,
    expiryOutcome: (trade.expiryOutcome as unknown as ExpiryOutcome | null) ?? null,
    missedProfitEstimate: trade.missedProfitEstimate,
    alertRules: (trade.alertRules as unknown as TradeRules | null) ?? null,
    effectiveRules: effectiveRules(trade, prefs),
    dataStale: trade.dataStale,
    lastQuoteAt: iso(trade.lastQuoteAt),
    lockedAt: trade.openedAt.toISOString(),
    closedAt: iso(trade.closedAt),
    closeReason: trade.closeReason,
    updatedAt: trade.updatedAt.toISOString(),
    pendingAlerts: extras.pending?.count ?? 0,
    pendingSeverity: extras.pending?.severity ?? null,
    lockKind: (trade.lockKind ?? "STRATEGY") as LockKind,
    sourceStrategy: trade.sourceStrategy ?? null,
    recommendation: trade.recommendation ?? "HOLD",
  };
}

async function prefsForUser(userId: string): Promise<AlertPrefs> {
  const user = await userRepository.findById(userId);
  return alertPrefsFor(user?.riskLevel, (user?.tradeAlertPrefs as Partial<AlertPrefs> | null) ?? null);
}

async function ownTrade(userId: string, id: string): Promise<TrackedTrade> {
  requireSchema();
  const trade = await trackedTradeRepository.findByIdForUser(id, userId);
  if (!trade) throw new NotFoundError("Locked trade not found");
  return trade;
}

const isFinal = (trade: TrackedTrade) => trade.archivedAt !== null || ["EXPIRED", "CLOSED", "ARCHIVED"].includes(trade.monitorStatus) || trade.tradeState === "EXITED";

/** Current executable prices for opening (BUY at ask, SELL at bid) or closing (the reverse); null if any leg lacks a fresh one. */
function executablePrices(legs: StrategyLegDto[], side: "OPEN" | "CLOSE", now: number, staleAfterMs: number): number[] | null {
  if (!marketService.getFeedHealthSnapshot(now).connected) return null;
  const prices: number[] = [];
  for (const leg of legs) {
    const quote = quoteFor(leg.instrumentKey);
    if (!quote || quote.capturedAt === null || now - quote.capturedAt > staleAfterMs) return null;
    const buying = (side === "OPEN") === (leg.action === "BUY");
    const price = buying ? quote.ask : quote.bid;
    if (price === null || !(price > 0) || (quote.bid !== null && quote.ask !== null && quote.ask < quote.bid)) return null;
    prices.push(price);
  }
  return prices;
}

/**
 * A price the user typed is kept as USER_REPORTED - it values their own
 * position only. A wildly off-market number is refused as a likely typo.
 */
function checkReportedPrice(leg: StrategyLegDto, index: number, price: number): void {
  const quote = quoteFor(leg.instrumentKey);
  const reference = midPrice(quote) ?? leg.ltp;
  if (reference > 0 && Math.abs(price - reference) > Math.max(reference * 0.5, 5)) {
    throw new BadRequestError(`Price ${price} for leg ${index + 1} is far from the market (${Math.round(reference * 100) / 100}) - check the number`);
  }
}

function resolveFills(legs: StrategyLegDto[], input: Array<{ index: number; price: number }> | undefined, side: "OPEN" | "CLOSE", now: number, staleAfterMs: number): Fill[] {
  if (input?.length) {
    const byIndex = new Map(input.map((fill) => [fill.index, fill.price]));
    if (legs.some((_, index) => !byIndex.has(index)) || input.some((fill) => fill.index >= legs.length)) {
      throw new BadRequestError(`Provide one price for each of the ${legs.length} legs (index 0-${legs.length - 1})`);
    }
    return legs.map((leg, index) => {
      const price = byIndex.get(index)!;
      checkReportedPrice(leg, index, price);
      return { index, price, source: "USER_REPORTED" as const };
    });
  }
  const prices = executablePrices(legs, side, now, staleAfterMs);
  if (!prices) throw new ConflictError("Live prices are stale or missing for at least one leg (PRICES_STALE) - enter the prices you actually got");
  return prices.map((price, index) => ({ index, price, source: "MARKET_AT_CONFIRMATION" as const }));
}

const signedNetPerUnit = (legs: StrategyLegDto[], prices: number[]) => Math.round(legs.reduce((sum, leg, i) => sum + (leg.action === "SELL" ? prices[i] : -prices[i]), 0) * 100) / 100;
/** Round-trip charges at these prices - F&O rates for option legs, cash-equity rates (delivery / intraday) for stock legs. */
const chargesFor = (legs: StrategyLegDto[], prices: number[], lotSize: number, lots: number) => {
  const priced = legs.map((leg, i) => ({ ...leg, entryPrice: prices[i] }));
  return priced.length ? Math.round(estimateTransactionCost(priced, lotSize) * lots * 100) / 100 : 0;
};

/** Charges when each leg has its own number of lots (a legged position). */
const chargesForLegs = (legs: StrategyLegDto[], prices: number[], lotSize: number, legLots: number[]) =>
  Math.round(legs.reduce((sum, leg, i) => sum + chargesFor([leg], [prices[i]], lotSize, legLots[i]), 0) * 100) / 100;

/** Lots filled per leg of a legged entry (from the recorded fills); null when every leg has the position's lots. */
export function legLotsOf(trade: Pick<TrackedTrade, "entryFills" | "lots" | "legs">): number[] | null {
  const fills = (trade.entryFills as unknown as Fill[] | null) ?? [];
  if (!fills.some((fill) => typeof fill.lots === "number")) return null;
  return legsOf(trade as TrackedTrade).map((_, i) => fills.find((fill) => fill.index === i)?.lots ?? trade.lots);
}

export interface CapitalCheck {
  /** What the position ties up: premium paid for a debit, the maximum loss (margin proxy) for a credit. Null = unknown. */
  required: number | null;
  capital: number;
  overCapital: boolean;
  /** Maximum loss as % of capital, against the profile's per-trade risk limit. */
  riskPercent: number | null;
  maxRiskPercent: number;
  overRiskLimit: boolean;
  note: string;
}

/** Position size against the capital set in the profile - never assumes margin is there. Null when no capital is set. */
export function capitalCheck(user: { accountCapital?: number | null; maxRiskPerTradePercent?: number | null } | null, size: { netTotal: number; maxLoss: number | null }): CapitalCheck | null {
  const capital = user?.accountCapital ?? null;
  if (!capital || capital <= 0) return null;
  const required = size.netTotal < 0 ? Math.abs(size.netTotal) : size.maxLoss;
  const maxRiskPercent = user?.maxRiskPerTradePercent ?? 1;
  const riskPercent = size.maxLoss === null ? null : round((size.maxLoss / capital) * 100);
  const overCapital = required !== null && required > capital;
  const overRiskLimit = riskPercent === null || riskPercent > maxRiskPercent;
  const inr = (x: number) => `₹${Math.round(x).toLocaleString("en-IN")}`;
  const note = overCapital
    ? `Needs about ${inr(required!)} - more than your ${inr(capital)} capital.`
    : riskPercent === null
      ? "Its maximum loss is not capped, so it can lose more than any share of your capital."
      : overRiskLimit
        ? `Its maximum loss is ${riskPercent}% of your capital - above your ${maxRiskPercent}% per-trade limit.`
        : `Within your capital; maximum loss ${riskPercent}% of it.`;
  return { required: required === null ? null : round(required), capital, overCapital, riskPercent, maxRiskPercent, overRiskLimit, note };
}

const SINGLE_LEG_STRATEGY: Record<string, string> = { "BUY:CE": "LONG_CALL", "BUY:PE": "LONG_PUT", "SELL:CE": "SHORT_CALL", "SELL:PE": "SHORT_PUT" };

/**
 * A single option leg has no strategy plan, so its target and stop come
 * from the user's own leg settings (% of the premium) - labelled as such.
 * Its time stop is the strategy plans' own (§46): a bought leg is decaying
 * without the sold leg that paid for part of that decay.
 */
export function singleLegPlan(leg: StrategyLegDto, prefs: AlertPrefs, now = Date.now(), traderType: TraderType | null = null): { plan: ExitPlanDto; maxLoss: number | null; maxProfit: number | null } {
  const price = leg.entryPrice ?? leg.ltp;
  const lot = leg.lotSize;
  const buy = leg.action === "BUY";
  const target = Math.round(price * (prefs.legTargetPercent / 100) * lot * 100) / 100;
  const stopPercent = buy ? prefs.legStopPercent : prefs.legStopPercentSold;
  const stop = -Math.round(price * (stopPercent / 100) * lot * 100) / 100;
  const maxLoss = buy ? Math.round(price * lot * 100) / 100 : leg.optionType === "PE" ? Math.round(Math.max(0, leg.strike - price) * lot * 100) / 100 : null;
  const maxProfit = buy ? (leg.optionType === "PE" ? Math.round(Math.max(0, leg.strike - price) * lot * 100) / 100 : null) : Math.round(price * lot * 100) / 100;
  const plan = {
    kind: buy ? "DEBIT" : "CREDIT",
    entryPerUnit: price,
    targetPnl: target,
    target2Pnl: target,
    target2ValuePerUnit: buy ? price * (1 + prefs.legTargetPercent / 100) : price * (1 - prefs.legTargetPercent / 100),
    targetValuePerUnit: buy ? price * (1 + prefs.legTargetPercent / 100) : price * (1 - prefs.legTargetPercent / 100),
    targetUnderlying: null,
    stopPnl: stop,
    stopValuePerUnit: buy ? price * (1 - stopPercent / 100) : price * (1 + stopPercent / 100),
    ...legTimeStop(buy ? "DEBIT" : "CREDIT", leg, now, traderType),
    profitProtection: [],
    eventExit: "",
    greekExits: [],
    maxProfit,
    maxLoss,
    note: `Single-leg targets from your settings: +${prefs.legTargetPercent}% / -${stopPercent}% of the premium`,
  } as unknown as ExitPlanDto;
  return { plan, maxLoss, maxProfit };
}

/** The leg's §46 time stop - or the trader type's holding period when that ends sooner (planClock.holdingTimeStop). */
function legTimeStop(kind: "DEBIT" | "CREDIT", leg: StrategyLegDto, now: number, traderType: TraderType | null): { timeStopAt: string; timeStopRule: string; timeStopHard?: boolean } {
  const base = planTimeStop(kind, String(leg.expiry), now);
  const strategy = SINGLE_LEG_STRATEGY[`${leg.action}:${leg.optionType}`] as StrategyType;
  return (traderType ? holdingTimeStop(holdingPeriodFor(traderType, strategy), kind, now, base.timeStopAt) : null) ?? base;
}

/** A cash-equity setup's plan, from its own entry, stop and targets (per share). */
export function stockPlan(setup: NonNullable<OpportunityResponseDto["equitySetup"]>): ExitPlanDto {
  const long = setup.strategy === "CASH_EQUITY_LONG";
  const entry = setup.entryPrice!;
  const sign = long ? 1 : -1;
  const t1 = setup.target1 ?? entry;
  const t2 = setup.target2 ?? t1;
  return {
    kind: long ? "DEBIT" : "CREDIT",
    entryPerUnit: entry,
    targetPnl: Math.round((t1 - entry) * sign * 100) / 100,
    target2Pnl: Math.round((t2 - entry) * sign * 100) / 100,
    target2ValuePerUnit: t2,
    targetValuePerUnit: t1,
    targetUnderlying: t1,
    stopPnl: Math.round((setup.stopLoss! - entry) * sign * 100) / 100,
    stopValuePerUnit: setup.stopLoss!,
    timeStopAt: "",
    timeStopRule: "No expiry - review the setup daily",
    profitProtection: [],
    eventExit: "",
    greekExits: [],
    maxProfit: null,
    maxLoss: setup.riskPerShare,
    note: "Stock setup: risk is to the stop; a gap through the stop can lose more",
  } as unknown as ExitPlanDto;
}

/**
 * Locks the CURRENT evaluation of a Radar recommendation (never a stale
 * card) and freezes it as the original: the whole strategy, one option leg
 * of it, or the stock (cash-equity) setup. `entered: true` also records that
 * the user placed it, at today's executable prices. Locking never places an order.
 */
/** Entry drift between viewing and locking: above BLOCK needs confirmation (ENTRY_MOVED), above NOTE is recorded on the lock. */
const LOCK_ENTRY_BLOCK = 0.25;
const LOCK_ENTRY_NOTE = 0.05;

/**
 * A paper experiment auto-pilot runs on chosen accounts: a single ATM option (BUY) on the first expiry after today,
 * with the standard single-leg exit plan - for a rule the radar doesn't offer (it needs a direction the evaluation
 * may not hold), e.g. GAP_FADE. Server-only: not reachable from the lock API.
 */
export interface LockExperiment {
  name: "GAP_FADE" | "MIDDAY_MOMENTUM" | "INDICATOR";
  optionType: "CE" | "PE";
  /** Why it was entered - recorded on the trade. */
  reason: string;
}

export async function lockOpportunity(userId: string, input: LockTradeInput, links: { rolledFromId?: string; experiment?: LockExperiment; autoPilot?: boolean; requireReady?: boolean } = {}): Promise<TrackedTrade> {
  requireSchema();
  const user = await userRepository.findById(userId);
  if (!user) throw new NotFoundError("User not found");
  if (env.lockedTrades.maxActivePerUser > 0 && (await trackedTradeRepository.countActiveLocks(userId)) >= env.lockedTrades.maxActivePerUser) {
    throw new ConflictError(`You already monitor ${env.lockedTrades.maxActivePerUser} active setups (LOCK_LIMIT) - archive some first`);
  }
  const kind: LockKind = links.experiment ? "LEG" : input.kind ?? "STRATEGY";
  const prefs = alertPrefsFor(user.riskLevel, user.tradeAlertPrefs as Partial<AlertPrefs> | null);
  const symbol = input.symbol.toUpperCase();
  // Same strike preference as the radar scan, so the lock re-evaluates to the structure the user was shown.
  // Auto-pilot re-evaluates as its own scan did (AUTO_PILOT_TIER_EXCEPTIONS), or the structure it bought would vanish here.
  const response = await findOpportunity(symbol, userId, links.autoPilot ? asAutoPilotUser(user) : user, { incumbents: radarService.incumbentsFor(symbol, userId, links.autoPilot) });
  const lockedAt = new Date();

  let opportunity: ScoredOpportunityDto;
  let strategyName: string;
  let legs: StrategyLegDto[];
  let exitPlan: ExitPlanDto;
  let maxLoss: number | null;
  let maxProfit: number | null;
  let expiry: string;
  let lots: number;
  let sourceStrategy: string | null = null;
  let signalOrigin: NonNullable<ReturnType<typeof buildLockSnapshot>["signalOrigin"]> | null = null;
  /** Lock-time notes recorded as data-quality issues on the snapshot (shifted contracts, entry drift, unchecked contracts). */
  const contractNotes: string[] = [];

  if (links.experiment) {
    const experiment = links.experiment;
    const spot = response.regime.indicators.ltp;
    const today = istDateKey(lockedAt);
    const nextExpiry = (await optionChainService.getExpiries(symbol)).find((candidate) => candidate.slice(0, 10) > today);
    if (!nextExpiry) throw new ConflictError(`${symbol}: no expiry after today for the ${experiment.name} experiment`);
    const chain = await optionChainService.getOptionChain({ underlyingSymbol: symbol, expiry: nextExpiry });
    const leg = buildLeg(chain.rows[findAtmIndex(chain.rows, spot)], experiment.optionType, "BUY", nextExpiry, undefined, lockedAt.getTime());
    if (!leg) throw new ConflictError(`${symbol}: no fresh two-sided ATM ${experiment.optionType} quote for the ${experiment.name} experiment`);
    const single = singleLegPlan(leg, prefs, lockedAt.getTime(), user.traderType ?? null);
    strategyName = SINGLE_LEG_STRATEGY[`BUY:${experiment.optionType}`];
    sourceStrategy = experiment.name;
    legs = [leg];
    exitPlan = single.plan;
    maxLoss = single.maxLoss;
    maxProfit = single.maxProfit;
    expiry = nextExpiry.slice(0, 10);
    lots = input.lots ?? 1;
    const premium = leg.entryPrice ?? leg.ltp;
    opportunity = {
      strategy: strategyName as StrategyType,
      legs,
      expiry,
      reason: `Experiment ${experiment.name}: ${experiment.reason}`,
      payoff: { netPremium: -premium * leg.lotSize, maxLoss, maxProfit, netMaxLoss: maxLoss, netMaxProfit: maxProfit, riskRewardRatio: null, breakevens: [] },
      score: 0,
      scoreBreakdown: undefined,
      eventRisk: null,
      status: "READY",
      supportResistance: null,
      exitPlan,
      invalidationConditions: [],
      radarStatus: "READY",
    } as unknown as ScoredOpportunityDto;
    contractNotes.push(`Paper experiment ${experiment.name} - not a radar recommendation: ${experiment.reason}`);
  } else if (kind === "STOCK") {
    const setup = response.equitySetup;
    if (!setup || setup.status === "NO_TRADE" || setup.status === "DATA_INVALID" || setup.entryPrice === null || setup.stopLoss === null) {
      throw new ConflictError(`No stock setup qualifies for ${symbol} right now${setup?.reason ? `: ${setup.reason}` : ""}`);
    }
    const instrumentKey = keyForUnderlyingSymbol(symbol);
    if (!instrumentKey) throw new ConflictError(`${symbol} has no live price feed to monitor`);
    exitPlan = stockPlan(setup);
    legs = [{ action: setup.strategy === "CASH_EQUITY_LONG" ? "BUY" : "SELL", optionType: "EQ", strike: 0, expiry: "", instrumentKey, symbol, ltp: response.regime.indicators.ltp, bid: null, ask: null, volume: null, oi: null, lotSize: 1, entryPrice: setup.entryPrice, quoteTimestamp: response.regime.dataQuality?.dataTimestamp ?? undefined }];
    strategyName = setup.strategy;
    maxLoss = setup.riskPerShare;
    maxProfit = null;
    expiry = "";
    lots = input.lots ?? Math.max(1, setup.shares);
    opportunity = {
      strategy: setup.strategy as StrategyType,
      legs,
      reason: setup.reason,
      payoff: { netPremium: -setup.entryPrice, maxLoss: setup.riskPerShare, maxProfit: null, breakevens: [setup.entryPrice], riskRewardRatio: setup.riskReward },
      score: 0,
      scoreBreakdown: undefined,
      eventRisk: null,
      status: "READY",
      supportResistance: null,
      exitPlan,
      entryTrigger: setup.entryTrigger ?? undefined,
      invalidationConditions: setup.invalidation ? [setup.invalidation] : [],
      radarStatus: setup.status,
    } as unknown as ScoredOpportunityDto;
  } else {
    const found = response.opportunities.find((item) => item.strategy === input.strategy);
    if (!found || !found.exitPlan || !found.expiry) {
      const wantedLeg = kind === "STRATEGY" && input.expectedLegs?.length === 1 && (input.strategy === "LONG_CALL" || input.strategy === "LONG_PUT")
        ? input.expectedLegs[0]
        : null;
      const auto = wantedLeg ? await autoSignalsNow(lockedAt.getTime()).catch(() => null) : null;
      const sig = wantedLeg && auto
        ? auto.signals.find((s) =>
            s.symbol === symbol && s.contract &&
            ((input.strategy === "LONG_CALL" && s.action === "BUY_CALL") || (input.strategy === "LONG_PUT" && s.action === "BUY_PUT")) &&
            s.contract.optionType === wantedLeg.optionType &&
            s.contract.strike === wantedLeg.strike &&
            s.contract.expiry.slice(0, 10) === wantedLeg.expiry.slice(0, 10),
          )
        : undefined;
      if (sig?.contract) {
        const chain = await optionChainService.getOptionChain({ underlyingSymbol: symbol, expiry: sig.contract.expiry });
        const row = chain.rows.find((r) => r.strike === sig.contract!.strike);
        const leg = row ? buildLeg(row, sig.contract.optionType, "BUY", sig.contract.expiry, undefined, lockedAt.getTime()) : null;
        if (!leg) throw new ConflictError(`${symbol}: no fresh two-sided quote for ${sig.contract.tradingName}`);
        // B2 / B3: the reference is the price the signal was first shown at (its log row), not today's re-priced card -
        // a lock above that + the chase allowance, or on a stale quote, is refused.
        const logged = await prisma.optionsRadarSignal.findFirst({ where: { tradeDate: istDateKey(lockedAt), symbol, experiment: sig.experiment, optionType: sig.contract.optionType, status: "OPEN", hidden: false }, orderBy: { shownAt: "desc" } }).catch(() => null);
        const signalPrice = logged?.entryPremium ?? sig.contract.premium;
        const gate = entryState({ signalPrice, liveAsk: leg.ask ?? null, quoteAt: leg.quoteTimestamp ?? null, now: lockedAt.getTime() });
        if (gate.state !== "SETUP_QUALIFIED") throw new ConflictError(`${gate.detail} (${gate.state}) - nothing was locked`, { reason: gate.state, signalPrice, liveAsk: leg.ask ?? null });
        signalOrigin = {
          signalLogId: logged?.id ?? null, experiment: sig.experiment, signalShownAt: logged?.shownAt.toISOString() ?? null, signalPrice,
          lockPrice: leg.entryPrice ?? leg.ask ?? leg.ltp, lockAsk: leg.ask ?? null, lockBid: leg.bid ?? null, lockQuoteAt: leg.quoteTimestamp ?? null,
        };
        const single = singleLegPlan(leg, prefs, lockedAt.getTime(), user.traderType ?? null);
        strategyName = input.strategy!;
        sourceStrategy = sig.label || sig.experiment;
        legs = [leg];
        exitPlan = {
          ...single.plan,
          ...(sig.contract.targetPremium != null ? { targetPerUnit: sig.contract.targetPremium } : {}),
          ...(sig.contract.stopPremium != null ? { stopLossPerUnit: sig.contract.stopPremium } : {}),
        };
        maxLoss = single.maxLoss;
        maxProfit = single.maxProfit;
        expiry = sig.contract.expiry.slice(0, 10);
        lots = input.lots ?? 1;
        const premium = leg.entryPrice ?? leg.ltp;
        opportunity = {
          strategy: strategyName as StrategyType,
          legs,
          expiry,
          reason: `${sig.label || sig.experiment}: ${sig.reason}`,
          payoff: { netPremium: -premium * leg.lotSize, maxLoss, maxProfit, netMaxLoss: maxLoss, netMaxProfit: maxProfit, riskRewardRatio: null, breakevens: [] },
          score: 0,
          scoreBreakdown: undefined,
          eventRisk: null,
          status: "READY",
          supportResistance: null,
          exitPlan,
          invalidationConditions: [],
          radarStatus: "READY",
        } as unknown as ScoredOpportunityDto;
      } else {
        const rejection = response.rejectedStrategies?.find((item) => item.strategy === input.strategy);
        throw new ConflictError(`This setup is no longer valid (${rejection?.code ?? "OPPORTUNITY_EXPIRED"}): ${rejection?.reason ?? response.noOpportunityReason ?? "not offered on the latest evaluation"}`);
      }
    } else {
    // Auto-pilot's radar buys (no person reviewing them): the fresh evaluation itself must be READY. The radar keeps showing
    // READY while the score dips just under the cut-off (displayedState) - 29 Dec bought a NIFTY put butterfly at 79.79
    // whose own entry trigger said WAIT. And never a credit position already at the plan's delta exit - 28-29 Dec
    // SHRIRAMFIN (0.44) and RELIANCE (0.42) were closed by it 3 minutes after they were bought.
    if (links.requireReady) {
      if (found.status !== "READY") throw new ConflictError(`${symbol} ${found.strategy} is ${found.status} on the fresh check, not READY (NOT_READY) - nothing was bought${found.entryTrigger ? `: ${found.entryTrigger}` : ""}`);
      const shortDelta = entryShortDelta(found);
      if (shortDelta !== null && shortDelta > SHORT_DELTA_CLEAR) throw new ConflictError(`${symbol} ${found.strategy}: the sold option's delta is already ${shortDelta} (max ${SHORT_DELTA_CLEAR} to enter, the plan exits past ${SHORT_DELTA_EXIT}) (SHORT_DELTA_AT_ENTRY) - nothing was bought`);
    }
    if (input.expectedLegs && (input.expectedLegs.length !== found.legs.length || input.expectedLegs.some((leg, index) => {
      const current = found.legs[index];
      return leg.action !== current.action || leg.optionType !== current.optionType || leg.strike !== current.strike || leg.expiry.slice(0, 10) !== current.expiry.slice(0, 10);
    }))) {
      if (!input.confirmChangedContracts) {
        throw new ConflictError("The contracts changed since you viewed this setup (SETUP_CHANGED). Review the updated strikes and expiry before locking; nothing was locked.", {
          reason: "SETUP_CHANGED",
          viewedLegs: input.expectedLegs,
          currentLegs: found.legs.map(({ action, optionType, strike, expiry: legExpiry }) => ({ action, optionType, strike, expiry: String(legExpiry).slice(0, 10) })),
          currentEntryPerUnit: found.exitPlan.entryPerUnit,
          currentScore: found.score,
          retryWith: "confirmChangedContracts",
        });
      }
      // Prices typed for the contracts that were shown can't be applied to different ones.
      if (input.fills?.length) throw new ConflictError("The contracts changed since you viewed this setup - review the new strikes and enter the prices again; nothing was recorded.");
      // confirmChangedContracts=true: proceed with the engine's current contracts and note the change in the snapshot.
      contractNotes.push("Contracts shifted between viewing and locking - locked the current engine selection after user confirmation.");
    }
    if (kind === "LEG") {
      const leg = found.legs[input.legIndex ?? -1];
      if (!leg || leg.optionType === "EQ") throw new BadRequestError("That leg does not exist or is not an option leg");
      const single = singleLegPlan(leg, prefs, lockedAt.getTime(), user.traderType ?? null);
      strategyName = SINGLE_LEG_STRATEGY[`${leg.action}:${leg.optionType}`];
      sourceStrategy = found.strategy;
      legs = [leg];
      exitPlan = single.plan;
      maxLoss = single.maxLoss;
      maxProfit = single.maxProfit;
      expiry = String(leg.expiry).slice(0, 10);
      opportunity = { ...found, strategy: strategyName as StrategyType, legs, exitPlan, payoff: { ...found.payoff, netPremium: (leg.action === "SELL" ? 1 : -1) * (leg.entryPrice ?? leg.ltp) * leg.lotSize, maxLoss, maxProfit, netMaxLoss: maxLoss, netMaxProfit: maxProfit, riskRewardRatio: maxLoss && maxProfit ? maxProfit / maxLoss : null, breakevens: [] } };
    } else {
      strategyName = found.strategy;
      legs = found.legs;
      exitPlan = found.exitPlan;
      maxLoss = found.payoff.netMaxLoss ?? found.payoff.maxLoss;
      maxProfit = found.payoff.netMaxProfit ?? found.payoff.maxProfit;
      expiry = found.expiry;
      opportunity = found;
    }
    }
    lots = input.lots ?? 1;
    const entryPerUnit = exitPlan.entryPerUnit;
    const expected = kind === "STRATEGY" ? input.expectedEntryPerUnit : undefined;
    const drift = expected ? Math.abs(entryPerUnit - expected) / expected : 0;
    // Above 25% the user must see the new entry first (one-tap confirm); 5-25% is noted on the lock and never blocks it.
    if (expected && drift > LOCK_ENTRY_BLOCK && !input.confirmEntryMoved) {
      throw new ConflictError(`Entry moved significantly (ENTRY_MOVED): now ₹${entryPerUnit} per unit vs ₹${expected} shown - review the updated setup`, {
        reason: "ENTRY_MOVED",
        viewedEntryPerUnit: expected,
        currentEntryPerUnit: entryPerUnit,
        movePercent: round(drift * 100),
        retryWith: "confirmEntryMoved",
      });
    }
    if (expected && drift > LOCK_ENTRY_NOTE) {
      contractNotes.push(`Entry shifted ₹${round(Math.abs(entryPerUnit - expected))} per unit since viewing (${(drift * 100).toFixed(1)}%)${drift > LOCK_ENTRY_BLOCK ? " - locked after user confirmation" : ""}.`);
    }
  }

  // The legs must be one consistent position and match the exchange's contracts - a wrong contract or lot size
  // would be priced and alerted as a position that doesn't exist.
  if (kind !== "STOCK") {
    const problems = legConsistencyIssues(legs);
    if (problems.length) throw new BadRequestError(`This setup can't be locked as one position (LEG_MISMATCH): ${problems.join("; ")}`);
    const metas = await instrumentMetas(legs.map((leg) => leg.instrumentKey));
    const mismatches = legs.map((leg, i) => contractMismatch(leg, i, metas.get(leg.instrumentKey))).filter((m): m is string => m !== null);
    if (mismatches.length) throw new ConflictError(`The setup doesn't match the exchange's contracts (INSTRUMENT_MISMATCH): ${mismatches.join("; ")}`);
    legs.forEach((leg, i) => {
      if (leg.optionType !== "EQ" && !metas.has(leg.instrumentKey)) contractNotes.push(`leg ${i + 1}: contract not in the instrument master - not cross-checked`);
    });
    const calendar = expiryCalendarIssue(expiry);
    if (calendar) contractNotes.push(calendar);
  }

  const ranked = kind === "STRATEGY" ? radarService.peekRadarSummary()?.topOpportunities.find((item) => item.underlyingSymbol === symbol && item.strategy === opportunity.strategy) : undefined;
  const snapshot = buildLockSnapshot(response, opportunity, { riskLevel: user.riskLevel, lockedAt, lots, predictionVersion: ranked?.predictionVersion ?? null });
  snapshot.lockKind = kind;
  snapshot.sourceStrategy = sourceStrategy;
  if (signalOrigin) snapshot.signalOrigin = signalOrigin;
  snapshot.rulesetVersion = RULESET_VERSION;
  snapshot.settingsAtLock = { riskLevel: user.riskLevel, prefs };
  snapshot.rolledFrom = links.rolledFromId ?? null;
  if (kind === "STOCK") snapshot.missing.push("model score (stock setups are not scored)");
  if (maxLoss === null) snapshot.dataQuality.issues.push("unlimited risk - no capped maximum loss");
  snapshot.dataQuality.issues.push(...contractNotes);
  // Quotes older than the stale window at lock are recorded as a data-quality issue, not hidden.
  legs.forEach((leg, index) => {
    const age = leg.quoteTimestamp ? lockedAt.getTime() - Date.parse(leg.quoteTimestamp) : null;
    if (age === null) snapshot.dataQuality.issues.push(`leg ${index + 1}: quote time unknown`);
    else if (age > prefs.staleAfterSeconds * 1000) snapshot.dataQuality.issues.push(`leg ${index + 1}: quote was ${Math.round(age / 1000)}s old at lock`);
  });

  const lotSize = legs[0]?.lotSize ?? 1;
  const lockPrices = legs.map((leg) => leg.entryPrice ?? leg.ltp);
  const entered = input.entered === true;
  // "Bought at a different price": the user's own fills value the position; the snapshot keeps the market at lock.
  const reported = entered && input.fills?.length ? resolveFills(legs, input.fills, "OPEN", lockedAt.getTime(), prefs.staleAfterSeconds * 1000) : null;
  const entryPrices = reported ? reported.map((fill) => fill.price) : lockPrices;
  if (entered && kind !== "STOCK") {
    const capital = capitalCheck(user, { netTotal: round(signedNetPerUnit(legs, entryPrices) * lotSize * lots), maxLoss: maxLoss === null ? null : round(maxLoss * lots) });
    if (capital?.overCapital && !input.confirmOverCapital) throw new ConflictError(`${capital.note} Record it only if you really placed it (OVER_CAPITAL) - confirm to continue.`);
  }
  const key = `${userId}|${structureKey(symbol, strategyName, legs)}`;

  // An equivalent setup (same normalized symbol / strategy / legs for this user) is already live: don't present a
  // bare "already exists" - point at the trade it duplicates so the UI can open it (the unique activeLockKey below
  // is still the race-condition backstop for two concurrent locks).
  const existingLock = await trackedTradeRepository.findByActiveLockKey(key);
  if (existingLock) {
    throw new ConflictError("This exact setup is already locked and being monitored (ALREADY_LOCKED) - open it to review.", {
      code: "ALREADY_LOCKED",
      existingTrade: {
        id: existingLock.id,
        underlyingSymbol: existingLock.underlyingSymbol,
        strategy: existingLock.strategy,
        expiry: existingLock.expiry,
        tradeState: existingLock.tradeState,
        monitorStatus: existingLock.monitorStatus,
        lockedAt: existingLock.openedAt.toISOString(),
      },
    });
  }

  const trade = await trackedTradeRepository.createLocked(
    {
      userId,
      underlyingSymbol: symbol,
      strategy: strategyName,
      expiry,
      lots,
      lotSize,
      legs: legs as unknown as Prisma.InputJsonValue,
      entryNetPerUnit: reported ? signedNetPerUnit(legs, entryPrices) : exitPlan.kind === "CREDIT" ? exitPlan.entryPerUnit : -exitPlan.entryPerUnit,
      maxLoss,
      maxProfit,
      exitPlan: exitPlan as unknown as Prisma.InputJsonValue,
      invalidationLevels: (kind === "STRATEGY" ? opportunity.invalidationLevels ?? Prisma.DbNull : Prisma.DbNull) as unknown as Prisma.InputJsonValue,
      entryMarketState: response.marketState?.state ?? "UNKNOWN",
      lean: leanOf(strategyName),
      status: "ACTIVE",
      openedAt: lockedAt,
      tradeState: entered ? "ENTERED" : "IDEA",
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
      opportunityKey: snapshot.opportunityKey,
      activeLockKey: key,
      monitorStatus: "MONITORING",
      lockKind: kind,
      sourceStrategy,
      enteredAt: entered ? lockedAt : null,
      entryFills: entered ? ((reported ?? lockPrices.map((price, index) => ({ index, price, source: "MARKET_AT_CONFIRMATION" }))) as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      chargesEstimate: chargesFor(legs, entryPrices, lotSize, lots),
    },
    {
      userId,
      kind: entered ? "LOCKED_AND_ENTERED" : "LOCKED",
      toStatus: "MONITORING",
      pnl: 0,
      strategyValue: legs.reduce((sum, leg, i) => sum + (leg.action === "BUY" ? 1 : -1) * lockPrices[i], 0),
      spot: snapshot.spot,
      data: { lockKind: kind, sourceStrategy, opportunityKey: snapshot.opportunityKey, prediction: snapshot.prediction ?? null, missing: snapshot.missing, dataQuality: snapshot.dataQuality } as unknown as Prisma.InputJsonValue,
    }
  );
  // Held in the feed while it's open - never evicted for radar chains (market.service holdSubscribed).
  marketService.holdSubscribed(legs.map((leg) => leg.instrumentKey).filter(Boolean));
  logger.info({ userId, tradeId: trade.id, symbol, strategy: strategyName, kind, entered }, "Locked trade created");
  return trade;
}

/** Legacy "I took this trade - monitor it": a lock that is entered at once. */
export async function openTrade(userId: string, input: Pick<LockTradeInput, "lots" | "expectedEntryPerUnit" | "expectedLegs" | "confirmChangedContracts" | "confirmEntryMoved"> & { symbol: string; strategy: StrategyType }): Promise<TrackedTrade> {
  return lockOpportunity(userId, { ...input, kind: "STRATEGY", entered: true });
}

export async function listTrades(userId: string): Promise<TrackedTrade[]> {
  if (!isSchemaCurrent()) return [];
  return trackedTradeRepository.findByUser(userId);
}

const FILTERS: Record<ListTradesQuery["filter"], Prisma.TrackedTradeWhereInput> = {
  ALL: { archivedAt: null },
  // The watchlist: live locked setups you haven't bought - holdings and finished ones are listed elsewhere.
  WATCHING: { archivedAt: null, tradeState: "IDEA", monitorStatus: { notIn: ["EXPIRED", "CLOSED", "ARCHIVED"] } },
  ACTIVE: { archivedAt: null, monitorStatus: { in: ACTIVE_MONITOR_STATUSES } },
  // High / Medium / Low are filtered in memory on the grade (older locks: their confidence level).
  HIGH: { archivedAt: null },
  MEDIUM: { archivedAt: null },
  LOW: { archivedAt: null },
  PROFIT_TARGET: { archivedAt: null, targetReachedAt: { not: null } },
  WEAKENING: { archivedAt: null, monitorStatus: { in: ["WEAKENING", "REVIEW_REQUIRED"] } },
  INVALID: { archivedAt: null, monitorStatus: { in: ["INVALID", "EXPIRED"] } },
  EXPIRY: { archivedAt: null, monitorStatus: "EXPIRY_APPROACHING" },
  STALE: { archivedAt: null, OR: [{ dataStale: true }, { monitorStatus: "DATA_STALE" }] },
  PAUSED: { archivedAt: null, pausedAt: { not: null } },
  OPEN_POSITIONS: { archivedAt: null, tradeState: "ENTERED" },
  CLOSED: { OR: [{ archivedAt: { not: null } }, { monitorStatus: { in: ["CLOSED", "ARCHIVED"] } }] },
};

/** The opportunity grade at lock, or - for locks made before grades existed - the confidence level. */
export const gradeLevel = (dto: Pick<LockedTradeDto, "snapshot">): "HIGH" | "MEDIUM" | "LOW" | null => dto.snapshot?.grade?.level ?? dto.snapshot?.confidenceLevel ?? null;

const STATUS_URGENCY: Record<string, number> = { INVALID: 6, REVIEW_REQUIRED: 6, DATA_STALE: 5, PROFIT_TARGET_REACHED: 5, EXPIRY_APPROACHING: 4, WEAKENING: 3, IMPROVING: 1, MONITORING: 0, PAUSED: -1, EXPIRED: -2, CLOSED: -3, ARCHIVED: -3 };

/**
 * What the card's alert badge and urgency count: open alerts that call for an action. Advisory reads and
 * alerts whose condition has already cleared stay in the alert list, not on the badge.
 */
const needsAction = (row: { rule: string; resolvedAt: Date | null }) => !row.resolvedAt && !ADVISORY_RULES.has(row.rule as AlertRule);

export async function listLockedTrades(userId: string, query: ListTradesQuery) {
  if (!isSchemaCurrent()) return { items: [], total: 0, page: query.page, pageSize: query.pageSize, monitor: monitorHealth() };
  // A user's whole set is small (active locks are capped), so sort in memory -
  // confidence and urgency are not plain columns.
  const { items: rows } = await trackedTradeRepository.listForUser(userId, { where: FILTERS[query.filter], orderBy: [{ updatedAt: "desc" }], skip: 0, take: 500 });
  const pendingRows = (await trackedTradeRepository.pendingAlerts(userId, rows.map((row) => row.id))).filter(needsAction);
  const pending = new Map<string, { count: number; severity: AlertSeverity | null }>();
  for (const row of pendingRows) {
    const current = pending.get(row.trackedTradeId) ?? { count: 0, severity: null };
    const severity = row.severity as AlertSeverity;
    pending.set(row.trackedTradeId, { count: current.count + 1, severity: current.severity === null || SEVERITY_ORDER.indexOf(severity) > SEVERITY_ORDER.indexOf(current.severity) ? severity : current.severity });
  }
  const prefs = await prefsForUser(userId);
  const closing = await closingValues(rows);
  let dtos = rows.map((row) => toTradeDto(row, { prefs, pending: pending.get(row.id), closing: closing.get(row.id) }));
  if (query.filter === "HIGH" || query.filter === "MEDIUM" || query.filter === "LOW") dtos = dtos.filter((dto) => gradeLevel(dto) === query.filter);
  const confidenceRank = (dto: LockedTradeDto) => ({ HIGH: 3, MEDIUM: 2, LOW: 1 })[gradeLevel(dto) ?? "LOW"] * 1000 + (dto.snapshot?.score ?? 0);
  const urgency = (dto: LockedTradeDto) => (dto.pendingSeverity ? (SEVERITY_ORDER.indexOf(dto.pendingSeverity) + 1) * 10 : 0) + (STATUS_URGENCY[dto.monitorStatus] ?? 0);
  const sorters: Record<ListTradesQuery["sort"], (a: LockedTradeDto, b: LockedTradeDto) => number> = {
    latest: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
    pnl: (a, b) => (b.pnl.value ?? -Infinity) - (a.pnl.value ?? -Infinity),
    risk: (a, b) => (b.maxLoss === null ? Infinity : b.maxLoss * (b.lots - b.exitedLots)) - (a.maxLoss === null ? Infinity : a.maxLoss * (a.lots - a.exitedLots)),
    expiry: (a, b) => a.nearestExpiry.localeCompare(b.nearestExpiry),
    confidence: (a, b) => confidenceRank(b) - confidenceRank(a),
    urgency: (a, b) => urgency(b) - urgency(a) || b.updatedAt.localeCompare(a.updatedAt),
  };
  dtos.sort(sorters[query.sort]);
  const start = (query.page - 1) * query.pageSize;
  return { items: dtos.slice(start, start + query.pageSize), total: dtos.length, page: query.page, pageSize: query.pageSize, monitor: monitorHealth() };
}

export async function getTradeDetail(userId: string, id: string) {
  const trade = await ownTrade(userId, id);
  const [prefs, alerts, pendingRows] = await Promise.all([prefsForUser(userId), trackedTradeRepository.findAlertsForTrade(id, userId, 50), trackedTradeRepository.pendingAlerts(userId, [id]).then((list) => list.filter(needsAction))]);
  const severity = pendingRows.reduce<AlertSeverity | null>((max, row) => (max === null || SEVERITY_ORDER.indexOf(row.severity as AlertSeverity) > SEVERITY_ORDER.indexOf(max) ? (row.severity as AlertSeverity) : max), null);
  const user = await userRepository.findById(userId);
  const closing = (await closingValues([trade])).get(trade.id);
  return { trade: toTradeDto(trade, { prefs, pending: { count: pendingRows.length, severity }, closing }), alerts: alerts.map(toAlertDto), missingControls: missingControls(trade, prefs, user), executionSplit: executionSplitOf(trade) };
}

/**
 * E1 - a signal lock's P&L from the signal price and from the lock price (per the last exit fill), so delay / spread
 * loss is separated from the market's move. Null for locks that didn't come from a "What to buy now" signal.
 */
export function executionSplitOf(trade: Pick<TrackedTrade, "snapshot" | "exits" | "lots" | "lotSize">) {
  const origin = (trade.snapshot as unknown as LockSnapshot | null)?.signalOrigin ?? null;
  if (!origin) return null;
  const exits = (trade.exits as unknown as ExitRecord[] | null) ?? [];
  const last = exits[exits.length - 1];
  const exitPrice = last?.fills?.find((fill) => fill.index === 0)?.price ?? null;
  return { ...origin, exitPrice, ...executionSplit({ signalPrice: origin.signalPrice, lockPrice: origin.lockPrice, lockBid: origin.lockBid, exitPrice, units: trade.lots * trade.lotSize }) };
}

/**
 * Risk controls the user hasn't set - shown next to the position, so "no alert" is never mistaken for "protected".
 * Only the platform's documented safeguards (the plan's risk limit, the platform daily budget) apply without them.
 */
export function missingControls(trade: Pick<TrackedTrade, "exitPlan" | "lots" | "exitedLots" | "tradeState">, prefs: AlertPrefs, user: { accountCapital?: number | null } | null): string[] {
  const inr = (x: number) => `₹${Math.round(Math.abs(x)).toLocaleString("en-IN")}`;
  const stop = ((trade.exitPlan as unknown as ExitPlanDto | null)?.stopPnl ?? 0) * Math.max(1, trade.lots - trade.exitedLots);
  const out: string[] = [];
  if (!prefs.maxAcceptableLoss) out.push(`No personal max loss per position - only the plan's own risk limit (${inr(stop)}) applies.`);
  if (prefs.dailyLossLimit === null) out.push(`Daily loss limit: the platform default of ${inr(env.risk.dailyMaxLoss)} - set your own in alert settings.`);
  if (!prefs.channels?.telegramChatId && !prefs.channels?.webhookUrl) out.push("Alerts reach you only while TradeBuddy is open - add Telegram or a webhook to get them on your phone.");
  if (!user?.accountCapital) out.push("No capital set in your profile - position sizes can't be checked against it.");
  return out;
}

export async function getHistory(userId: string, id: string, page: number, pageSize: number) {
  await ownTrade(userId, id);
  const { items, total } = await trackedTradeRepository.findEvents(id, userId, (page - 1) * pageSize, pageSize);
  return { items: items.map((event) => ({ id: event.id, kind: event.kind, fromStatus: event.fromStatus, toStatus: event.toStatus, pnl: event.pnl, strategyValue: event.strategyValue, spot: event.spot, data: event.data, createdAt: event.createdAt.toISOString() })), total, page, pageSize };
}

export async function pauseTrade(userId: string, id: string): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  if (isFinal(trade)) throw new ConflictError("This trade is no longer monitored");
  if (trade.pausedAt) return toTradeDto(trade, { prefs: await prefsForUser(userId) });
  const status = trade.tradeState === "ENTERED" ? trade.monitorStatus : "PAUSED";
  const updated = await trackedTradeRepository.updateWithEvent(id, { pausedAt: new Date(), monitorStatus: status }, { userId, kind: "PAUSED", fromStatus: trade.monitorStatus, toStatus: status, data: { scope: trade.tradeState === "ENTERED" ? "ROUTINE_NOTIFICATIONS_ONLY" : "IDEA_MONITORING", coreRiskActive: trade.tradeState === "ENTERED" } });
  return toTradeDto(updated, { prefs: await prefsForUser(userId) });
}

export async function resumeTrade(userId: string, id: string): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  if (isFinal(trade)) throw new ConflictError("This trade is no longer monitored");
  if (!trade.pausedAt) return toTradeDto(trade, { prefs: await prefsForUser(userId) });
  // The next monitor pass recomputes the real status from fresh data.
  const updated = await trackedTradeRepository.updateWithEvent(id, { pausedAt: null, monitorStatus: "MONITORING" }, { userId, kind: "RESUMED", fromStatus: "PAUSED", toStatus: "MONITORING" });
  return toTradeDto(updated, { prefs: await prefsForUser(userId) });
}

const POSITION_RULES = ["PROFIT_TARGET", "PROFIT_PROTECTION_ARMED", "PROFIT_GIVEBACK", "TARGET_2", "BREAKEVEN_STOP", "TRAIL_STOP", "LEVEL_REACHED", "PREMIUM_LAGGING", "STOP_HIT", "TIME_STOP", "INTRADAY_SQUARE_OFF", "LOSS_APPROACHING", "RISK_INCREASING", "MAX_LOSS_NEAR", "RISK_REWARD_WORSE", "USER_RISK_LIMIT", "BIG_MOVE", "RISK_EXPOSURE"];

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Profit that was there and not kept: the best value seen, minus what was kept of it (never below zero). A trade that
 * never showed a profit missed nothing - its loss is a loss, not "missed profit" - and a loss after a gain misses
 * the gain, not the gain plus the loss.
 */
export function missedProfit(peak: number, final: number): number {
  return peak > 0 ? Math.max(0, round(peak - Math.max(final, 0))) : 0;
}

export interface EntryPlan {
  lots: number;
  fills: Fill[];
  /** Signed per unit: + credit received, - debit paid. */
  netPerUnit: number;
  /** For the lots entered: + credit received, - debit paid (INR). */
  netTotal: number;
  chargesEstimate: number;
  /** The structure's max loss for these lots (null = unlimited, or not capped while legged). */
  maxLoss: number | null;
  pricesSource: "MARKET" | "YOURS" | "LOCK";
  /** Lots filled per leg when only part of the strategy filled; null = every leg fully filled. */
  legLots: number[] | null;
  legged: boolean;
  /** Against the capital in the profile; null when none is set. */
  capital: CapitalCheck | null;
  /** Reasons to look twice before recording it: the idea's latest check, or a fill well away from the locked price. */
  warnings: string[];
}

/** Recommendations on an idea that say not to enter it (now), worth repeating where the entry is recorded. */
const DONT_ENTER = new Set(["EXIT", "INVALIDATED", "BOOK_FULL", "BOOK_PARTIAL", "PROTECT_PROFIT", "REVIEW_EXIT", "RISK_WARNING", "COMPARE_ALTERNATIVES"]);
/** A recorded fill this far from the locked entry gets a warning (the lock itself only blocks at LOCK_ENTRY_BLOCK). */
const ENTRY_DRIFT = 0.1;

function entryWarnings(trade: TrackedTrade, netPerUnit: number): string[] {
  const warnings: string[] = [];
  const latest = trade.recommendation;
  if (latest && !trade.dataStale && DONT_ENTER.has(latest)) {
    warnings.push(`The latest check on this idea says "${IDEA_HEADLINE[latest as keyof typeof IDEA_HEADLINE]}". If you have not placed it yet, review the current setup first; if you have, record it so it is monitored.`);
  }
  const plan = trade.exitPlan as unknown as ExitPlanDto | null;
  if (plan && plan.entryPerUnit > 0) {
    const inr = (x: number) => `₹${round(x)}`;
    if (plan.kind === "CREDIT" && netPerUnit < plan.entryPerUnit * (1 - ENTRY_DRIFT)) {
      warnings.push(`You received ${inr(netPerUnit)} per unit, ${Math.round((1 - netPerUnit / plan.entryPerUnit) * 100)}% less than the locked ${inr(plan.entryPerUnit)} - less premium for the same risk.`);
    } else if (plan.kind !== "CREDIT" && -netPerUnit > plan.entryPerUnit * (1 + ENTRY_DRIFT)) {
      warnings.push(`You paid ${inr(-netPerUnit)} per unit, ${Math.round((-netPerUnit / plan.entryPerUnit - 1) * 100)}% more than the locked ${inr(plan.entryPerUnit)} - the plan's rupee targets now need a bigger move, with less maximum profit left.`);
    }
  }
  return warnings;
}

/** What recording this entry would store - shared by the preview and the real entry, so they always agree. */
function planEntry(trade: TrackedTrade, input: EnterTradeInput, prefs: AlertPrefs, now: number, user: { accountCapital?: number | null; maxRiskPerTradePercent?: number | null } | null = null): EntryPlan {
  if (trade.tradeState !== "IDEA") throw new ConflictError("Only a locked idea can be marked as entered");
  if (isFinal(trade)) throw new ConflictError("This idea is expired or archived - lock the current setup instead");
  const legs = legsOf(trade);
  const atLock = !input.fills?.length && input.priceSource === "LOCK";
  // Placed at the lock: the executable prices frozen at lock time - no live quote needed.
  const fills: Fill[] = atLock
    ? legs.map((leg, index) => ({ index, price: leg.entryPrice ?? leg.ltp, source: "LOCK_REFERENCE" as const }))
    : resolveFills(legs, input.fills, "OPEN", now, prefs.staleAfterSeconds * 1000);
  const prices = fills.map((fill) => fill.price);
  const lots = input.lots ?? trade.lots;
  const netPerUnit = signedNetPerUnit(legs, prices);
  // A partial fill: each leg's actual filled lots, never assumed complete.
  const reported = input.fills?.some((fill) => typeof fill.lots === "number") ? legs.map((_, i) => input.fills!.find((fill) => fill.index === i)?.lots ?? lots) : null;
  if (reported && (reported.some((filled) => filled < 0 || filled > lots) || reported.every((filled) => filled === 0))) {
    throw new BadRequestError(`Each leg's filled lots must be between 0 and ${lots}, and at least one leg must be filled`);
  }
  const legged = !!reported && reported.some((filled) => filled !== lots);
  const legLots = legged ? reported : null;
  const netTotal = legLots ? round(legs.reduce((sum, leg, i) => sum + (leg.action === "SELL" ? prices[i] : -prices[i]) * trade.lotSize * legLots[i], 0)) : round(netPerUnit * trade.lotSize * lots);
  const maxLoss = legged || trade.maxLoss === null ? null : round(trade.maxLoss * lots);
  return {
    lots,
    fills: legLots ? fills.map((fill) => ({ ...fill, lots: legLots[fill.index] })) : fills,
    netPerUnit,
    netTotal,
    chargesEstimate: legLots ? chargesForLegs(legs, prices, trade.lotSize, legLots) : chargesFor(legs, prices, trade.lotSize, lots),
    maxLoss,
    pricesSource: input.fills?.length ? "YOURS" : atLock ? "LOCK" : "MARKET",
    legLots,
    legged,
    capital: capitalCheck(user, { netTotal, maxLoss: legged ? null : maxLoss }),
    warnings: entryWarnings(trade, netPerUnit),
  };
}

export async function previewEnterTrade(userId: string, id: string, input: EnterTradeInput): Promise<EntryPlan> {
  const trade = await ownTrade(userId, id);
  return planEntry(trade, input, await prefsForUser(userId), Date.now(), await userRepository.findById(userId));
}

/** IDEA -> ENTERED: the user says they placed it. The original snapshot and legs are untouched. */
export async function enterTrade(userId: string, id: string, input: EnterTradeInput): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  const prefs = await prefsForUser(userId);
  const now = Date.now();
  const plan = planEntry(trade, input, prefs, now, await userRepository.findById(userId));
  if (plan.capital?.overCapital && !input.confirmOverCapital) {
    throw new ConflictError(`${plan.capital.note} Record it only if you really placed it (OVER_CAPITAL) - confirm to continue.`);
  }
  const { lots, fills } = plan;
  // Simulated peaks/targets from the idea phase don't carry over to the real position.
  const alertState = (trade.alertState as unknown as AlertState | null) ?? { rules: {} };
  for (const rule of POSITION_RULES) {
    const old = alertState.rules[rule as keyof AlertState["rules"]];
    // Preserve the episode sequence so real-position alerts cannot reuse an idea alert's id.
    if (old) alertState.rules[rule as keyof AlertState["rules"]] = { active: false, episode: old.episode, lastFiredAt: null, since: null };
  }
  alertState.swingRef = null;
  alertState.sessionDay = null;
  const updated = await trackedTradeRepository.updateWithEvent(
    id,
    {
      tradeState: "ENTERED",
      lastEvaluation: Prisma.DbNull,
      dataStale: true,
      recommendation: "NO_DATA",
      monitorStatus: "MONITORING",
      enteredAt: new Date(now),
      entryFills: fills as unknown as Prisma.InputJsonValue,
      entryNetPerUnit: plan.netPerUnit,
      lots,
      exitedLots: 0,
      chargesEstimate: plan.chargesEstimate,
      peakPnl: 0,
      peakAt: null,
      troughPnl: null,
      troughAt: null,
      targetReachedAt: null,
      lastPnl: null,
      alertState: alertState as unknown as Prisma.InputJsonValue,
      verification: "UNVERIFIED",
      verifiedAt: null,
      verificationNote: null,
    },
    { userId, kind: "ENTERED", fromStatus: trade.monitorStatus, toStatus: trade.monitorStatus, data: { lots, fills, warnings: plan.warnings } as unknown as Prisma.InputJsonValue }
  );
  return toTradeDto(updated, { prefs });
}

export interface ExitPlan {
  record: ExitRecord;
  /** Lots still open after this exit. */
  remainingLots: number;
  closesPosition: boolean;
  /** Realized for the whole trade after this exit (earlier partial exits included). */
  realizedTotalAfter: number;
  /** When closing: the best value seen while open minus the total realized - an estimate, never a loss. */
  missedProfitEstimate: number | null;
  peakPnl: number;
  /** Entry price per leg, for showing per-leg results. */
  entries: number[];
  pricesSource: "MARKET" | "YOURS";
}

/** What recording this exit would store - shared by the preview and the real exit, so they always agree. */
function planExit(trade: TrackedTrade, input: ExitTradeInput, prefs: AlertPrefs, now: number): ExitPlan {
  if (trade.tradeState !== "ENTERED") throw new ConflictError("Only an entered position can be exited - a locked idea is archived instead");
  const remaining = trade.lots - trade.exitedLots;
  const lots = input.lots ?? remaining;
  if (lots > remaining) throw new BadRequestError(`Only ${remaining} lot(s) remain open`);
  if (trade.monitorStatus === "EXPIRED" && !input.fills?.length) {
    throw new BadRequestError("The contracts have expired - enter the settlement prices from your broker for each leg");
  }
  const legs = legsOf(trade);
  const fills = resolveFills(legs, input.fills, "CLOSE", now, prefs.staleAfterSeconds * 1000);
  const entries = entryPrices(legs, (trade.entryFills as unknown as Fill[] | null) ?? null);
  const exits = fills.map((fill) => fill.price);
  // A legged position closes what is actually open on each leg.
  const filled = legLotsOf(trade);
  const closing = filled ? filled.map((legLots) => Math.min(lots, Math.max(0, legLots - trade.exitedLots))) : undefined;
  const gross = realizedPnl(legs, entries, exits, lots, trade.lotSize, closing);
  const charges = closing ? chargesForLegs(legs, entries, trade.lotSize, closing) : chargesFor(legs, entries, trade.lotSize, lots);
  const net = round(gross - charges);
  const realizedTotalAfter = round((trade.realizedPnl ?? 0) + net);
  const closesPosition = trade.exitedLots + lots >= trade.lots;
  return {
    record: { lots, at: new Date(now).toISOString(), fills, gross, charges, net, reason: input.reason ?? null },
    remainingLots: remaining - lots,
    closesPosition,
    realizedTotalAfter,
    missedProfitEstimate: closesPosition ? missedProfit(trade.peakPnl, realizedTotalAfter) : null,
    peakPnl: trade.peakPnl,
    entries,
    pricesSource: input.fills?.length ? "YOURS" : "MARKET",
  };
}

/**
 * Roll / replace: the engine's current setup for the same underlying and strategy is locked FIRST (so a refusal
 * leaves this position untouched), then this one is closed (entered) or released (idea). Both stay linked:
 * the new lock's snapshot names this one, and this one's close reason names the new one.
 */
export async function rollTrade(userId: string, id: string, input: RollTradeInput): Promise<{ from: LockedTradeDto; to: LockedTradeDto }> {
  const trade = await ownTrade(userId, id);
  if (isFinal(trade)) throw new ConflictError("This trade is no longer monitored");
  if (trade.lockKind !== "STRATEGY") throw new ConflictError("Rolling is available for whole strategies - lock the new setup directly for a single leg or a stock");
  const next = await lockOpportunity(
    userId,
    { symbol: trade.underlyingSymbol, strategy: trade.strategy as StrategyType, kind: "STRATEGY", lots: trade.lots - trade.exitedLots, entered: input.entered === true, confirmOverCapital: input.confirmOverCapital },
    { rolledFromId: trade.id }
  ).catch((error: unknown) => {
    if (error instanceof ConflictError && /ALREADY_LOCKED/.test(error.message)) throw new ConflictError("The engine's current setup is this same contract - there is nothing to roll to yet");
    throw error;
  });
  const reason = `Rolled to ${next.id}${input.reason ? ` - ${input.reason}` : ""}`;
  try {
    if (trade.tradeState === "ENTERED") await exitTrade(userId, id, { fills: input.fills, reason });
    else await archiveTrade(userId, id, reason);
  } catch (error) {
    await archiveTrade(userId, next.id, "Roll cancelled - the old position could not be closed").catch(() => undefined);
    throw error;
  }
  const from = await trackedTradeRepository.updateWithEvent(id, { closeReason: reason, outcome: "ROLLED" }, { userId, kind: "ROLLED", data: { to: next.id } as unknown as Prisma.InputJsonValue });
  const prefs = await prefsForUser(userId);
  return { from: toTradeDto(from, { prefs }), to: toTradeDto(next, { prefs }) };
}

/**
 * A legged position: the user filled more of one leg. The leg's average entry is re-weighted; once every leg
 * has the position's lots the strategy is complete again and its planned risk applies.
 */
export async function recordLegFill(userId: string, id: string, index: number, input: { lots: number; price: number }): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  if (trade.tradeState !== "ENTERED") throw new ConflictError("Only an entered position has fills to complete");
  const filled = legLotsOf(trade);
  const legs = legsOf(trade);
  if (index < 0 || index >= legs.length) throw new BadRequestError("No such leg");
  if (!filled || filled[index] >= trade.lots) throw new ConflictError("That leg is already fully filled");
  checkReportedPrice(legs[index], index, input.price);
  const add = Math.min(input.lots, trade.lots - filled[index]);
  const fills = ((trade.entryFills as unknown as Fill[] | null) ?? []).map((fill) => {
    if (fill.index !== index) return fill;
    const was = fill.lots ?? 0;
    const lots = was + add;
    return { ...fill, price: round((fill.price * was + input.price * add) / lots), lots, source: "USER_REPORTED" as const };
  });
  const prices = legs.map((leg, i) => fills.find((fill) => fill.index === i)?.price ?? leg.entryPrice ?? leg.ltp);
  const nowFilled = legs.map((_, i) => fills.find((fill) => fill.index === i)?.lots ?? trade.lots);
  const complete = nowFilled.every((lots) => lots === trade.lots);
  const updated = await trackedTradeRepository.updateWithEvent(
    id,
    {
      lastEvaluation: Prisma.DbNull,
      dataStale: true,
      recommendation: "NO_DATA",
      entryFills: (complete ? fills.map(({ lots: _lots, ...fill }) => fill) : fills) as unknown as Prisma.InputJsonValue,
      entryNetPerUnit: signedNetPerUnit(legs, prices),
      chargesEstimate: complete ? chargesFor(legs, prices, trade.lotSize, trade.lots) : chargesForLegs(legs, prices, trade.lotSize, nowFilled),
    },
    { userId, kind: "LEG_FILLED", data: { index, lots: add, price: input.price, complete } as unknown as Prisma.InputJsonValue }
  );
  return toTradeDto(updated, { prefs: await prefsForUser(userId) });
}

export async function previewExitTrade(userId: string, id: string, input: ExitTradeInput): Promise<ExitPlan> {
  const trade = await ownTrade(userId, id);
  return planExit(trade, input, await prefsForUser(userId), Date.now());
}

/** Records a full or partial exit the user confirms. Realized P&L uses the exit prices and estimated charges. */
export async function exitTrade(userId: string, id: string, input: ExitTradeInput): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  const prefs = await prefsForUser(userId);
  const now = Date.now();
  const plan = planExit(trade, input, prefs, now);
  const { record, closesPosition: closing } = plan;
  const data: Prisma.TrackedTradeUncheckedUpdateInput = {
    lastEvaluation: Prisma.DbNull,
    dataStale: true,
    recommendation: "NO_DATA",
    exits: [...exitsOf(trade), record] as unknown as Prisma.InputJsonValue,
    exitedLots: trade.exitedLots + record.lots,
    realizedPnl: plan.realizedTotalAfter,
  };
  if (!closing) {
    // Peak, trough and last P&L describe the open lots: after a partial exit they shrink with them - otherwise the
    // remaining lots would look like a large give-back from the whole position's peak and trip the protection rules.
    const open = trade.lots - trade.exitedLots;
    const keep = open > 0 ? (open - record.lots) / open : 0;
    const scale = (value: number | null) => (value === null ? null : Math.round(value * keep * 100) / 100);
    const state = (trade.alertState as unknown as AlertState | null) ?? { rules: {} };
    Object.assign(data, {
      peakPnl: scale(trade.peakPnl) ?? 0,
      troughPnl: scale(trade.troughPnl),
      lastPnl: scale(trade.lastPnl),
      alertState: { ...state, swingRef: null } as unknown as Prisma.InputJsonValue,
    });
  }
  if (closing) {
    Object.assign(data, {
      tradeState: "EXITED",
      status: "CLOSED",
      monitorStatus: "CLOSED",
      closedAt: new Date(now),
      closeReason: input.reason ?? "Exited by user",
      activeLockKey: null,
      outcome: trade.targetReachedAt ? "TARGET_REACHED_THEN_CLOSED" : trade.monitorStatus === "EXPIRED" ? "SETTLED_AT_EXPIRY" : "CLOSED_BY_USER",
      // Labelled estimate: the best value seen while open vs what was realized. Never a realized loss.
      missedProfitEstimate: plan.missedProfitEstimate,
    });
  }
  const updated = await trackedTradeRepository.updateWithEvent(id, data, { userId, kind: closing ? "EXITED" : "PARTIAL_EXIT", fromStatus: trade.monitorStatus, toStatus: closing ? "CLOSED" : trade.monitorStatus, pnl: record.net, data: record as unknown as Prisma.InputJsonValue });
  return toTradeDto(updated, { prefs });
}

/** Unlock: stops monitoring an idea and keeps its history. A real open position is never archived silently. */
export async function archiveTrade(userId: string, id: string, reason: string | null = null): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  if (trade.archivedAt) return toTradeDto(trade, { prefs: await prefsForUser(userId) });
  if (trade.tradeState === "ENTERED" && trade.monitorStatus !== "EXPIRED") throw new ConflictError("This is an entered position - record its exit first (OPEN_POSITION)");
  const now = new Date();
  const finalValue = trade.tradeState === "IDEA" ? ((trade.expiryOutcome as unknown as ExpiryOutcome | null)?.pnlEstimate ?? trade.lastPnl ?? 0) : trade.realizedPnl;
  const updated = await trackedTradeRepository.updateWithEvent(
    id,
    {
      archivedAt: now,
      monitorStatus: "ARCHIVED",
      activeLockKey: null,
      closedAt: trade.closedAt ?? now,
      outcome: trade.outcome ?? (trade.tradeState === "IDEA" ? "ARCHIVED_IDEA" : "ARCHIVED"),
      missedProfitEstimate: trade.missedProfitEstimate ?? (trade.tradeState === "IDEA" && finalValue !== null ? missedProfit(trade.peakPnl, finalValue) : null),
      closeReason: reason ?? trade.closeReason,
    },
    { userId, kind: "ARCHIVED", fromStatus: trade.monitorStatus, toStatus: "ARCHIVED", pnl: trade.lastPnl, data: { reason } as unknown as Prisma.InputJsonValue }
  );
  return toTradeDto(updated, { prefs: await prefsForUser(userId) });
}

/** Legacy close: archives an idea, or marks an entered trade exited without prices (realized P&L unknown). */
export async function closeTrade(userId: string, id: string, reason = "Closed by user"): Promise<TrackedTrade> {
  const trade = await ownTrade(userId, id);
  if (trade.tradeState === "IDEA") {
    await archiveTrade(userId, id);
    return (await trackedTradeRepository.findById(id))!;
  }
  if (trade.tradeState === "EXITED") return trade;
  return trackedTradeRepository.updateWithEvent(
    id,
    { status: "CLOSED", tradeState: "EXITED", monitorStatus: "CLOSED", closedAt: new Date(), closeReason: reason, activeLockKey: null, outcome: "CLOSED_WITHOUT_PRICES" },
    { userId, kind: "EXITED", fromStatus: trade.monitorStatus, toStatus: "CLOSED", data: { reason, note: "No exit prices recorded" } as unknown as Prisma.InputJsonValue }
  );
}

export async function updateRules(userId: string, id: string, rules: TradeRulesInput): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  if (isFinal(trade)) throw new ConflictError("This trade is no longer monitored");
  const merged = { ...((trade.alertRules as unknown as TradeRules | null) ?? {}), ...rules };
  for (const [key, value] of Object.entries(merged)) if (value === null) delete (merged as Record<string, unknown>)[key];
  const updated = await trackedTradeRepository.updateWithEvent(id, { alertRules: merged as unknown as Prisma.InputJsonValue }, { userId, kind: "RULES_UPDATED", data: merged as unknown as Prisma.InputJsonValue });
  return toTradeDto(updated, { prefs: await prefsForUser(userId) });
}

/**
 * Checks the user's broker positions against the legs. Only an exact match
 * (every leg present, right side, enough quantity) marks the position
 * verified; anything else is reported, never assumed.
 */
export async function reconcileTrade(userId: string, id: string): Promise<LockedTradeDto> {
  const trade = await ownTrade(userId, id);
  if (trade.tradeState !== "ENTERED") throw new ConflictError("Only an entered position can be reconciled with the broker");
  const legs = legsOf(trade);
  const remaining = trade.lots - trade.exitedLots;
  const required = new Map<string, number>();
  for (const leg of legs) {
    if (leg.optionType === "EQ" && leg.existingPosition) continue;
    required.set(leg.instrumentKey, (required.get(leg.instrumentKey) ?? 0) + (leg.action === "BUY" ? 1 : -1) * trade.lotSize * remaining);
  }
  let verification = "BROKER_MISMATCH";
  let note: string;
  try {
    const positions = await portfolioService.getPositions(userId);
    const held = new Map<string, number>();
    for (const position of positions) held.set(position.instrumentKey, (held.get(position.instrumentKey) ?? 0) + (position.side === "LONG" ? 1 : -1) * Math.abs(position.quantity));
    const problems: string[] = [];
    for (const [key, qty] of required) {
      const have = held.get(key) ?? 0;
      const leg = legs.find((item) => item.instrumentKey === key)!;
      if (Math.sign(have) !== Math.sign(qty) || Math.abs(have) < Math.abs(qty)) problems.push(`${leg.symbol}: need ${qty > 0 ? "long" : "short"} ${Math.abs(qty)}, broker shows ${have === 0 ? "none" : `${have > 0 ? "long" : "short"} ${Math.abs(have)}`}`);
    }
    if (problems.length === 0) {
      verification = "BROKER_MATCHED";
      note = `All ${required.size} legs found in your broker positions with enough quantity.`;
    } else {
      note = problems.join("; ");
    }
  } catch (error) {
    verification = "UNVERIFIED";
    note = `Could not read broker positions: ${error instanceof Error ? error.message : "unknown error"}`;
  }
  const updated = await trackedTradeRepository.updateWithEvent(id, { verification, verifiedAt: new Date(), verificationNote: note }, { userId, kind: "RECONCILED", data: { verification, note } as unknown as Prisma.InputJsonValue });
  return toTradeDto(updated, { prefs: await prefsForUser(userId) });
}

// --- original vs current -----------------------------------------------------

const compareCache = new Map<string, { at: number; revision: string; value: unknown }>();
const COMPARE_TTL_MS = 10_000;

/**
 * Original locked strategy, the same legs repriced now, and - only when it
 * independently passes the engine's gates for this user - a different
 * current setup, side by side. The original is never modified.
 */
export async function compareTrade(userId: string, id: string, now = Date.now()) {
  const trade = await ownTrade(userId, id);
  const cacheKey = `${userId}|${id}`;
  const prefs = await prefsForUser(userId);
  const revision = JSON.stringify([trade.updatedAt, trade.tradeState, trade.lots, trade.exitedLots, trade.entryFills, trade.alertRules, trade.lastEvaluation, prefs]);
  const hit = compareCache.get(cacheKey);
  if (hit && hit.revision === revision && now - hit.at < COMPARE_TTL_MS) return hit.value;
  const snapshot = snapshotOf(trade);
  const legs = legsOf(trade);
  const input = toLockedInput(trade);
  const quotes = legs.map((leg) => quoteFor(leg.instrumentKey));
  const units = (trade.lots - trade.exitedLots) * trade.lotSize;
  const legLots = legLotsOf(trade);
  const legged = !!legLots && legLots.some((lots) => lots !== trade.lots);
  const valuation = valueStrategy(legs, quotes, { entries: entryPrices(legs, input.entryFills), units, now, staleAfterMs: prefs.staleAfterSeconds * 1000, feedConnected: marketService.getFeedHealthSnapshot(now).connected, legUnits: legLots?.map((lots) => Math.max(0, lots - trade.exitedLots) * trade.lotSize) });
  const stale = valuation.staleLegs.length > 0 || valuation.pnl === null;
  const response = isFinal(trade) ? null : await findOpportunity(trade.underlyingSymbol, userId, undefined, { incumbents: radarService.incumbentsFor(trade.underlyingSymbol, userId) });
  const ownKey = structureKey(trade.underlyingSymbol, trade.strategy, legs);
  const sameNow = response?.opportunities.find((item) => item.strategy === trade.strategy) ?? null;
  const ivNow = meanOptionIv(legs.map((leg, i) => ({ optionType: leg.optionType, iv: quotes[i]?.iv ?? null })));
  const spotNow = spotFor(trade.underlyingSymbol)?.price ?? null;

  const openLots = trade.lots - trade.exitedLots;
  const currentRiskLeft = !stale && !legged && !isFinal(trade) && trade.maxLoss !== null && valuation.pnl !== null ? round(Math.max(0, trade.maxLoss * openLots + valuation.pnl)) : null;
  const inrText = (x: number) => `₹${Math.round(Math.abs(x)).toLocaleString("en-IN")}`;
  const riskVs = (altMaxLoss: number | null) => {
    if (altMaxLoss === null) return { maxLossDelta: null, riskNote: "Its maximum loss is not capped - more risk than your capped position." };
    if (currentRiskLeft === null) return { maxLossDelta: null, riskNote: null };
    const delta = round(altMaxLoss - currentRiskLeft);
    return { maxLossDelta: delta, riskNote: delta > 0 ? `Risks ${inrText(delta)} more than your position can still lose (${inrText(currentRiskLeft)}).` : `Risks ${inrText(delta)} less than your position can still lose (${inrText(currentRiskLeft)}).` };
  };
  const viewWord = (lean: string) => (lean === "UP" ? "bullish" : lean === "DOWN" ? "bearish" : lean === "VOLATILITY" ? "a big move either way" : lean === "NEUTRAL" ? "range-bound" : lean.toLowerCase());
  const viewChange = (altStrategy: string, altMaxLoss: number | null) => {
    const from = leanOf(trade.strategy);
    const to = leanOf(altStrategy);
    if (from === to) return null;
    return `View changes: ${viewWord(from)} -> ${viewWord(to)}. If the market goes the way your original trade needed, the new position loses${altMaxLoss !== null ? ` (up to ${inrText(altMaxLoss)})` : ""} where the old one would have gained.`;
  };

  const assumptions = [
    { name: "Market state", then: snapshot?.marketState ?? null, now: response?.marketState?.state ?? null },
    { name: "Predicted direction", then: snapshot?.direction ?? null, now: response?.prediction?.direction ?? null },
    { name: "Regime", then: snapshot?.regime ? `${snapshot.regime.sentiment} / ${snapshot.regime.condition}` : null, now: response?.regime ? `${response.regime.sentiment} / ${response.regime.condition}` : null },
    { name: "Underlying price", then: snapshot?.spot ?? null, now: spotNow },
    { name: "Mean IV of the legs", then: snapshot?.ivMean ?? null, now: ivNow },
    { name: "Event before expiry", then: snapshot?.eventRisk?.name ?? "none", now: null as string | null },
    { name: "Score (same strategy)", then: snapshot?.score ?? null, now: sameNow?.score ?? null },
  ].map((row) => ({ ...row, changed: row.then !== null && row.now !== null && String(row.then) !== String(row.now) }));

  const candidate = prefs.includeAlternatives ? response?.opportunities.find(
    (item) => structureKey(trade.underlyingSymbol, item.strategy, item.legs) !== ownKey && item.status === "READY" && (item.radarStatus == null || item.radarStatus === "READY")
  ) : undefined;
  const alternative = candidate
    ? {
        strategy: candidate.strategy,
        legs: candidate.legs,
        expiry: candidate.expiry ?? null,
        kind: candidate.exitPlan?.kind ?? null,
        entryPerUnit: candidate.exitPlan?.entryPerUnit ?? null,
        maxProfit: candidate.payoff.netMaxProfit ?? candidate.payoff.maxProfit,
        maxLoss: candidate.payoff.netMaxLoss ?? candidate.payoff.maxLoss,
        riskRewardRatio: candidate.payoff.riskRewardRatio,
        estimatedCosts: candidate.payoff.estimatedTransactionCost ?? null,
        score: candidate.score,
        status: candidate.status,
        radarStatus: candidate.radarStatus ?? null,
        confidenceLevel: candidate.confidenceLevels?.overall ?? null,
        expectedEdge: candidate.expectedEdge ? { netEdge: candidate.expectedEdge.netEdge, edgePerRisk: candidate.expectedEdge.edgePerRisk } : null,
        entryTrigger: candidate.entryTrigger ?? null,
        reason: candidate.reason,
        invalidationConditions: candidate.invalidationConditions ?? [],
        ...riskVs((candidate.payoff.netMaxLoss ?? candidate.payoff.maxLoss ?? null) === null ? null : (candidate.payoff.netMaxLoss ?? candidate.payoff.maxLoss)! * openLots),
        whyDifferent: [
          candidate.strategy !== trade.strategy ? `Different structure: ${candidate.strategy.replace(/_/g, " ").toLowerCase()} instead of ${trade.strategy.replace(/_/g, " ").toLowerCase()}` : "Same strategy with different strikes or expiry",
          viewChange(candidate.strategy, (candidate.payoff.netMaxLoss ?? candidate.payoff.maxLoss ?? null) === null ? null : (candidate.payoff.netMaxLoss ?? candidate.payoff.maxLoss)! * openLots),
          `Strikes: ${candidate.legs.map((leg) => `${leg.action} ${leg.strike} ${leg.optionType}`).join(", ")} vs ${legs.map((leg) => `${leg.action} ${leg.strike} ${leg.optionType}`).join(", ")}`,
          candidate.expiry && candidate.expiry.slice(0, 10) !== trade.expiry.slice(0, 10) ? `Expiry ${candidate.expiry.slice(0, 10)} vs ${trade.expiry.slice(0, 10)}` : null,
          ...assumptions.filter((row) => row.changed).map((row) => `${row.name} changed: ${row.then} -> ${row.now}`),
        ].filter((line): line is string => !!line),
      }
    : null;

  // --- other setups (this and other underlyings), through the same checks the monitor uses ---
  const user = await userRepository.findById(userId);
  const shared = isFinal(trade) ? null : radarService.peekRadarSummary();
  const personal = shared ? await radarService.personalizeSummary(shared, userId).catch(() => null) : null;
  const blocked = new Set((personal?.blockedForYou ?? []).map((item) => `${item.underlyingSymbol}|${item.strategy}`));
  const ownKeyCross = structureKey(trade.underlyingSymbol, trade.strategy, legs);
  const picked = shared && personal && prefs.includeAlternatives
    ? pickAlternatives(shared.topOpportunities.map((item) => toCandidate(item, blocked)), {
        ownKey: ownKeyCross,
        ownSymbol: trade.underlyingSymbol.toUpperCase(),
        lean: leanOf(trade.strategy),
        scoreToBeat: sameNow ? sameNow.score - (sameNow.scoreBreakdown?.riskLevelAdjustment ?? 0) : snapshot?.baseScore ?? snapshot?.score ?? 0,
        currentEdgePerRisk: sameNow?.expectedEdge?.edgePerRisk ?? snapshot?.expectedEdge?.edgePerRisk ?? null,
        lossLimit: perTradeLossLimit(user?.riskLevel),
        maxAcceptableLoss: prefs.maxAcceptableLoss,
        maxSpreadPercent: prefs.maxSpreadPercent,
      })
    : { accepted: [], rejected: [] };

  // Cost of leaving the current position now: est. charges plus half the bid/ask spread on each leg.
  const remainingLots = trade.lots - trade.exitedLots;
  const halfSpread = legs.reduce((sum, leg, i) => {
    const q = quotes[i];
    return q && q.bid !== null && q.ask !== null && q.ask >= q.bid ? sum + ((q.ask - q.bid) / 2) * leg.lotSize * remainingLots : sum;
  }, 0);
  const mids = legs.map((leg, i) => midPrice(quotes[i]) ?? leg.ltp);
  const exitCostCurrent = trade.tradeState !== "ENTERED" ? 0 : Math.round((chargesFor(legs, mids, trade.lotSize, remainingLots) / 2 + halfSpread) * 100) / 100;
  const crossAlternatives = picked.accepted.slice(0, 3).map((candidate) => {
    const item = shared!.topOpportunities.find((row) => structureKey(row.underlyingSymbol, row.strategy, row.legs) === candidate.key)!;
    const entrySpread = Math.round(item.legs.reduce((sum, leg) => (leg.bid !== null && leg.ask !== null && leg.ask >= leg.bid ? sum + ((leg.ask - leg.bid) / 2) * leg.lotSize : sum), 0) * 100) / 100;
    const roundTripCosts = item.expectedEdge?.costs ?? null;
    const switchCost = Math.round((exitCostCurrent + entrySpread) * 100) / 100;
    const edgeAfterSwitch = candidate.netEdge !== null ? Math.round((candidate.netEdge - switchCost) * 100) / 100 : null;
    const risk = riskVs(item.maxLoss);
    const uncertainties = [
      "Scores, edges and probabilities are model estimates from current data - the alternative can still lose.",
      risk.riskNote ?? "",
      viewChange(candidate.strategy, item.maxLoss) ?? "",
      candidate.symbol !== trade.underlyingSymbol.toUpperCase() ? `Different underlying (${candidate.symbol}) - a different market and event risk.` : "",
      item.heldBack?.length ? `Held back: ${item.heldBack[0]}` : "",
      edgeAfterSwitch !== null && edgeAfterSwitch <= 0 ? "After switching costs the expected edge is not positive." : "",
      trade.tradeState === "ENTERED" ? `Leaving your position now costs about ₹${Math.round(exitCostCurrent).toLocaleString("en-IN")} (charges + spread).` : "Your locked idea was not traded, so there is no exit cost.",
    ].filter(Boolean);
    return {
      symbol: candidate.symbol,
      strategy: candidate.strategy,
      label: candidate.label,
      lean: candidate.lean,
      modelFit: Math.round(candidate.baseScore),
      confidenceLevel: candidate.confidence,
      prediction: item.prediction ? { direction: item.prediction.direction, directionConfidence: item.prediction.directionConfidence } : null,
      maxLoss: item.maxLoss,
      maxLossDelta: risk.maxLossDelta,
      maxProfit: item.maxProfit,
      riskRewardRatio: item.riskRewardRatio,
      edgePerRisk: candidate.edgePerRisk,
      netEdge: candidate.netEdge,
      roundTripCosts,
      entrySpreadCost: entrySpread,
      switchCost,
      edgeAfterSwitch,
      worstSpreadPercent: candidate.worstSpreadPercent === null ? null : Math.round(candidate.worstSpreadPercent * 10) / 10,
      expiry: item.expiry ?? null,
      why: candidate.why,
      uncertainties,
      link: `/opportunity/${candidate.symbol}/${candidate.strategy}`,
    };
  });

  // --- combined exposure on this underlying: your other positions plus this one, before and after switching ---
  const spotForExposure = spotNow ?? snapshot?.spot ?? null;
  const thisDelta = netDelta(legs, quotes.map((q) => q?.delta), units);
  const others = (await trackedTradeRepository.findOpenByUser(userId).catch(() => [] as TrackedTrade[])).filter((row) => row.id !== trade.id && row.underlyingSymbol === trade.underlyingSymbol);
  const othersDelta = others.reduce((sum, row) => sum + (((row.lastEvaluation as unknown as StoredEvaluation | null)?.netDelta) ?? 0), 0);
  const altDelta = candidate?.netGreeks ? candidate.netGreeks.delta * openLots : null;
  const notional = (delta: number | null) => (delta === null || spotForExposure === null ? null : round(delta * spotForExposure));
  const combinedExposure = {
    underlyingSymbol: trade.underlyingSymbol,
    otherPositions: others.length,
    nowDeltaNotional: notional(thisDelta === null ? null : othersDelta + (trade.tradeState === "ENTERED" ? thisDelta : 0)),
    afterSwitchDeltaNotional: notional(altDelta === null ? null : othersDelta + altDelta),
    limit: env.risk.maxUnderlyingDeltaNotional,
    note: others.length
      ? `You hold ${others.length} other position(s) on ${trade.underlyingSymbol}; they move with this one, so judge the switch on the combined exposure, not the alternative alone.`
      : `No other open positions on ${trade.underlyingSymbol}.`,
  };

  const theta = (() => {
    let total = 0;
    for (let i = 0; i < legs.length; i++) {
      const t = quotes[i]?.theta;
      if (legs[i].optionType === "EQ") continue;
      if (typeof t !== "number") return null;
      total += (legs[i].action === "BUY" ? 1 : -1) * t * units;
    }
    return round(total);
  })();
  const daysLeft = (expiry: string | null) => (expiry ? Math.max(0, Math.round(((Date.parse(`${expiry.slice(0, 10)}T10:00:00.000Z`) - now) / 86_400_000) * 10) / 10) : null);
  const eventsBefore = async (expiry: string | null) => {
    if (!expiry) return [] as string[];
    const rows = await marketEventRepository.findOverlapping(new Date(now), new Date(`${expiry.slice(0, 10)}T10:00:00.000Z`)).catch(() => null);
    if (!rows) return ["Event calendar unavailable — upcoming events could not be checked"];
    return [...new Set(rows.filter((event) => eventAffects(event, trade.underlyingSymbol) && event.riskLevel !== "LOW").map((event) => `${event.name} (${event.startDate.toISOString().slice(0, 10)})`))];
  };
  const expiryComparison = {
    current: { expiry: trade.expiry.slice(0, 10), daysLeft: daysLeft(trade.expiry), thetaPerDay: theta, events: await eventsBefore(trade.expiry) },
    alternative: candidate ? { expiry: candidate.expiry ? candidate.expiry.slice(0, 10) : null, daysLeft: daysLeft(candidate.expiry ?? null), thetaPerDay: candidate.netGreeks ? round(candidate.netGreeks.theta * openLots) : null, events: await eventsBefore(candidate.expiry ?? null) } : null,
    note: "",
  };
  const eventAssumption = assumptions.find((row) => row.name === "Event before expiry")!;
  eventAssumption.now = expiryComparison.current.events.map((event) => event.replace(/ \(\d{4}-\d{2}-\d{2}\)$/, "")).join("; ") || "none";
  eventAssumption.changed = eventAssumption.then !== eventAssumption.now;
  if (expiryComparison.alternative && expiryComparison.alternative.expiry !== expiryComparison.current.expiry) {
    const a = expiryComparison.alternative;
    const c = expiryComparison.current;
    const later = (a.daysLeft ?? 0) > (c.daysLeft ?? 0);
    const extraEvents = a.events.filter((e) => !c.events.includes(e));
    expiryComparison.note = `${later ? "More" : "Less"} time: ${a.daysLeft} days vs ${c.daysLeft}. ${later ? "Slower daily decay, but the price has longer to move against it" : "Faster daily decay and less time to be right"}${extraEvents.length ? `; it also spans ${extraEvents.join(", ")}` : ""}.`;
  }

  const value = {
    position: { id: trade.id, tradeState: trade.tradeState, lots: trade.lots, exitedLots: trade.exitedLots },
    original: {
      lockedAt: trade.openedAt.toISOString(),
      dataTimestamp: snapshot?.dataTimestamp ?? null,
      strategy: trade.strategy,
      legs,
      entryValuePerUnit: valuation.entryValuePerUnit,
      maxProfit: trade.maxProfit,
      maxLoss: trade.maxLoss,
      riskRewardRatio: snapshot?.riskRewardRatio ?? null,
      score: snapshot?.score ?? null,
      confidenceLevel: snapshot?.confidenceLevel ?? null,
      expectedEdge: snapshot?.expectedEdge ?? null,
    },
    originalNow: {
      evaluatedAt: new Date(now).toISOString(),
      valuePerUnit: stale ? null : valuation.valuePerUnit,
      pnl: stale ? null : valuation.pnl,
      pnlKind: stale ? null : trade.tradeState === "ENTERED" ? "ESTIMATED" : "SIMULATED",
      dataStale: stale,
      monitorStatus: trade.monitorStatus,
      stillOffered: sameNow ? structureKey(trade.underlyingSymbol, sameNow.strategy, sameNow.legs) === ownKey : false,
      currentScoreSameStrategy: sameNow?.score ?? null,
      // Monitoring reasons belong to their own timestamp; never attach them to a separately repriced P&L.
      reasons: [],
    },
    assumptions,
    alternative,
    noAlternativeReason: alternative ? null : `No suitable alternative currently available.${response?.noOpportunityReason ? ` ${response.noOpportunityReason}` : isFinal(trade) ? " This trade is no longer monitored." : ""}`,
    note: "A newer setup is not guaranteed to be better. Both sides use the data times shown; prices, costs and fills can differ. Your locked strategy is never changed.",
    crossAlternatives,
    excludedAlternatives: picked.rejected.slice(0, 8),
    alternativesNote: !prefs.includeAlternatives
      ? "Alternative suggestions are turned off in your alert settings."
      : !shared
        ? "No radar scan is available yet."
        : !personal
          ? "Account checks are unavailable. Alternative suggestions are paused until they can be verified."
        : crossAlternatives.length === 0
          ? "No other setup is currently both qualified and materially better after liquidity, risk and confidence checks."
          : null,
    switching: { exitCostCurrent, tradeState: trade.tradeState, note: trade.tradeState === "ENTERED" ? "Estimated charges plus half the bid/ask spread to close your legs now." : trade.tradeState === "EXITED" ? "Position already exited — no open lots to close." : "Idea only - nothing to exit." },
    currentRiskLeft,
    combinedExposure,
    expiryComparison,
  };
  compareCache.set(cacheKey, { at: now, revision, value });
  if (compareCache.size > 500) compareCache.delete(compareCache.keys().next().value!);
  return value;
}

// --- outcomes ----------------------------------------------------------------

/**
 * Tracked-opportunity outcomes (ideas, simulated) and actual trades
 * (realized) are reported separately - an idea that was never traded is
 * never counted as portfolio P&L, and a missed-profit figure is always an
 * estimate. Every value was recorded live when it happened (no look-ahead).
 */
export async function getOutcomes(userId: string, now = new Date()) {
  requireSchema();
  const rows = await trackedTradeRepository.findAllForOutcomes(userId);
  const inputs: OutcomeInput[] = rows.map((trade) => {
    const expiry = (trade.expiryOutcome as unknown as ExpiryOutcome | null) ?? null;
    const firstTarget = trade.alerts[0] ?? null;
    const final =
      trade.tradeState === "EXITED"
        ? { value: trade.realizedPnl, kind: trade.realizedPnl === null ? "UNKNOWN" : "REALIZED" }
        : expiry?.resolved
          ? { value: expiry.pnlEstimate, kind: "EXPIRY_ESTIMATE" }
          : { value: trade.lastPnl, kind: trade.tradeState === "IDEA" ? "SIMULATED_LATEST" : "ESTIMATED_LATEST" };
    return {
      id: trade.id,
      underlyingSymbol: trade.underlyingSymbol,
      strategy: trade.strategy,
      lockKind: trade.lockKind,
      tradeState: trade.tradeState,
      monitorStatus: trade.monitorStatus,
      lots: trade.lots,
      lockedAt: trade.openedAt,
      enteredAt: trade.enteredAt,
      closedAt: trade.closedAt,
      archivedAt: trade.archivedAt,
      peakPnl: trade.peakPnl,
      peakAt: trade.peakAt,
      troughPnl: trade.troughPnl,
      troughAt: trade.troughAt,
      targetReachedAt: trade.targetReachedAt,
      firstTargetAlert: firstTarget ? { at: firstTarget.createdAt, pnl: firstTarget.pnl } : null,
      final,
    };
  });
  const summary = summarizeOutcomes(inputs, now);
  const items = summary.items.map((item, index) => {
    const row = rows[index];
    const firstTarget = row.alerts[0] ?? null;
    return {
      id: item.id,
      underlyingSymbol: item.underlyingSymbol,
      strategy: item.strategy,
      lockKind: item.lockKind,
      sourceStrategy: row.sourceStrategy,
      tradeState: item.tradeState,
      monitorStatus: item.monitorStatus,
      lots: item.lots,
      lockedAt: item.lockedAt.toISOString(),
      enteredAt: iso(item.enteredAt),
      closedAt: iso(item.closedAt),
      outcome: row.outcome,
      peakPnl: item.peakPnl,
      peakAt: iso(item.peakAt),
      troughPnl: item.troughPnl,
      troughAt: iso(item.troughAt),
      targetReachedAt: iso(item.targetReachedAt),
      firstTargetAlert: firstTarget ? { at: firstTarget.createdAt.toISOString(), pnl: firstTarget.pnl, deliveredAt: iso(firstTarget.deliveredAt) } : null,
      final: item.final,
      missedProfitEstimate: row.missedProfitEstimate,
      timing: item.timing,
      capturePercent: item.capturePercent,
      verdict: item.verdict,
      open: item.open,
    };
  });
  const ideas = items.filter((item) => item.tradeState === "IDEA");
  const actual = items.filter((item) => item.tradeState === "EXITED" && item.final.kind === "REALIZED");
  const avg = (values: number[]) => (values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100 : null);
  const withAlert = items.filter((item) => item.firstTargetAlert && item.final.value !== null);
  return {
    items,
    record: summary.record,
    ideaRecord: summary.ideaRecord,
    bySession: summary.bySession,
    byHold: summary.byHold,
    byStrategy: summary.byStrategy,
    verdicts: summary.verdicts,
    insights: summary.insights,
    sampleNote: summary.sampleNote,
    trackedIdeas: {
      label: "Tracked-opportunity outcomes - ideas that were not traded. Simulated, not portfolio P&L.",
      count: ideas.length,
      reachedTarget: ideas.filter((item) => item.targetReachedAt).length,
      avgPeakSimulated: avg(ideas.map((item) => item.peakPnl)),
      avgMissedProfitEstimate: avg(ideas.map((item) => item.missedProfitEstimate).filter((v): v is number => v !== null)),
    },
    actualTrades: {
      label: "Closed positions you recorded - realized P&L after estimated charges.",
      count: actual.length,
      realizedTotal: Math.round(actual.reduce((sum, item) => sum + (item.final.value ?? 0), 0) * 100) / 100,
      wins: actual.filter((item) => (item.final.value ?? 0) > 0).length,
      losses: actual.filter((item) => (item.final.value ?? 0) <= 0).length,
    },
    alertEffectiveness: {
      label: "How the value moved after the first profit-target alert. Estimates from live-recorded values only.",
      targetAlerts: withAlert.length,
      avgPnlAtTargetAlert: avg(withAlert.map((item) => item.firstTargetAlert!.pnl ?? 0)),
      avgFinalAfterTargetAlert: avg(withAlert.map((item) => item.final.value ?? 0)),
    },
  };
}

// --- P&L dashboard -------------------------------------------------------------

const HISTORY_KINDS = ["LOCKED", "LOCKED_AND_ENTERED", "ENTERED", "PARTIAL_EXIT", "EXITED", "ARCHIVED", "EXPIRED"];

/**
 * Realized P&L, current estimated P&L of open positions, simulated ideas,
 * missed profit and the trade history - kept in separate sections so
 * simulated or estimated money is never added to realized money.
 */
export async function getPnlDashboard(userId: string) {
  requireSchema();
  const [rows, events, prefs] = await Promise.all([trackedTradeRepository.findAllForOutcomes(userId), trackedTradeRepository.findUserEvents(userId, HISTORY_KINDS, 100), prefsForUser(userId)]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const title = (row: TrackedTrade) => ({ id: row.id, underlyingSymbol: row.underlyingSymbol, strategy: row.strategy, lockKind: row.lockKind, sourceStrategy: row.sourceStrategy, enteredAt: iso(row.enteredAt ?? row.openedAt) });

  const realizedItems = rows
    .filter((row) => exitsOf(row).length > 0)
    .map((row) => {
      const exits = exitsOf(row);
      return { ...title(row), closed: row.tradeState === "EXITED", closedAt: iso(row.closedAt), realized: round(exits.reduce((sum, exit) => sum + exit.net, 0)), charges: round(exits.reduce((sum, exit) => sum + exit.charges, 0)), lotsClosed: row.exitedLots, lots: row.lots, exits };
    });
  const closedWithoutPrices = rows.filter((row) => row.tradeState === "EXITED" && exitsOf(row).length === 0).map((row) => ({ ...title(row), closedAt: iso(row.closedAt) }));
  const fullyClosed = realizedItems.filter((item) => item.closed);

  const openItems = rows
    .filter((row) => row.tradeState === "ENTERED" && !isFinal(row))
    .map((row) => {
      const dto = toTradeDto(row, { prefs });
      return { ...title(row), pnl: dto.pnl.value, kind: dto.pnl.kind, asOf: dto.pnl.asOf, note: dto.pnl.note, peakPnl: row.peakPnl, givenBackFromPeak: dto.pnl.value !== null && row.peakPnl > 0 ? round(Math.max(0, row.peakPnl - dto.pnl.value)) : null, verification: row.verification };
    });
  const ideaItems = rows
    .filter((row) => row.tradeState === "IDEA" && !isFinal(row))
    .map((row) => {
      const dto = toTradeDto(row, { prefs });
      return { ...title(row), pnl: dto.pnl.value, asOf: dto.pnl.asOf, peakPnl: row.peakPnl };
    });

  const missedItems = rows
    .filter((row) => row.missedProfitEstimate !== null && row.missedProfitEstimate > 0)
    .map((row) => {
      const expiry = (row.expiryOutcome as unknown as ExpiryOutcome | null) ?? null;
      const final = row.tradeState === "EXITED" ? row.realizedPnl : expiry?.resolved ? expiry.pnlEstimate : row.lastPnl;
      return { ...title(row), tradeState: row.tradeState, peakPnl: row.peakPnl, peakAt: iso(row.peakAt), targetReachedAt: iso(row.targetReachedAt), firstTargetAlertAt: row.alerts[0] ? row.alerts[0].createdAt.toISOString() : null, finalValue: final, finalKind: row.tradeState === "EXITED" ? "REALIZED" : expiry?.resolved ? "EXPIRY_ESTIMATE" : "SIMULATED_LATEST", missedEstimate: final !== null ? missedProfit(row.peakPnl, final) : row.missedProfitEstimate };
    })
    .filter((item) => (item.missedEstimate ?? 0) > 0)
    .sort((a, b) => (b.missedEstimate ?? 0) - (a.missedEstimate ?? 0));

  const sum = (values: Array<number | null>) => round(values.reduce<number>((total, value) => total + (value ?? 0), 0));
  return {
    realized: {
      label: "Realized P&L - positions you recorded as closed or partly closed, after estimated charges.",
      total: sum(realizedItems.map((item) => item.realized)),
      closedCount: fullyClosed.length,
      wins: fullyClosed.filter((item) => item.realized > 0).length,
      losses: fullyClosed.filter((item) => item.realized <= 0).length,
      items: realizedItems,
      closedWithoutPrices,
    },
    openEstimated: {
      label: "Current estimated P&L - entered positions marked at mid vs your entry (each position's \"after spread & charges\" is what closing it now would give). Not realized until you close them.",
      total: openItems.some((item) => item.pnl !== null) ? sum(openItems.map((item) => item.pnl)) : null,
      unavailable: openItems.filter((item) => item.pnl === null).length,
      items: openItems,
    },
    ideasSimulated: {
      label: "Simulated - locked ideas you did not trade. Not part of your P&L.",
      total: ideaItems.some((item) => item.pnl !== null) ? sum(ideaItems.map((item) => item.pnl)) : null,
      items: ideaItems,
    },
    missedProfit: {
      label: "Estimated profit that was available but not captured: the best value seen while monitored minus the final value. An estimate from live-recorded prices - never a realized loss.",
      totalEstimate: sum(missedItems.map((item) => item.missedEstimate)),
      items: missedItems,
      openGiveBack: openItems.filter((item) => item.givenBackFromPeak !== null && item.givenBackFromPeak > 0).map((item) => ({ id: item.id, underlyingSymbol: item.underlyingSymbol, strategy: item.strategy, peakPnl: item.peakPnl, pnl: item.pnl, givenBackFromPeak: item.givenBackFromPeak })),
    },
    history: events.map((event) => {
      const row = byId.get(event.trackedTradeId);
      return { id: event.id, at: event.createdAt.toISOString(), kind: event.kind, tradeId: event.trackedTradeId, underlyingSymbol: row?.underlyingSymbol ?? null, strategy: row?.strategy ?? null, pnl: event.pnl };
    }),
  };
}

// --- risk profile ------------------------------------------------------------

/**
 * Re-checks active locks against a changed risk profile. Locked legs and
 * real positions are never modified - the user is told what the new
 * profile would not suggest, and monitoring thresholds follow the new
 * profile's defaults from the next pass.
 */
export async function onRiskProfileChanged(userId: string, from: string, to: string, now = new Date()): Promise<number> {
  if (!isSchemaCurrent() || from === to) return 0;
  const limit = perTradeLossLimit(to);
  const { items } = await trackedTradeRepository.listForUser(userId, { where: { activeLockKey: { not: null } }, orderBy: [{ openedAt: "desc" }], skip: 0, take: 200 });
  const bucket = Math.floor(now.getTime() / 60_000);
  const alerts: Prisma.TradeAlertUncheckedCreateInput[] = [];
  for (const trade of items) {
    const remaining = trade.lots - trade.exitedLots;
    const maxLoss = trade.maxLoss === null ? null : trade.maxLoss * remaining;
    const problem = maxLoss === null ? "has no capped maximum loss" : maxLoss > limit ? `has a maximum loss of ₹${Math.round(maxLoss).toLocaleString("en-IN")}, above the ₹${limit.toLocaleString("en-IN")} per-trade limit` : null;
    await trackedTradeRepository.updateWithEvent(trade.id, {}, { userId, kind: "RISK_PROFILE_CHANGED", data: { from, to, withinNewProfile: problem === null } as unknown as Prisma.InputJsonValue });
    if (!problem) continue;
    alerts.push({
      id: `${trade.id}:RISK_PROFILE_CHANGED:k-${from}-${to}-${bucket}`,
      userId,
      trackedTradeId: trade.id,
      rule: "RISK_PROFILE_CHANGED",
      severity: trade.tradeState === "ENTERED" ? "WARNING" : "INFO",
      underlyingSymbol: trade.underlyingSymbol,
      strategy: trade.strategy,
      title: `${trade.underlyingSymbol}: outside your new ${to.toLowerCase()} risk profile`,
      message: `This setup ${problem}. Your ${to.toLowerCase()} profile would not suggest it today. ${trade.tradeState === "ENTERED" ? "Your position is unchanged - review whether it still fits you." : "Your locked idea is unchanged."}`,
      reasons: [`Risk profile ${from} -> ${to}`],
      values: { riskProfile: { original: from, current: to }, maxLoss: { original: maxLoss, current: limit } } as unknown as Prisma.InputJsonValue,
      suggestedAction: "Review whether this still fits your risk profile.",
      previousState: trade.monitorStatus,
      newState: trade.monitorStatus,
      createdAt: now,
    });
  }
  const created = await trackedTradeRepository.createAlerts(alerts);
  await tradeAlertService.deliver(created, now);
  return items.length;
}

// --- monitor -------------------------------------------------------------------

let passRunning = false;
const PREDICTION_MAX_AGE_MS = 15 * 60_000;
const lastSampleAt = new Map<string, number>();
const health = { lastPassAt: null as string | null, durationMs: null as number | null, trades: 0, alertsCreated: 0, failures: 0 };
export function monitorHealth() {
  return { ...health, intervalMs: env.lockedTrades.monitorIntervalMs, delivery: tradeAlertService.deliveryStats() };
}

function storedEvaluation(result: MonitorResult, quotes: Array<LegQuote | undefined>, radar: RadarView | null, marketOpen: boolean, now: number, prediction: PredictionReading | null = null): StoredEvaluation {
  return {
    evaluatedAt: new Date(now).toISOString(),
    rulesetVersion: RULESET_VERSION,
    marketOpen,
    monitorStatus: result.monitorStatus,
    reasons: result.reasons,
    spreadNote: result.spreadNote ?? null,
    pnl: result.valuation.pnl,
    pnlMid: result.valuation.pnlMid,
    pnlKind: result.pnlKind,
    reliable: result.reliable,
    valuePerUnit: result.valuation.valuePerUnit,
    entryValuePerUnit: result.valuation.entryValuePerUnit,
    spot: result.spot,
    ivChangePercent: result.ivChangePercent,
    netDelta: result.netDeltaNow,
    remainingRiskReward: result.remainingRiskReward,
    hoursToExpiry: Math.round(result.hoursToExpiry * 100) / 100,
    oldestQuoteAt: result.valuation.oldestQuoteAt !== null ? new Date(result.valuation.oldestQuoteAt).toISOString() : null,
    missingLegs: result.valuation.missingLegs,
    staleLegs: result.valuation.staleLegs,
    legs: quotes.map((quote, i) => ({ bid: quote?.bid ?? null, ask: quote?.ask ?? null, ltp: quote?.ltp ?? null, iv: quote?.iv ?? null, delta: quote?.delta ?? null, oi: quote?.oi ?? null, volume: quote?.volume ?? null, capturedAt: quote?.capturedAt ? new Date(quote.capturedAt).toISOString() : null, pnl: result.valuation.legPnl?.[i] ?? null })),
    radar: radar ? { live: radar.live, score: radar.sameStrategy ? radar.sameStrategy.baseScore ?? radar.sameStrategy.score : null, alternative: radar.alternative ? `${radar.alternative.symbol && radar.alternative.symbol !== "" ? `${radar.alternative.symbol} ` : ""}${radar.alternative.label}` : null } : null,
    recommendation: result.recommendation,
    prediction: prediction ? { direction: prediction.direction, probabilityUp: prediction.probabilityUp, directionConfidence: prediction.directionConfidence, summary: prediction.summary, at: new Date(prediction.at).toISOString() } : null,
  };
}

/** Builds the row changes for one result - or null when nothing worth writing changed. */
export function monitorUpdate(trade: TrackedTrade, result: MonitorResult, stored: StoredEvaluation, now: number): Prisma.TrackedTradeUncheckedUpdateInput | null {
  const previous = (trade.lastEvaluation as unknown as StoredEvaluation | null) ?? null;
  const lastWrite = previous?.evaluatedAt ? Date.parse(previous.evaluatedAt) : 0;
  const pnl = result.reliable ? result.valuation.pnl : null;
  const pnlMoved = pnl !== null && (trade.lastPnl === null || Math.abs(pnl - trade.lastPnl) >= Math.max(1, Math.abs(trade.maxLoss ?? 0) * 0.005));
  // Overnight nothing moves - a rare heartbeat is enough.
  const heartbeatMs = stored.marketOpen ? env.lockedTrades.heartbeatWriteMs : 30 * 60_000;
  const recommendationAction = result.recommendation?.action ?? null;
  const changed =
    previous?.rulesetVersion !== stored.rulesetVersion ||
    (recommendationAction !== null && recommendationAction !== trade.recommendation) ||
    result.monitorStatus !== trade.monitorStatus ||
    result.dataStale !== trade.dataStale ||
    pnlMoved ||
    result.peakChanged ||
    result.troughChanged ||
    result.alerts.length > 0 ||
    result.expired ||
    JSON.stringify(result.alertState) !== JSON.stringify(trade.alertState ?? { rules: {} }) ||
    now - lastWrite >= heartbeatMs;
  if (!changed) return null;

  // Keep the latest value seen - a pass without quotes (overnight, after a restart) must not erase it.
  stored.lastKnown = stored.pnl !== null || stored.pnlMid !== null
    ? { pnl: stored.pnl, pnlMid: stored.pnlMid, at: stored.oldestQuoteAt ?? stored.evaluatedAt }
    : previous?.lastKnown ?? (previous && (previous.pnl !== null || previous.pnlMid !== null) ? { pnl: previous.pnl, pnlMid: previous.pnlMid, at: previous.oldestQuoteAt ?? previous.evaluatedAt } : null);
  const data: Prisma.TrackedTradeUncheckedUpdateInput = {
    monitorStatus: result.monitorStatus,
    dataStale: result.dataStale,
    lastEvaluation: stored as unknown as Prisma.InputJsonValue,
    alertState: result.alertState as unknown as Prisma.InputJsonValue,
  };
  if (result.valuation.oldestQuoteAt !== null) data.lastQuoteAt = new Date(result.valuation.oldestQuoteAt);
  if (recommendationAction !== null) data.recommendation = recommendationAction;
  if (pnl !== null) data.lastPnl = pnl;
  if (result.peakChanged) Object.assign(data, { peakPnl: result.peakPnl, peakAt: new Date(now) });
  if (result.troughChanged) Object.assign(data, { troughPnl: result.troughPnl, troughAt: new Date(now) });
  if (result.targetReached && !trade.targetReachedAt) data.targetReachedAt = new Date(now);
  if (result.expired) {
    data.status = "EXPIRED";
    data.expiryOutcome = (result.expiryOutcome ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue;
    if (trade.tradeState === "IDEA") {
      // The idea is finished; a real position stays open until the user records the settlement.
      Object.assign(data, {
        activeLockKey: null,
        closedAt: new Date(now),
        outcome: "EXPIRED",
        missedProfitEstimate: result.expiryOutcome?.resolved && result.expiryOutcome.pnlEstimate !== null ? Math.max(0, Math.round((trade.peakPnl - result.expiryOutcome.pnlEstimate) * 100) / 100) : null,
      });
    }
  }
  return data;
}

const INSTRUMENT_CACHE_MS = 5 * 60_000;
const instrumentCache = new Map<string, { meta: InstrumentMeta | null; at: number }>();

/** The instrument master's view of these contracts (cached 5 min). Unknown keys are simply absent. */
async function instrumentMetas(keys: string[], now = Date.now()): Promise<Map<string, InstrumentMeta>> {
  const wanted = [...new Set(keys.filter(Boolean))];
  const missing = wanted.filter((key) => {
    const hit = instrumentCache.get(key);
    return !hit || now - hit.at > INSTRUMENT_CACHE_MS;
  });
  if (missing.length) {
    try {
      const rows = await instrumentRepository.findByInstrumentKeys(missing);
      const byKey = new Map(rows.map((row) => [row.instrumentKey, row]));
      for (const key of missing) {
        const row = byKey.get(key);
        instrumentCache.set(key, {
          at: now,
          meta: row
            ? {
                instrumentKey: key,
                strike: row.strike === null ? null : Number(row.strike),
                optionType: row.optionType ?? null,
                expiry: row.expiry ? new Date(row.expiry.getTime() + 330 * 60_000).toISOString().slice(0, 10) : null,
                lotSize: row.lotSize,
                isActive: row.isActive,
              }
            : null,
        });
      }
    } catch (err) {
      logger.warn({ err }, "Instrument master unavailable - contracts not cross-checked this time");
    }
  }
  const out = new Map<string, InstrumentMeta>();
  for (const key of wanted) {
    const meta = instrumentCache.get(key)?.meta;
    if (meta) out.set(key, meta);
  }
  return out;
}

/**
 * Each entered position's view of its user's whole book today: realised net from today's exits (partial or
 * closed) plus every entered position's open net (last pass's P&L less its charges). One position per user
 * carries the portfolio alert, so a bad day is one alert, not one per trade.
 */
// --- after a close: what to consider next ------------------------------------

export interface NextSetupDto {
  symbol: string;
  strategy: string;
  label: string;
  lean: string;
  /** A one-leg setup (a bought call or put) or a multi-leg strategy. */
  kind: "SINGLE_LEG" | "STRATEGY";
  sameUnderlying: boolean;
  legs: Array<{ action: string; optionType: string; strike: number; expiry: string; bid: number | null; ask: number | null }>;
  modelFit: number;
  confidenceLevel: string | null;
  prediction: { direction: string; directionConfidence: number } | null;
  maxLoss: number | null;
  maxProfit: number | null;
  riskRewardRatio: number | null;
  netEdge: number | null;
  edgePerRisk: number | null;
  worstSpreadPercent: number | null;
  expiry: string | null;
  why: string[];
  uncertainties: string[];
  /** Body for POST /trades/lock. */
  lock: { symbol: string; strategy: string };
  link: string;
}
export type NextSetupsStatus = "SETUPS" | "NONE" | "DAILY_LOSS_LIMIT" | "MARKET_CLOSED" | "ALTERNATIVES_OFF";

/**
 * Once a lock is closed (exited, released, expired): the setups worth considering next, through the same
 * liquidity / risk / reliability / edge checks the monitor uses for alternatives. Nothing is suggested past the
 * daily loss limit, from a radar that is not live, or when alternatives are switched off. Cheap: it reads the
 * last shared radar scan - no new evaluation runs.
 */
export async function nextSetups(userId: string, id: string, now = Date.now()) {
  const trade = await ownTrade(userId, id);
  if (!isFinal(trade)) throw new ConflictError("This trade is still open - its comparison view shows alternatives (STILL_OPEN)");
  const prefs = await prefsForUser(userId);
  const realized = trade.tradeState === "EXITED" ? trade.realizedPnl : null;
  const closedAtLoss = realized !== null && realized < 0;
  const inrText = (x: number) => `₹${Math.round(Math.abs(x)).toLocaleString("en-IN")}`;
  const base = {
    tradeId: trade.id,
    underlyingSymbol: trade.underlyingSymbol,
    closed: { tradeState: trade.tradeState, outcome: trade.outcome, realizedPnl: realized, atLoss: closedAtLoss },
    coolOff: closedAtLoss ? `You closed this at a loss of ${inrText(realized!)}. A new trade is a new decision, not a way to win this one back - size it from your plan, not from the loss.` : null,
    generatedAt: new Date(now).toISOString(),
  };
  const answer = (status: NextSetupsStatus, note: string, setups: NextSetupDto[] = [], notOffered: Array<{ symbol: string; label: string; reason: string }> = []) => ({ ...base, status, note, setups, notOffered });

  if (!prefs.includeAlternatives) return answer("ALTERNATIVES_OFF", "Alternatives are turned off in your alert settings.");

  // Past the daily loss limit nothing new is suggested - realised today plus what is still open.
  const today = istDateKey(new Date(now));
  const [open, closedToday] = await Promise.all([trackedTradeRepository.findOpenByUser(userId), trackedTradeRepository.findClosedSince(startOfIstDay(today), [userId])]);
  const seen = new Set<string>();
  const dayNet = [...open, ...closedToday].filter((row) => !seen.has(row.id) && seen.add(row.id)).reduce((sum, row) => sum + realisedOn(row, today) + (row.tradeState === "ENTERED" ? openNet(row) : 0), 0);
  const dailyLimit = prefs.dailyLossLimit ?? env.risk.dailyMaxLoss;
  if (dailyLimit && dailyLimit > 0 && dayNet <= -dailyLimit) {
    return answer("DAILY_LOSS_LIMIT", `Your daily loss limit of ${inrText(dailyLimit)} is reached (today ${dayNet < 0 ? "-" : ""}${inrText(dayNet)}). No new trades are suggested until the next session.`);
  }

  const summary = radarService.peekRadarSummary();
  if (!summary || !summary.isMarketOpen || (summary.dataStatus ?? "LIVE") !== "LIVE") {
    return answer("MARKET_CLOSED", "The radar is not live right now - new setups are suggested from fresh prices once it runs again.");
  }
  const personal = await radarService.personalizeSummary(summary, userId).catch(() => null);
  const blocked = new Set((personal?.blockedForYou ?? []).map((item) => `${item.underlyingSymbol}|${item.strategy}`));
  const user = await userRepository.findById(userId);
  const closedBucket = sectorBucket(trade.underlyingSymbol);
  const { accepted, rejected } = pickNextSetups(summary.topOpportunities.map((item) => toCandidate(item, blocked)), {
    closedKey: structureKey(trade.underlyingSymbol, trade.strategy, legsOf(trade)),
    closedSymbol: trade.underlyingSymbol.toUpperCase(),
    closedLean: leanOf(trade.strategy),
    closedAtLoss,
    correlated: (symbol) => sectorBucket(symbol) === closedBucket,
    lossLimit: perTradeLossLimit(user?.riskLevel),
    maxAcceptableLoss: prefs.maxAcceptableLoss,
    maxSpreadPercent: prefs.maxSpreadPercent,
  });
  const heldOn = (symbol: string) => open.filter((row) => row.underlyingSymbol.toUpperCase() === symbol).length;
  const setups: NextSetupDto[] = accepted.map((candidate) => {
    const item = summary.topOpportunities.find((row) => structureKey(row.underlyingSymbol, row.strategy, row.legs) === candidate.key)!;
    const held = heldOn(candidate.symbol);
    return {
      symbol: candidate.symbol,
      strategy: candidate.strategy,
      label: candidate.label,
      lean: candidate.lean,
      kind: item.legs.length === 1 ? "SINGLE_LEG" : "STRATEGY",
      sameUnderlying: candidate.sameUnderlying,
      legs: item.legs.map((leg) => ({ action: leg.action, optionType: leg.optionType, strike: leg.strike, expiry: String(leg.expiry).slice(0, 10), bid: leg.bid ?? null, ask: leg.ask ?? null })),
      modelFit: Math.round(candidate.baseScore),
      confidenceLevel: candidate.confidence,
      prediction: item.prediction ? { direction: item.prediction.direction, directionConfidence: item.prediction.directionConfidence } : null,
      maxLoss: item.maxLoss,
      maxProfit: item.maxProfit ?? null,
      riskRewardRatio: item.riskRewardRatio ?? null,
      netEdge: candidate.netEdge,
      edgePerRisk: candidate.edgePerRisk,
      worstSpreadPercent: candidate.worstSpreadPercent === null ? null : Math.round(candidate.worstSpreadPercent * 10) / 10,
      expiry: item.expiry ? String(item.expiry).slice(0, 10) : null,
      why: candidate.why,
      uncertainties: [
        "Scores, edges and probabilities are model estimates from current data - this setup can still lose.",
        held ? `You already hold ${held} open position(s) on ${candidate.symbol} - judge it on the combined exposure.` : "",
        item.heldBack?.length ? `Held back: ${item.heldBack[0]}` : "",
        item.marketEvidence?.eventRisk ? `Event before expiry: ${item.marketEvidence.eventRisk.name}` : "",
      ].filter(Boolean),
      lock: { symbol: candidate.symbol, strategy: candidate.strategy },
      link: `/opportunity/${candidate.symbol}/${candidate.strategy}`,
    };
  });
  const notOffered = rejected.slice(0, 5);
  if (!setups.length) return answer("NONE", `No setup passes every check right now${notOffered.length ? ` (closest: ${notOffered[0].label} on ${notOffered[0].symbol} - ${notOffered[0].reason})` : ""}. Waiting is a valid decision.`, [], notOffered);
  return answer("SETUPS", `${setups.length} setup${setups.length > 1 ? "s" : ""} pass every check now${setups[0].sameUnderlying ? `, starting with ${trade.underlyingSymbol}` : ""}. Each is a new trade with its own plan - lock it to monitor it.`, setups, notOffered);
}

/** Net realised on IST day `today` by this trade's exits. */
const realisedOn = (trade: TrackedTrade, today: string) => exitsOf(trade).filter((exit) => istDateKey(new Date(exit.at)) === today).reduce((sum, exit) => sum + exit.net, 0);
/** Last estimated P&L of the open lots, after their share of the charges. */
const openNet = (trade: TrackedTrade) => {
  if (trade.lastPnl === null) return 0;
  const remaining = Math.max(0, trade.lots - trade.exitedLots);
  const charges = trade.chargesEstimate && trade.lots > 0 ? (trade.chargesEstimate * remaining) / trade.lots : 0;
  return trade.lastPnl - charges;
};
const startOfIstDay = (today: string) => new Date(Date.parse(`${today}T00:00:00+05:30`));

export async function portfolioViews(trades: TrackedTrade[], prefsByUser: Map<string, AlertPrefs>, now: number): Promise<Map<string, PortfolioView>> {
  const entered = trades.filter((trade) => trade.tradeState === "ENTERED");
  const views = new Map<string, PortfolioView>();
  if (entered.length === 0) return views;
  const today = istDateKey(new Date(now));
  const startOfDay = startOfIstDay(today);
  const userIds = [...new Set(entered.map((trade) => trade.userId))];
  const closedToday = await trackedTradeRepository.findClosedSince(startOfDay, userIds);
  const realisedToday = (trade: TrackedTrade) => realisedOn(trade, today);
  for (const userId of userIds) {
    const mine = entered.filter((trade) => trade.userId === userId);
    const prefs = prefsByUser.get(userId) ?? alertPrefsFor(null);
    // The account's live exposure (broker positions) against its limits - unknown exposure breaks nothing.
    const risk = await getRiskContext(userId, now).catch(() => null);
    const realised = [...trades.filter((trade) => trade.userId === userId), ...closedToday.filter((trade) => trade.userId === userId)].reduce((sum, trade) => sum + realisedToday(trade), 0);
    const dayNet = Math.round((realised + mine.reduce((sum, trade) => sum + openNet(trade), 0)) * 100) / 100;
    // The position with the most at stake right now carries the alert.
    const carrier = [...mine].sort((a, b) => Math.abs(openNet(b)) - Math.abs(openNet(a)))[0];
    // Same direction and correlation bucket, counted once per group (not every position against every other).
    const groupOf = new Map(mine.map((trade) => [trade.id, `${leanOf(trade.strategy)}|${sectorBucket(trade.underlyingSymbol)}`]));
    const symbolsIn = new Map<string, Map<string, number>>();
    for (const trade of mine) {
      const symbols = symbolsIn.get(groupOf.get(trade.id)!) ?? new Map<string, number>();
      symbols.set(trade.underlyingSymbol, (symbols.get(trade.underlyingSymbol) ?? 0) + 1);
      symbolsIn.set(groupOf.get(trade.id)!, symbols);
    }
    for (const trade of mine) {
      const lean = leanOf(trade.strategy);
      const correlatedWith =
        lean === "UP" || lean === "DOWN"
          ? [...symbolsIn.get(groupOf.get(trade.id)!)!].filter(([symbol, n]) => n > (symbol === trade.underlyingSymbol ? 1 : 0)).map(([symbol]) => symbol)
          : [];
      views.set(trade.id, { dayNet, lossLimit: prefs.dailyLossLimit ?? env.risk.dailyMaxLoss, profitGoal: prefs.dailyProfitGoal, alertHere: trade.id === carrier.id, correlatedWith, exposureBreaches: exposureBreaches(risk, trade.underlyingSymbol) });
    }
  }
  return views;
}

/** Trades evaluated at once in a pass - each holds one database transaction at a time. */
const MONITOR_CONCURRENCY = 8;
/** One delivery chain per user: alerts go out as soon as they are stored, in order, never two sends at once to the same chat. */
const channelChains = new Map<string, Promise<void>>();
function queueChannels(alerts: TradeAlert[], prefsByUser: Map<string, AlertPrefs>): void {
  const userId = alerts[0].userId;
  const prefs = prefsByUser.get(userId);
  if (!prefs?.channels?.telegramChatId && !prefs?.channels?.webhookUrl) return;
  const chain = (channelChains.get(userId) ?? Promise.resolve())
    .then(() => deliverToChannels(alerts, prefsByUser))
    .catch((err) => logger.warn({ err }, "External alert delivery failed"));
  channelChains.set(userId, chain);
  void chain.then(() => {
    if (channelChains.get(userId) === chain) channelChains.delete(userId);
  });
}

/** Each user's new alerts to their external channels; every outcome (sent / failed, attempts, delay) is recorded on the trade's history. */
async function deliverToChannels(created: TradeAlert[], prefsByUser: Map<string, AlertPrefs>): Promise<void> {
  const byUser = new Map<string, TradeAlert[]>();
  for (const alert of created) byUser.set(alert.userId, [...(byUser.get(alert.userId) ?? []), alert]);
  for (const [userId, alerts] of byUser) {
    const prefs = prefsByUser.get(userId);
    if (!prefs?.channels?.telegramChatId && !prefs?.channels?.webhookUrl) continue;
    // Only what notifies leaves the app - a watchlist setup's routine reads stay on its timeline.
    const dtos = alerts.map((alert) => toAlertDto(alert)).filter((dto) => dto.notify);
    if (dtos.length === 0) continue;
    const results = await deliverExternally(dtos, prefs.channels, tradeAlertService.channelDeps());
    const tradeOf = new Map(alerts.map((alert) => [alert.id, alert.trackedTradeId]));
    await trackedTradeRepository.addEvents(
      results.map((r) => ({ trackedTradeId: tradeOf.get(r.alertId)!, userId, kind: "ALERT_DELIVERY", toStatus: r.status, data: r as unknown as Prisma.InputJsonValue }))
    );
    for (const r of results.filter((x) => x.status === "FAILED")) logger.warn({ userId, ...r }, "External alert channel failed after retries");
  }
}

/**
 * One shared pass over every active lock. Quotes come from the in-memory
 * tick cache the feed already maintains (one subscription per instrument,
 * whatever the number of users), the radar view from the last shared scan.
 * Restart-safe: all state is in the rows; overlapping passes are skipped.
 */
/**
 * `only`: a fast-lane pass (Scalper / Intraday trades on their own ticks) - just those trades, with the portfolio
 * view and events of the last full pass; both are per-account and slow-moving, and rebuilding them (a broker risk
 * call per user) every second would be the cost the fast lane exists to avoid.
 */
export function monitorOpenTrades(now = Date.now(), only?: ReadonlySet<string>): Promise<number> {
  return trackJob(only ? "trade-monitor:fast-lane" : "trade-monitor", () => monitorOpenTradesUntracked(now, only));
}

async function monitorOpenTradesUntracked(now = Date.now(), only?: ReadonlySet<string>): Promise<number> {
  if (!isSchemaCurrent() || passRunning) return 0;
  passRunning = true;
  const started = Date.now();
  let alertsCreated = 0;
  try {
    const trades = only ? await trackedTradeRepository.findMonitorableByIds([...only]) : await trackedTradeRepository.findMonitorable();
    if (trades.length === 0) return 0;
    const marketOpen = isIndianMarketOpen(new Date(now));
    const feedConnected = marketService.getFeedHealthSnapshot(now).connected;
    const summary = radarService.peekRadarSummary();
    const users = new Map((await userRepository.findByIds([...new Set(trades.map((trade) => trade.userId))])).map((user) => [user.id, user]));
    const prefsByUser = new Map([...users.values()].map((user) => [user.id, alertPrefsFor(user.riskLevel, (user.tradeAlertPrefs as Partial<AlertPrefs> | null) ?? null)]));
    // Scheduled events, once per pass - from a week back, so "the event has passed" is still seen.
    const expiries = trades.map((trade) => Date.parse(`${String(trade.expiry).slice(0, 10)}T10:00:00.000Z`)).filter(Number.isFinite);
    const allEvents =
      only && lastFullPass
        ? lastFullPass.events
        : await marketEventRepository.findOverlapping(new Date(now - 7 * 86_400_000), new Date(expiries.length ? Math.max(...expiries) : now + 60 * 86_400_000)).catch(() => []);
    const eventsFor = (symbol: string): MonitorEvent[] => allEvents.filter((event) => eventAffects(event, symbol)).map((event) => ({ name: event.name, riskLevel: event.riskLevel, startAt: event.startDate.getTime(), endAt: event.endDate.getTime() }));
    const contracts = await instrumentMetas(trades.flatMap((trade) => legsOf(trade).map((leg) => leg.instrumentKey)), now);
    const books =
      only && lastFullPass
        ? lastFullPass.books
        : await portfolioViews(trades, prefsByUser, now).catch((err) => {
            logger.warn({ err }, "Portfolio view unavailable this pass - portfolio rules skipped");
            return new Map<string, PortfolioView>();
          });
    if (!only) lastFullPass = { events: allEvents, books };
    // Open positions' legs stay streamed: a full pass holds exactly these (closed ones become evictable again).
    const legKeys = [...new Set(trades.flatMap((trade) => legsOf(trade).map((leg) => leg.instrumentKey)).filter(Boolean))];
    if (only) marketService.ensureSubscribed(legKeys);
    else marketService.holdSubscribed(legKeys, { replace: true });

    const created: TradeAlert[] = [];
    const deliveries: Array<Promise<void>> = [];
    const passStart = now;
    const evaluate = async (trade: TrackedTrade): Promise<void> => {
      // Each trade is judged at the moment it's valued, not when the pass began: its quotes are read live just below,
      // and a pass on a busy server (yielding between trades) can run for tens of seconds. Against the pass's start,
      // every fresh quote stamped more than 5 s later read as "invalid" - all legs and the spot at once - and positions
      // flipped to "live prices are stale or incomplete" while prices were streaming normally.
      const now = passStart + (Date.now() - started);
      try {
        const user = users.get(trade.userId);
        const prefs = alertPrefsFor(user?.riskLevel, (user?.tradeAlertPrefs as Partial<AlertPrefs> | null) ?? null);
        const legs = legsOf(trade);
        const quotes = legs.map((leg) => quoteFor(leg.instrumentKey));
        const radar = radarViewFor(trade, summary, { lossLimit: perTradeLossLimit(user?.riskLevel), prefs });
        // The prediction engine's newest read for this underlying (radar scans refresh it every few seconds).
        const prediction = getLatestPrediction(trade.underlyingSymbol, PREDICTION_MAX_AGE_MS, now);
        // When the trader plans to be out (their holding-horizon exit): the EVENT_AHEAD rule uses it so a
        // short-hold trader isn't warned about an event they'll be flat before. Same horizon the entry engine uses.
        const firstExpiry = firstExpiryOf(legs);
        const holdExitAt =
          user?.traderType && firstExpiry !== null ? holdingHorizon(user.traderType, trade.strategy as StrategyType, firstExpiry, now)?.exitAt ?? null : null;
        const ctx: MonitorContext = { now, marketOpen, feedConnected, quotes, spot: spotFor(trade.underlyingSymbol), marketState: getLastMarketState(trade.underlyingSymbol, 10 * 60_000, now), radar, prefs, prediction, events: eventsFor(trade.underlyingSymbol), holdExitAt, portfolio: books.get(trade.id) ?? null, contractIssues: contractDriftIssues(legs, contracts, now) };
        const result = evaluateLockedTrade(toLockedInput(trade), ctx);
        const stored = storedEvaluation(result, quotes, radar, marketOpen, now, prediction);
        const data = monitorUpdate(trade, result, stored, now);

        const events: Array<Omit<Prisma.TradeEventUncheckedCreateInput, "trackedTradeId">> = [];
        const previousVersion = (trade.lastEvaluation as unknown as StoredEvaluation | null)?.rulesetVersion ?? snapshotOf(trade)?.rulesetVersion ?? null;
        if (previousVersion !== RULESET_VERSION) {
          events.push({ userId: trade.userId, kind: "RULESET_COMPATIBILITY", data: {
            from: previousVersion, to: RULESET_VERSION,
            policy: "Original legs, entry, expiry, target, stop and snapshot are preserved. Protection fixes apply to data validation, radar isolation, critical alert delivery and routine-alert pause behavior. Noncritical regime changes require confirmation and request review rather than invalidating the saved thesis. The card's return from WEAKENING to MONITORING / IMPROVING now waits out a short dwell; exit, risk and target rules are unchanged.",
          }, createdAt: new Date(now) });
        }
        const pnl = result.reliable ? result.valuation.pnl : null;
        // Audit trail: every change in the engine's read of this underlying while the lock is live.
        const previousPrediction = ((trade.lastEvaluation as unknown as StoredEvaluation | null)?.prediction ?? null);
        if (prediction && previousPrediction && (previousPrediction.direction !== prediction.direction || Math.abs(previousPrediction.directionConfidence - prediction.directionConfidence) >= 15)) {
          events.push({ userId: trade.userId, kind: "PREDICTION_CHANGE", fromStatus: previousPrediction.direction, toStatus: prediction.direction, spot: result.spot, data: { from: previousPrediction, to: stored.prediction } as unknown as Prisma.InputJsonValue, createdAt: new Date(now) });
        }
        if (result.recommendation && result.recommendation.action !== trade.recommendation) {
          events.push({ userId: trade.userId, kind: "RECOMMENDATION_CHANGE", fromStatus: trade.recommendation, toStatus: result.recommendation.action, pnl, spot: result.spot, data: { whatChanged: result.recommendation.whatChanged } as unknown as Prisma.InputJsonValue, createdAt: new Date(now) });
        }
        if (result.monitorStatus !== trade.monitorStatus) {
          events.push({ userId: trade.userId, kind: result.expired ? "EXPIRED" : "STATUS_CHANGE", fromStatus: trade.monitorStatus, toStatus: result.monitorStatus, pnl, strategyValue: result.valuation.valuePerUnit, spot: result.spot, data: { reasons: result.reasons, expiryOutcome: result.expiryOutcome } as unknown as Prisma.InputJsonValue, createdAt: new Date(now) });
        }
        if (marketOpen && !result.expired && now - (lastSampleAt.get(trade.id) ?? 0) >= env.lockedTrades.sampleIntervalMs) {
          lastSampleAt.set(trade.id, now);
          events.push({ userId: trade.userId, kind: "SAMPLE", pnl, strategyValue: result.reliable ? result.valuation.valuePerUnit : null, spot: result.spot, data: { pnlMid: result.valuation.pnlMid, stale: result.dataStale, reliable: result.reliable } as unknown as Prisma.InputJsonValue, createdAt: new Date(now) });
        }
        const alertRows: Prisma.TradeAlertUncheckedCreateInput[] = result.alerts.map((alert) => ({
          id: alert.id,
          userId: trade.userId,
          trackedTradeId: trade.id,
          rule: alert.rule,
          severity: alert.severity,
          underlyingSymbol: trade.underlyingSymbol,
          strategy: trade.strategy,
          title: alert.title,
          message: alert.message,
          previousState: alert.previousState,
          newState: alert.newState,
          reasons: alert.reasons as unknown as Prisma.InputJsonValue,
          values: alert.values as unknown as Prisma.InputJsonValue,
          strategyValue: result.reliable ? result.valuation.valuePerUnit : null,
          pnl,
          pnlKind: result.pnlKind,
          dataTimestamp: result.valuation.oldestQuoteAt !== null ? new Date(result.valuation.oldestQuoteAt) : null,
          suggestedAction: alert.suggestedAction,
          recommendation: alert.recommendation,
          createdAt: new Date(now),
        }));
        if (!data && events.length === 0 && alertRows.length === 0 && result.resolvedRules.length === 0) return;
        const fresh = await trackedTradeRepository.applyMonitorResult(trade.id, data ?? {}, events, alertRows, result.resolvedRules, new Date(now), trade.updatedAt);
        for (const alert of fresh) logger.info({ tradeId: trade.id, userId: trade.userId, alertId: alert.id, rule: alert.rule, severity: alert.severity, recommendation: alert.recommendation }, "Locked trade alert raised");
        if (result.resolvedRules.length) logger.debug({ tradeId: trade.id, rules: result.resolvedRules }, "Locked trade alert conditions cleared");
        if (!fresh.length) return;
        created.push(...fresh);
        // Pushed the moment it is stored - an alert never waits for the rest of the pass.
        deliveries.push(tradeAlertService.deliver(fresh, new Date(now)));
        queueChannels(fresh, prefsByUser);
      } catch (error) {
        health.failures++;
        logger.warn({ error, tradeId: trade.id }, "Locked trade evaluation failed");
      }
    };
    // A few trades at a time: each one's database write no longer waits behind every trade before it.
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < trades.length) {
        // Claimed before yielding - another worker may take the next one meanwhile.
        const trade = trades[nextIndex++];
        // An unchanged trade is evaluated without any I/O - without this, a run of them would hold the event loop
        // (no feed frames read, no request or websocket ping answered) until the whole pass ends.
        await yieldToEventLoop();
        await evaluate(trade);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MONITOR_CONCURRENCY, trades.length) }, worker));
    // After the evaluations, so no alert waits on it.
    if (!only) refreshFastLane(trades, users);
    await Promise.all(deliveries);
    alertsCreated = created.length;
    return trades.length;
  } finally {
    const durationMs = Date.now() - started;
    Object.assign(health, { lastPassAt: new Date(now).toISOString(), durationMs, alertsCreated });
    if (durationMs > env.lockedTrades.monitorIntervalMs) logger.warn({ durationMs }, "Locked trade monitor pass took longer than its interval");
    passRunning = false;
  }
}

let timer: NodeJS.Timeout | null = null;
let unsubscribeScan: (() => void) | null = null;
let lastTriggeredAt = 0;

/**
 * Fast lane: the trading-style table monitors a Scalper in real time and an Intraday trader every 1-5 seconds,
 * while the regular pass runs after each radar scan (5 s apart at best) with a 15 s fallback - too slow for a
 * ten-minute scalp. Their trades are re-evaluated on their own legs' and underlying's ticks, at most this often.
 * Rebuilt from every full pass (who is a Scalper / Intraday trader, which instruments their trades use).
 */
const FAST_LANE_MS: Partial<Record<TraderType, number>> = { SCALPER: 1_000, INTRADAY_TRADER: 3_000 };
/** Ticks for several fast trades arriving together are evaluated in one pass. */
const FAST_BATCH_MS = 200;
let lastFullPass: { events: Awaited<ReturnType<typeof marketEventRepository.findOverlapping>>; books: Map<string, PortfolioView> } | null = null;
const fastEvery = new Map<string, number>();
const fastByKey = new Map<string, Set<string>>();
const lastFastAt = new Map<string, number>();
const fastPending = new Set<string>();
let fastTimer: NodeJS.Timeout | null = null;
let unsubscribeTicks: (() => void) | null = null;

function refreshFastLane(trades: TrackedTrade[], users: Map<string, { traderType?: TraderType | null }>): void {
  fastEvery.clear();
  fastByKey.clear();
  for (const trade of trades) {
    const traderType = users.get(trade.userId)?.traderType;
    const everyMs = traderType ? FAST_LANE_MS[traderType] : undefined;
    if (!everyMs) continue;
    fastEvery.set(trade.id, everyMs);
    const keys = [...legsOf(trade).map((leg) => leg.instrumentKey), keyForUnderlyingSymbol(trade.underlyingSymbol)].filter((key): key is string => Boolean(key));
    for (const key of keys) fastByKey.set(key, (fastByKey.get(key) ?? new Set()).add(trade.id));
  }
}

/** A tick on an instrument a fast trade uses: queue the trades due for another look. */
export function onFastLaneTick(instrumentKey: string, now = Date.now()): void {
  const ids = fastByKey.get(instrumentKey);
  if (!ids) return;
  for (const id of ids) if (now - (lastFastAt.get(id) ?? 0) >= (fastEvery.get(id) ?? Infinity)) fastPending.add(id);
  if (fastPending.size > 0 && !fastTimer) fastTimer = setTimeout(() => void runFastPass(), FAST_BATCH_MS);
}

async function runFastPass(): Promise<void> {
  fastTimer = null;
  // A full pass is running - it covers these trades too; whatever is still due is retried on the next tick.
  if (passRunning || fastPending.size === 0) {
    fastPending.clear();
    return;
  }
  const now = Date.now();
  const ids = new Set(fastPending);
  fastPending.clear();
  for (const id of ids) lastFastAt.set(id, now);
  await monitorOpenTrades(now, ids).catch((error) => logger.warn({ error }, "Fast-lane trade monitor pass failed"));
}
/** After a radar scan, never more often than this - the scan runs every few seconds. */
const MIN_EVENT_GAP_MS = 5_000;

/** A pass triggered by fresh radar/prediction output - skipped if one ran very recently or is running. */
export function requestMonitorPass(now = Date.now()): void {
  if (passRunning || now - lastTriggeredAt < MIN_EVENT_GAP_MS) return;
  lastTriggeredAt = now;
  void monitorOpenTrades().catch((error) => logger.warn({ error }, "Event-triggered trade monitor pass failed"));
}

/**
 * Idempotent - a second call never starts a second loop. Locks are
 * re-evaluated as soon as the radar publishes a new scan (new prices and
 * predictions), with the interval as a fallback when no scans arrive.
 */
export function startTradeMonitor(intervalMs = env.lockedTrades.monitorIntervalMs): void {
  if (timer) return;
  timer = setInterval(() => void monitorOpenTrades().catch((error) => logger.warn({ error }, "Trade monitor pass failed")), intervalMs);
  unsubscribeScan = radarService.onRadarSummary(() => requestMonitorPass());
  unsubscribeTicks = marketService.onTick((tick) => onFastLaneTick(tick.instrumentKey));
  void monitorOpenTrades().catch((error) => logger.warn({ error }, "Initial trade monitor pass failed"));
}
export function stopTradeMonitor(): void {
  if (timer) clearInterval(timer);
  timer = null;
  unsubscribeScan?.();
  unsubscribeScan = null;
  unsubscribeTicks?.();
  unsubscribeTicks = null;
  if (fastTimer) clearTimeout(fastTimer);
  fastTimer = null;
}

/** Test hook. */
export function resetTradeMonitorState(): void {
  passRunning = false;
  instrumentCache.clear();
  lastTriggeredAt = 0;
  lastSampleAt.clear();
  compareCache.clear();
  brokerCloseQuotes.clear();
  lastFullPass = null;
  fastEvery.clear();
  fastByKey.clear();
  lastFastAt.clear();
  fastPending.clear();
  if (fastTimer) clearTimeout(fastTimer);
  fastTimer = null;
}

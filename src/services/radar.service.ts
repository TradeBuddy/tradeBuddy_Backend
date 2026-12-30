import { activeWorldShock, shockText, type WorldShock } from "./worldNews.service.js";
import { statusCutoffs } from "./optionsScoreMode.js";
import { trackJob } from "../utils/stallWatch.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { OpportunityStatus } from "@prisma/client";
import { env } from "../config/env.js";
import * as radarSelectionService from "./radarSelection.service.js";
import { logger } from "../utils/logger.js";
import { isIndianMarketOpen } from "../utils/marketHours.js";
import type {
  OpportunityLifecycleStatus,
  RadarAlertDto,
  RadarSummaryDto,
  RankedOpportunityDto,
} from "../models/radar.model.js";
import type { OpportunityResponseDto, ScoreBreakdownDto, ScoredOpportunityDto, StrategyType } from "../models/strategy.model.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketRegimeService from "./marketRegime.service.js";
import * as strategyService from "./strategy.service.js";
import { asAutoPilotUser } from "./strategy.service.js";
import * as strategyConfigService from "./strategyConfig.service.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import * as userRepository from "../repositories/user.repository.js";
import * as radarAlertRepository from "../repositories/radarAlert.repository.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import * as changeLogRepository from "../repositories/predictionChangeLog.repository.js";
import { lifecycleToState, type RecommendationState } from "./reasonCodes.js";
import { recordIv } from "./ivHistory.service.js";
import { chooseSymbolLead, compareOpportunities, type SymbolLead } from "./opportunityRanking.js";
import { isSchemaCurrent } from "./schemaState.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import { STRATEGY_CATALOG, STRATEGY_LABELS, strategyBias } from "./strategyCatalog.js";
import { assignClusters, selectBestAdvice } from "./advice.service.js";
import { applyBestFit } from "./strategyPlaybook.js";
import { optionTodayKey, optionTodayLegs, resetToday } from "./todayGate.js";
import { recordReady } from "./todaySignals.js";
import { decayThreshold, edgeGateBlocks, isResearchOnlyStrategy } from "./signalQuality.js";
import { getProvenStrategies, horizonForTraderType, scopeOf, type ProvenStrategies } from "./strategyEvidence.service.js";
import { evaluateSafeMode, getSafeModePolicy } from "./safeMode.service.js";
import * as modelHealthService from "./modelHealth.service.js";
import * as marketService from "./market.service.js";
import * as portfolioRiskService from "./portfolioRisk.service.js";
import { perTradeLossLimit } from "./strategyGates.js";
import { needsOwnScan, splitForUser } from "./radarPersonalize.js";
import type { PredictionDto } from "../models/prediction.model.js";
import { confirmRadarReady, type ReadyWindow } from "./radarReadiness.js";
import { readyQuotesCheck } from "./readinessPolicy.js";
import { applyTimeframeSignals, timeframeFitsAt } from "./timeframeSignal.service.js";
import { applyHoldingOutlook, rankForShortHold, splitByHoldEdge, splitByHolding } from "./holdingOutlook.js";
import { structureKeyFor, type Incumbents } from "./opportunityRanking.js";
import { NotFoundError } from "../utils/errors.js";

let lastTickCounters = { accepted: 0, rejected: 0 };

/**
 * Data health over the last minute of shared scans, not one scan. A single scan that catches the feed mid-hiccup
 * (most underlyings briefly past the stale cut-off) used to switch safe mode on at once - and, recurring every
 * minute or two, kept resetting its 10-minute recovery, so nothing could turn Ready all day. A real outage
 * (stale for tens of seconds) still lifts the average past the threshold within the window.
 */
export const DEGRADED_WINDOW_MS = 60_000;
const degradedHistory: Array<{ at: number; degraded: number; scanned: number }> = [];
export function recordDegradedScan(now: number, degraded: number, scanned: number): number | null {
  if (scanned > 0) degradedHistory.push({ at: now, degraded, scanned });
  while (degradedHistory.length && now - degradedHistory[0].at > DEGRADED_WINDOW_MS) degradedHistory.shift();
  // Not enough history to judge yet (just started - e.g. right after a deploy, while the feed warms up): no verdict,
  // instead of switching safe mode on for its 10-minute recovery off a few cold scans. Disconnects are judged separately.
  if (degradedHistory.length === 0 || now - degradedHistory[0].at < DEGRADED_WARMUP_MS) return null;
  const totals = degradedHistory.reduce((sum, row) => ({ degraded: sum.degraded + row.degraded, scanned: sum.scanned + row.scanned }), { degraded: 0, scanned: 0 });
  return totals.scanned > 0 ? totals.degraded / totals.scanned : null;
}
/** How much scan history the data-health verdict needs before it counts. */
export const DEGRADED_WARMUP_MS = 30_000;
/** Test hook. */
export function resetDegradedHistory(): void {
  degradedHistory.length = 0;
}



interface PreviousOppState {
  readyWindow?: ReadyWindow | null;
  /** A structure beating this one, waiting to hold its lead long enough to replace it. */
  challenger?: { structureKey: string; since: number } | null;
  /** The state shown for it on the radar (displayedState) - shared with the setup page. */
  shownState?: RecommendationState;
  /** The grade shown on the radar row - shared with the setup page and the lock warning. */
  shownGrade?: ScoredOpportunityDto["grade"] | null;
  symbol: string;
  strategy: StrategyType;
  status: OpportunityLifecycleStatus;
  score: number;
  scoreBreakdown: ScoreBreakdownDto;
  lastUpdated: number;
  expiry: string | null;
  /** Expiry + every leg's action/type/strike - a change means the old strikes are no longer the recommendation. */
  structureKey: string;
  version: number;
  /** The persisted OpportunitySnapshot row for this version (null until it first reaches WATCH, or while a write is retried). */
  snapshotId: string | null;
  snapshotWriteInFlight: boolean;
  lastPersistedValidationAt: number;
  lastScoreAlertAt: number;
  /** Spot levels that invalidate this version (enforced even if the same strikes are re-selected). */
  invalidationLevels: { below: number | null; above: number | null } | null;
  /** Spot and 1-sigma expected move when this VERSION was created - the reference for opportunity decay. */
  spotAtVersion: number;
  expectedMoveAtVersion: number | null;
  /** Latest spot / regime seen, for "what changed" records. */
  spot: number;
  regimeCondition: string;
  /** When this version (these strikes) first appeared, and when it entered its current status (epoch ms). */
  versionSince: number;
  statusSince: number;
}

/**
 * Share of the version's expected move already travelled in its direction at which it's DECAYING (Part 16). B4
 * (signalQuality): earlier than the original 0.7 - SQ_DECAY_THRESHOLD, default 0.5; SQ_EARLY_DECAY_ENABLED=false = 0.7.
 */
export const DECAY_THRESHOLD = decayThreshold();

/** Keep minor watch/score fluctuations in history; notify when an actionable setup or its risk changes. */
export function shouldAlertStateChange(previous: OpportunityLifecycleStatus, next: OpportunityLifecycleStatus, scoreDelta: number): boolean {
  if (previous === next) return false;
  if (["INVALIDATED", "EXPIRED", "PAUSED", "DECAYING"].includes(next)) return true;
  if (previous === "READY" || next === "READY") return true;
  return next === "WEAKENING" && Math.abs(scoreDelta) >= 12;
}

/**
 * Opportunity decay: a directional setup whose underlying has already
 * travelled most of the expected move since the version was created. The
 * direction may still be right, but the remaining edge is small.
 */
export function decayFraction(lean: string, spot: number, spotAtVersion: number, expectedMove: number | null): number | null {
  if (!expectedMove || expectedMove <= 0 || (lean !== "UP" && lean !== "DOWN")) return null;
  const travelled = (spot - spotAtVersion) / expectedMove;
  return Math.round((lean === "UP" ? travelled : -travelled) * 1000) / 1000;
}

// Lifecycle writes for one prediction run strictly in order (a status write
// can never land after a later invalidation) - Part 45.
const writeQueues = new Map<string, Promise<unknown>>();
function enqueueWrite(key: string, write: () => Promise<unknown>): void {
  if (!isSchemaCurrent()) return;
  const next = (writeQueues.get(key) ?? Promise.resolve())
    .then(write)
    .catch((err) => logger.warn({ err, key }, "Ordered prediction write failed"));
  writeQueues.set(key, next);
  void next.finally(() => {
    if (writeQueues.get(key) === next) writeQueues.delete(key);
  });
}

/** Test hook: wait for every queued lifecycle write. */
export async function flushLifecycleWrites(): Promise<void> {
  await Promise.all([...writeQueues.values()]);
}

function logChange(state: Pick<PreviousOppState, "symbol" | "strategy" | "version">, entry: { from: string | null; to: string; trigger: string; reasons: string[]; changes: Record<string, unknown>; before: number | null; after: number | null }): void {
  const predictionKey = predictionKeyFor(state.symbol, state.strategy);
  enqueueWrite(predictionKey, () =>
    changeLogRepository.create({
      predictionKey,
      version: state.version,
      underlyingSymbol: state.symbol,
      strategy: state.strategy,
      fromStatus: entry.from,
      toStatus: entry.to,
      trigger: entry.trigger,
      reasons: entry.reasons,
      changes: entry.changes,
      confidenceBefore: entry.before,
      confidenceAfter: entry.after,
    })
  );
}

/** Newest evaluation applied per symbol - an older in-flight result never overwrites a newer one (Part 45). */
const lastAppliedEvaluation = new Map<string, number>();

/** Hysteresis band (points) - a score must clear a threshold by this much to cross it again, so a score hovering at 80 doesn't flap READY/WATCH every scan. */
export const STATUS_HYSTERESIS_POINTS = 5;
const VALIDATION_HEARTBEAT_MS = 60_000;
const SCORE_ALERT_MIN_INTERVAL_MS = 60_000;

/**
 * How long a tracked setup may be missing from scans before it is invalidated. A setup that misses one scan (a gate
 * fails for a minute, the symbol's best structure swaps briefly) used to be invalidated at once and come back next
 * scan as a new prediction - a fresh READY alert each time (one setup was announced ~45 times in 2 hours). Within
 * this grace it keeps its state, version and "Ready since", so its return is not news. Expiry, a stock-wide no-trade
 * reason (data not live, risk limits...) and a regime change are not delayed.
 */
export const MISSING_SCAN_GRACE_MS = 10 * 60_000;
/** Per state map (shared scan, each personalized view): when each tracked setup was first missing from a scan. */
const missingSinceByMap = new WeakMap<Map<string, PreviousOppState>, Map<string, number>>();

/**
 * Next lifecycle status from the new score and the previous status, with
 * hysteresis: once READY/WATCH, a setup keeps that status until its score
 * falls a full band below the threshold. `readyAllowed` = false (data quality
 * below the READY bar, risk check unavailable, Greeks unknown) always wins -
 * hysteresis never keeps an unverifiable setup READY. A READY setup that
 * drops back degrades to WEAKENING, not straight to WATCH.
 */
export function nextLifecycleStatus(
  score: number,
  previous: OpportunityLifecycleStatus | undefined,
  readyAllowed: boolean,
  readyCutoff = 80,
  watchCutoff = 65
): OpportunityLifecycleStatus {
  const band = STATUS_HYSTERESIS_POINTS;
  const readyThreshold = previous === "READY" ? readyCutoff - band : readyCutoff;
  if (readyAllowed && score >= readyThreshold) return "READY";

  const watchThreshold = previous && previous !== "EMERGING" ? watchCutoff - band : watchCutoff;
  if (score < watchThreshold) return "EMERGING";
  if ((previous === "READY" || previous === "WEAKENING") && score < readyCutoff - band) return "WEAKENING";
  return "WATCH";
}

/**
 * The state a setup is shown with: the radar's own confirmed lifecycle decides. A confirmed READY shows as QUALIFIED
 * (the caller passes WATCH while the score is under the cut-off, even though the hysteresis band keeps the tracked
 * status READY), and a status that isn't READY never shows as QUALIFIED - so the label always matches
 * "Ready for N min" and the "Ready only" filter. The engine's finer reads (e.g. WAIT_CONFIRMATION) are kept
 * where they don't contradict.
 */
export function displayedState(status: OpportunityLifecycleStatus, engineState: RecommendationState | undefined, confirmingReady: boolean): RecommendationState {
  if (confirmingReady) return "WAIT_CONFIRMATION";
  if (status === "READY") return "QUALIFIED";
  if ((status === "WATCH" || status === "EMERGING") && engineState && engineState !== "QUALIFIED") return engineState;
  return lifecycleToState(status);
}

export { structureKeyFor };

// Every other evaluation (setup page, live detail, locks) sees what this radar shows.
strategyService.setRadarViewProvider((symbol, userId) => incumbentsFor(symbol, userId));

/** What is on screen per strategy for this symbol (live versions only), so a re-evaluation keeps near-tied strikes. */
function incumbentsIn(states: Map<string, PreviousOppState>, symbol: string): Incumbents {
  const incumbents: Incumbents = {};
  for (const state of states.values()) {
    if (state.symbol !== symbol || state.status === "INVALIDATED" || state.status === "EXPIRED") continue;
    incumbents[state.strategy] = { structureKey: state.structureKey, since: state.versionSince, challenger: state.challenger ?? null, shownState: state.shownState ?? null, shownGrade: state.shownGrade ?? null };
  }
  return incumbents;
}

/** The radar's current structures for a symbol, as this user sees them - a lock re-evaluates with the same preference. */
/** The per-user lifecycle / cache key: auto-pilot's own scan is kept apart from the user's radar page. */
export function personalStateKey(userId: string, autoPilot?: boolean): string {
  return autoPilot ? `${userId}|autopilot` : userId;
}

export function incumbentsFor(symbol: string, userId?: string, autoPilot?: boolean): Incumbents {
  const own = userId ? personalizedPreviousStates.get(personalStateKey(userId, autoPilot)) : undefined;
  const fromOwn = own ? incumbentsIn(own, symbol.toUpperCase()) : {};
  return Object.keys(fromOwn).length ? fromOwn : incumbentsIn(previousStates, symbol.toUpperCase());
}

function predictionKeyFor(symbol: string, strategy: StrategyType): string {
  return `${symbol}|${strategy}`;
}

// §23: human labels for scoreBreakdown's keys, so a SCORE_CHANGE alert can
// name which factor actually moved ("...because liquidity weakened") instead
// of only reporting the net point swing.
const SCORE_FACTOR_LABELS: Record<keyof ScoreBreakdownDto, string> = {
  regimeClarity: "market regime clarity",
  liquidity: "liquidity",
  ivPositioning: "IV positioning",
  vixAdjustment: "India VIX",
  expirySweetSpot: "time to expiry",
  riskRewardScore: "risk/reward",
  eventRiskPenalty: "event risk",
  riskLevelAdjustment: "risk-profile fit",
  oiStructure: "OI structure",
  trendStrength: "trend strength",
  supportResistance: "support/resistance",
  multiTimeframeAlignment: "multi-timeframe alignment",
  historicalPerformance: "historical performance",
  greeksAlignment: "Greeks alignment",
  dataQualityAdjustment: "data quality",
  predictionAlignment: "prediction alignment",
};

/**
 * The single scoreBreakdown factor that moved the most between two score
 * snapshots, as a human phrase - "liquidity weakened"/"IV positioning
 * improved" - or null when there's nothing to compare (e.g. the previous
 * snapshot predates a factor that was added later).
 */
function describeScoreDriftReason(previous: ScoreBreakdownDto, current: ScoreBreakdownDto): string | null {
  let biggestKey: keyof ScoreBreakdownDto | null = null;
  let biggestDelta = 0;

  for (const key of Object.keys(SCORE_FACTOR_LABELS) as Array<keyof ScoreBreakdownDto>) {
    const prevValue = previous[key];
    const currValue = current[key];
    if (prevValue === undefined || currValue === undefined) continue;

    const delta = currValue - prevValue;
    if (Math.abs(delta) > Math.abs(biggestDelta)) {
      biggestDelta = delta;
      biggestKey = key;
    }
  }

  if (!biggestKey || Math.abs(biggestDelta) < 1) {
    return null;
  }

  return `${SCORE_FACTOR_LABELS[biggestKey]} ${biggestDelta > 0 ? "improved" : "weakened"}`;
}

// In-memory radar cache and state tracking
let latestRadarSummary: RadarSummaryDto | null = null;
const previousStates = new Map<string, PreviousOppState>();
let scanTimer: NodeJS.Timeout | null = null;
let isScanning = false;
/** Start time of the full scan behind `latestRadarSummary` - triggered single-symbol merges don't advance it. */
let appliedFullScanStartedAt = 0;

/** A scan that hasn't settled by now is reported (clients told the summary is stale) - it keeps the scanner lock. */
export const SCAN_TIMEOUT_MS = 20_000;
/**
 * Only a scan still unsettled after this long releases the scanner lock, so one hung query can't freeze the radar for
 * good. A merely slow scan keeps the lock: starting the next one beside it would stack scans on an already busy server
 * (each slower than the last) - what froze production.
 */
export const SCAN_HARD_RELEASE_MS = 120_000;
/**
 * A cached summary whose last full scan started longer ago than this is
 * served as STALE, never LIVE. It must cover one scan interval plus a slow-but-healthy scan (up to SCAN_TIMEOUT_MS):
 * the next scan starts an interval after the last one and the summary only advances when it finishes. Fixed at 30 s,
 * a 30 s interval (RADAR_SCAN_INTERVAL_MS) left every summary STALE for the length of each scan - the Radar showed
 * "waiting for the next signal" and no setups for a third of the time. Per-symbol price freshness is enforced inside
 * every scan regardless (marketRegime's data-quality gate).
 */
export const SUMMARY_MAX_AGE_MS = Math.max(30_000, env.market.radarScanIntervalMs + SCAN_TIMEOUT_MS + 5_000);
/** Personalized summaries are recomputed at most once per scan interval per user. */
const PERSONALIZED_SUMMARY_TTL_MS = 3_000;
/**
 * A live list built from the user's own scan (needsLongerExpiry) is refreshed at most this often - those trader
 * types review every 5 minutes or slower (trading-style table), and a full scan per user per tick would be costly.
 */
const OWN_SCAN_LIST_TTL_MS = 60_000;
const MAX_PERSONALIZED_SUMMARIES_CACHED = 500;
const personalizedSummaryCache = new Map<string, { at: number; summary: Promise<RadarSummaryDto> }>();

/**
 * Why tracked symbols didn't reach Ready/Watch, logged ("Radar funnel") at most every FUNNEL_LOG_EVERY_MS per scope -
 * the shared scan, each user's scan and each user's filtered list - so a thin radar can be traced to the gate doing it.
 */
const FUNNEL_LOG_EVERY_MS = 5 * 60_000;
const lastFunnelLog = new Map<string, number>();
function logFunnel(scope: string, fields: Record<string, unknown>, now = Date.now()): void {
  if (now - (lastFunnelLog.get(scope) ?? 0) < FUNNEL_LOG_EVERY_MS) return;
  lastFunnelLog.set(scope, now);
  logger.info({ scope, ...fields }, "Radar funnel");
}
/** Counts per value, most common first. */
const tally = (values: string[]) => Object.fromEntries([...values.reduce((counts, value) => counts.set(value, (counts.get(value) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]));
const symbolsAt = (opportunities: RankedOpportunityDto[], status: RankedOpportunityDto["status"]) => new Set(opportunities.filter((opp) => opp.status === status).map((opp) => opp.underlyingSymbol)).size;

/** Every opportunity downgraded to STALE and no advice - nothing in it may be acted on. */
function markSummaryStale(summary: RadarSummaryDto, dataStatus: "STALE" | "MARKET_CLOSED"): RadarSummaryDto {
  return {
    ...summary,
    dataStatus,
    topOpportunities: summary.topOpportunities.map((opp) => ({ ...opp, status: "STALE" as const })),
    bestAdvice: dataStatus === "STALE" ? [] : summary.bestAdvice?.map((opp) => ({ ...opp, status: "STALE" as const })),
  };
}

function isCachedSummaryExpired(now = Date.now()): boolean {
  return now - appliedFullScanStartedAt > SUMMARY_MAX_AGE_MS;
}

/** Test hook: forget every cached summary. */
/** The strategy each stock's row shows on the shared radar (see chooseSymbolLead). */
const symbolLeads = new Map<string, SymbolLead>();

/** Marks each stock's shown setup on a ranked list (best first), keeping the row steady between scans. */
export function markSymbolLeads(ranked: RankedOpportunityDto[], now: number, leads: Map<string, SymbolLead> = symbolLeads): void {
  const bySymbol = new Map<string, RankedOpportunityDto[]>();
  for (const opp of ranked) bySymbol.set(opp.underlyingSymbol, [...(bySymbol.get(opp.underlyingSymbol) ?? []), opp]);
  for (const [symbol, candidates] of bySymbol) {
    const { pick, lead } = chooseSymbolLead(candidates.map((opp) => ({ opp, strategy: opp.strategy, expectedEdge: opp.expectedEdge, score: opp.confidenceScore })), leads.get(symbol) ?? null, now, (strategy) => strategyBias(strategy as StrategyType));
    leads.set(symbol, lead);
    for (const opp of candidates) opp.symbolLead = opp === pick.opp;
  }
}

/**
 * A user's cached personalized radar is dropped when their preferences change: it was computed for the old trader
 * type, risk level and markets, and would otherwise be served for up to OWN_SCAN_LIST_TTL_MS.
 */
export function forgetPersonalizedSummary(userId: string): void {
  personalizedSummaryCache.delete(userId);
  personalizedSummaryCache.delete(personalStateKey(userId, true));
}

export function resetRadarSummaryCache(): void {
  latestRadarSummary = null;
  symbolLeads.clear();
  appliedFullScanStartedAt = 0;
  personalizedSummaryCache.clear();
  lastAppliedEvaluation.clear();
}

// Per-user lifecycle state for personalized scans - separate from
// `previousStates` above (the shared/anonymous scan) because a
// personalized opportunity's score can legitimately differ from the same
// symbol+strategy's anonymous score (riskLevel/preference-driven), so they
// can't share one state slot. Capped and LRU-evicted (oldest-touched userId
// first, via Map's insertion-order + delete/re-set trick) since, unlike the
// anonymous map (bounded by ~symbols x strategies), this grows per distinct
// logged-in user and nothing else naturally bounds it.
const personalizedPreviousStates = new Map<string, Map<string, PreviousOppState>>();
const MAX_PERSONALIZED_USERS_TRACKED = 300;

function touchPersonalizedStateMap(userId: string): Map<string, PreviousOppState> {
  const existing = personalizedPreviousStates.get(userId);
  if (existing) {
    personalizedPreviousStates.delete(userId);
    personalizedPreviousStates.set(userId, existing);
    return existing;
  }

  const created = new Map<string, PreviousOppState>();
  personalizedPreviousStates.set(userId, created);

  if (personalizedPreviousStates.size > MAX_PERSONALIZED_USERS_TRACKED) {
    const oldestUserId = personalizedPreviousStates.keys().next().value;
    if (oldestUserId !== undefined) {
      personalizedPreviousStates.delete(oldestUserId);
    }
  }

  return created;
}

// §23: fires once per VIX spike onset (not on every tick it stays spiked)
// and once per newly-seen high-impact event within the lookahead window.
let lastVixSpikeState: boolean | null = null;
const alertedEventIds = new Set<string>();

// §6 step 7 "detect unusual activity" - dedupe key includes the calendar
// date so a strike's surge re-arms each trading day instead of alerting
// once ever for the life of the server (OI baselines themselves reset
// daily - see market.service.ts's sessionOpenOiByInstrumentKey).
const alertedUnusualActivityKeys = new Set<string>();

// Event listeners for WebSocket distribution
type SummaryListener = (summary: RadarSummaryDto) => void;
type AlertListener = (alert: RadarAlertDto) => void;

const summaryListeners = new Set<SummaryListener>();
const alertListeners = new Set<AlertListener>();

export function onRadarSummary(listener: SummaryListener): () => void {
  summaryListeners.add(listener);
  return () => summaryListeners.delete(listener);
}

export function onRadarAlert(listener: AlertListener): () => void {
  alertListeners.add(listener);
  return () => alertListeners.delete(listener);
}

/**
 * Runs `task` across `items` with at most `concurrency` in flight at once -
 * processing ~50 tracked symbols one at a time (each doing several DB
 * round-trips) meant a full scan cycle took longer than the scan interval
 * itself, so cycles never actually had a gap and any concurrent user
 * request queued behind the whole backlog. A worker pool bounded well
 * under the Postgres connection limit gets the wall-clock scan time down
 * without creating a thundering herd on the same pool.
 */
/**
 * Runs `task` over `items`, `concurrency` at a time. Before each item it yields to the event loop (setImmediate): most
 * of a symbol's evaluation awaits data already in memory, and a chain of instantly-resolved awaits never lets I/O in -
 * a whole scan of ~200 symbols ran as one block, during which no price tick was read, no request answered and no
 * websocket ping returned (prices went "stale", sockets dropped). Now the longest block is one symbol.
 */
async function mapWithConcurrency<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workerCount = Math.min(concurrency, queue.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      let next: T | undefined;
      while ((next = queue.shift()) !== undefined) {
        await yieldToEventLoop();
        await task(next);
      }
    })
  );
}

function broadcastSummary(summary: RadarSummaryDto): void {
  for (const listener of summaryListeners) {
    try {
      listener(summary);
    } catch (err) {
      logger.warn({ err }, "Error in radar summary listener");
    }
  }
}

function broadcastAlert(alert: RadarAlertDto): void {
  for (const listener of alertListeners) {
    try {
      listener(alert);
    } catch (err) {
      logger.warn({ err }, "Error in radar alert listener");
    }
  }

  // §30: fire-and-forget persistence - a slow/failed DB write must never
  // delay or break the live WebSocket broadcast above.
  void radarAlertRepository.create(alert);
}

/**
 * §30 Notification Service: alert history for a client that just connected
 * (or reconnected) and needs what it missed, not only what arrives live
 * from here on over the WebSocket.
 */
export async function getRecentAlerts(limit = 50, since?: Date, userId?: string): Promise<RadarAlertDto[]> {
  // A signed-in user's history covers their Radar stocks (and market-wide alerts) - the same alerts they get live.
  const symbols = userId ? await radarSelectionService.selectedSymbols(userId) : null;
  return radarAlertRepository.findRecent(limit, since, symbols ? [...symbols] : undefined, [radarSelectionService.MARKET_WIDE]);
}

/**
 * Persists a prediction version's lifecycle (Parts 58, 80, 89). Writes are
 * fire-and-forget so a slow DB never stalls the scan, but a failed create
 * leaves snapshotId null and is simply retried on the next scan - the DB
 * converges to the in-memory state once it's reachable again.
 */
function persistPrediction(
  state: PreviousOppState,
  opp: ScoredOpportunityDto,
  regime: OpportunityResponseDto["regime"],
  prediction: PredictionDto | null | undefined,
  now: number
): void {
  const persistable = state.status === "WATCH" || state.status === "READY" || state.status === "WEAKENING";
  if (!isSchemaCurrent()) return;

  if (!state.snapshotId) {
    if (!persistable || state.snapshotWriteInFlight || !opp.legs[0]) return;
    state.snapshotWriteInFlight = true;
    snapshotRepository
      .createSnapshot({
        underlyingSymbol: state.symbol,
        strategy: state.strategy,
        status: state.status as OpportunityStatus,
        score: opp.score,
        scoreBreakdown: opp.scoreBreakdown as unknown as Record<string, unknown>,
        regimeCondition: regime.condition,
        regimeSentiment: regime.sentiment,
        indiaVix: regime.indicators.indiaVix,
        eventRiskLevel: opp.eventRisk?.riskLevel ?? null,
        eventName: opp.eventRisk?.name ?? null,
        legs: opp.legs as unknown as Record<string, unknown>[],
        netPremium: opp.payoff.netPremium,
        maxLoss: opp.payoff.maxLoss,
        maxProfit: opp.payoff.maxProfit,
        breakevens: opp.payoff.breakevens,
        riskRewardRatio: opp.payoff.riskRewardRatio,
        spotPriceAtGeneration: regime.indicators.ltp,
        expiry: new Date((opp.legs.find((leg) => leg.optionType !== "EQ") ?? opp.legs[0]).expiry),
        predictionKey: predictionKeyFor(state.symbol, state.strategy),
        version: state.version,
        dataQualityScore: regime.dataQuality?.score ?? null,
        probabilityOfProfit: opp.payoff.probabilityOfProfit ?? null,
        predictedDirection: prediction?.direction ?? null,
        predictedProbabilityUp: prediction?.probabilityUp ?? null,
        expectedNetEdge: opp.expectedEdge?.netEdge ?? null,
      })
      .then((row) => {
        state.snapshotId = row.id;
        state.lastPersistedValidationAt = now;
        // Recorded after the row exists - it may wait for a candle refresh, which must not hold up the scan.
        void timeframeFitsAt(state.symbol, opp.strategy, now)
          .then((fits) => (fits ? snapshotRepository.updateTimeframeFits(row.id, fits) : undefined))
          .catch((err) => logger.debug({ err, symbol: state.symbol, strategy: state.strategy }, "Timeframe fits not recorded"));
      })
      .catch((err) => logger.warn({ err, symbol: state.symbol, strategy: state.strategy }, "Prediction snapshot write failed - will retry next scan"))
      .finally(() => {
        state.snapshotWriteInFlight = false;
      });
    return;
  }

  if (now - state.lastPersistedValidationAt >= VALIDATION_HEARTBEAT_MS) {
    state.lastPersistedValidationAt = now;
    const status = state.status;
    const score = opp.score;
    enqueueWrite(predictionKeyFor(state.symbol, state.strategy), async () => {
      if (state.snapshotId) await snapshotRepository.updateLifecycle(state.snapshotId, { status: status as OpportunityStatus, lastValidatedAt: new Date(now), score });
    });
  }
}

function persistStatusChange(state: PreviousOppState): void {
  const status = state.status;
  enqueueWrite(predictionKeyFor(state.symbol, state.strategy), async () => {
    if (state.snapshotId) await snapshotRepository.updateLifecycle(state.snapshotId, { status: status as OpportunityStatus, lastValidatedAt: new Date() });
  });
}

function persistInvalidation(state: Pick<PreviousOppState, "symbol" | "strategy" | "snapshotId">, status: "INVALIDATED" | "EXPIRED", reason: string, at: Date): void {
  enqueueWrite(predictionKeyFor(state.symbol, state.strategy), async () => {
    if (state.snapshotId) await snapshotRepository.updateLifecycle(state.snapshotId, { status, invalidatedAt: at, invalidationReason: reason });
  });
}

/**
 * Rebuilds the shared scan's lifecycle state from the DB after a restart, so
 * a prediction that stopped qualifying while the process was down still gets
 * its INVALIDATED transition (and alert) on the first scan, instead of the
 * in-memory map silently forgetting it.
 */
export async function hydrateLifecycleState(): Promise<number> {
  try {
    const rows = await snapshotRepository.findActivePredictions();
    let restored = 0;
    for (const row of rows) {
      const key = row.predictionKey;
      if (!key) continue;
      const [symbol, strategy] = key.split("|") as [string, StrategyType];
      if (previousStates.has(oppKeyFor(symbol, strategy))) continue; // rows are newest-version first

      const legs = row.legs as unknown as Array<{ action: string; optionType: string; strike: number; expiry: string }>;
      previousStates.set(oppKeyFor(symbol, strategy), {
        symbol,
        strategy,
        status: row.status as OpportunityLifecycleStatus,
        score: row.score,
        scoreBreakdown: row.scoreBreakdown as unknown as ScoreBreakdownDto,
        lastUpdated: (row.lastValidatedAt ?? row.generatedAt).getTime(),
        expiry: row.expiry.toISOString(),
        structureKey: structureKeyFor(legs),
        version: row.version,
        snapshotId: row.id,
        snapshotWriteInFlight: false,
        lastPersistedValidationAt: Date.now(),
        lastScoreAlertAt: 0,
        invalidationLevels: null,
        spotAtVersion: Number(row.spotPriceAtGeneration),
        expectedMoveAtVersion: null,
        spot: Number(row.spotPriceAtGeneration),
        regimeCondition: row.regimeCondition,
        // The status may have started later than the version - after a restart only the version's start is known.
        versionSince: row.generatedAt.getTime(),
        statusSince: row.generatedAt.getTime(),
      });
      restored++;
    }
    logger.info({ restored }, "Restored active predictions into radar lifecycle state");
    return restored;
  } catch (err) {
    logger.warn({ err }, "Failed to restore prediction lifecycle state - starting empty");
    return 0;
  }
}

function oppKeyFor(symbol: string, strategy: StrategyType): string {
  return `${symbol}|${strategy}`;
}

/**
 * Executes a single multi-asset scan across all tracked instruments
 */
export function scanRadarNow(userId?: string, options: { symbols?: string[]; trigger?: string; autoPilot?: boolean } = {}): Promise<RadarSummaryDto> {
  // Tracked, so a stall in the server's logs names the scan that caused it (stallWatch).
  return trackJob(userId ? (options.autoPilot ? "radar-scan:auto-pilot" : "radar-scan:personal") : "radar-scan", () => scanRadarNowUntracked(userId, options));
}

async function scanRadarNowUntracked(userId?: string, options: { symbols?: string[]; trigger?: string; autoPilot?: boolean } = {}): Promise<RadarSummaryDto> {
  const timestamp = new Date().toISOString();
  const found = userId ? await userRepository.findById(userId) : null;
  // Auto-pilot's own scan (AUTO_PILOT_TIER_EXCEPTIONS) keeps its own lifecycle states, apart from the user's radar page.
  const user = found && options.autoPilot ? asAutoPilotUser(found) : found;
  const personalized = user !== null;
  const partial = Boolean(options.symbols?.length);
  const trigger = options.trigger ?? "SCHEDULED_SCAN";

  let trackedSymbols: string[] = partial ? [...(options.symbols as string[])] : [];
  if (!partial) try {
    const underlyings = await instrumentRepository.findTrackedUnderlyings();
    trackedSymbols = Array.from(
      new Set(
        underlyings
          .map((u) => u.underlyingSymbol)
          .filter((s): s is string => typeof s === "string" && s.length > 0)
      )
    );
  } catch (err) {
    logger.warn({ err }, "Failed to load tracked underlyings from DB, using fallback list");
  }

  if (trackedSymbols.length === 0 && !partial) {
    trackedSymbols = ["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "RELIANCE", "HDFCBANK", "TCS", "INFY", "ICICIBANK"];
  }

  if (user && user.preferredMarkets.length > 0) {
    const markets = new Set(user.preferredMarkets);
    const indices = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX"]);
    trackedSymbols = trackedSymbols.filter((symbol) =>
      markets.has(symbol.toUpperCase()) || (markets.has("STOCKS") && !indices.has(symbol.toUpperCase()))
    );
  }

  const sevenDaysLater = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const [niftyRegime, vixDetails, upcomingEvents, config] = await Promise.all([
    partial ? Promise.resolve(null) : marketRegimeService.getMarketRegime("NIFTY").catch(() => null),
    partial ? Promise.resolve(null) : marketRegimeService.getIndiaVixDetails().catch(() => null),
    partial ? Promise.resolve([]) : marketEventRepository.findOverlapping(new Date(), sevenDaysLater).catch(() => []),
    strategyConfigService.getActiveConfig().catch(() => null),
  ]);
  // Safe mode CAUTION raises the READY bar.
  const { ready: readyCutoff, watch: watchCutoff } = statusCutoffs(config, getSafeModePolicy().readyScoreBoost);

  const allOpportunities: RankedOpportunityDto[] = [];
  const now = Date.now();
  const seenKeys = new Set<string>();
  const noTradeReasonBySymbol = new Map<string, string>();
  const regimeBySymbol = new Map<string, string>();
  const skippedSymbols = new Set<string>();
  const symbolDecisions: NonNullable<RadarSummaryDto["symbolDecisions"]> = [];
  let degradedSymbols = 0;
  let scannedSymbols = 0;
  const safeModePolicy = getSafeModePolicy();
  const stateMap = personalized ? touchPersonalizedStateMap(personalStateKey(userId as string, options.autoPilot)) : previousStates;

  await mapWithConcurrency(trackedSymbols, 8, async (symbol) => {
    try {
      // `user` is already resolved once above - pass it through so
      // findOpportunity doesn't re-fetch the same row per tracked symbol.
      const result = await strategyService.findOpportunity(symbol, userId, user, { incumbents: incumbentsIn(stateMap, symbol) });
      // Daily ATM IV history for the IV rank (only from live, usable data).
      if (result.regime.dataQuality && result.regime.dataQuality.status !== "STALE") recordIv(symbol, result.regime.indicators.averageIv);
      const { regime, opportunities } = result;
      // Race guard: a slower evaluation that started before a newer one
      // (e.g. a triggered revalidation) must not overwrite it.
      if (!personalized) {
        const evaluatedAt = Date.parse(result.evaluatedAt ?? timestamp);
        if (evaluatedAt < (lastAppliedEvaluation.get(symbol) ?? 0)) {
          skippedSymbols.add(symbol);
          return;
        }
        lastAppliedEvaluation.set(symbol, evaluatedAt);
      }
      if (result.decision) {
        symbolDecisions.push({
          underlyingSymbol: symbol,
          ...result.decision,
          evaluatedAt: result.evaluatedAt ?? timestamp,
          marketState: result.marketState?.state ?? null,
          finalState: result.finalState,
          noTradeCodes: result.noTradeCodes?.length ? result.noTradeCodes : undefined,
          noTradeReason: result.noOpportunityReason ?? undefined,
        });
      }
      if (result.noOpportunityReason) noTradeReasonBySymbol.set(symbol, result.noOpportunityReason);
      regimeBySymbol.set(symbol, regime.condition);
      if (regime.dataQuality?.status === "STALE" || regime.dataQuality?.status === "POOR") degradedSymbols++;
      scannedSymbols++;

      // §6 step 7 "detect unusual activity" - market-wide signal, so it only
      // fires off the shared/anonymous scan (one alert per strike per day).
      if (!personalized) {
        const today = new Date().toISOString().slice(0, 10);
        for (const activity of regime.unusualActivity ?? []) {
          const dedupeKey = `${today}:${symbol}:${activity.strike}:${activity.optionType}`;
          if (alertedUnusualActivityKeys.has(dedupeKey)) continue;
          alertedUnusualActivityKeys.add(dedupeKey);

          broadcastAlert({
            id: `unusual_${dedupeKey}`,
            type: "UNUSUAL_ACTIVITY",
            underlyingSymbol: symbol,
            message: `${symbol} ${activity.strike} ${activity.optionType} OI moved ${Math.round(activity.changeInOiRatio * 100)}% today (${activity.changeInOi > 0 ? "+" : ""}${activity.changeInOi} to ${activity.oi} lots) - unusually large for its size.`,
            timestamp,
          });
        }
      }

      const readyDataQualityOk = (regime.dataQuality?.score ?? 0) >= env.market.readyDataQuality;

      for (const opp of opportunities) {
        const oppKey = oppKeyFor(symbol, opp.strategy);
        seenKeys.add(oppKey);
        const prevState = stateMap.get(oppKey);
        const structureKey = structureKeyFor(opp.legs);

        // A version ends when its strikes/expiry are re-selected, or when
        // spot breaks one of its own invalidation levels - even if the
        // engine happens to re-pick the same strikes, the old thesis broke.
        const spot = regime.indicators.ltp;
        const levels = prevState?.invalidationLevels;
        const levelBreak =
          levels && levels.below !== null && spot < levels.below
            ? `spot ${spot} broke below ${levels.below}`
            : levels && levels.above !== null && spot > levels.above
              ? `spot ${spot} broke above ${levels.above}`
              : null;
        const superseded = prevState !== undefined && (prevState.structureKey !== structureKey || levelBreak !== null);
        if (superseded && !personalized) {
          const reason = levelBreak
            ? `Invalidation level hit (${levelBreak}) - version ${prevState.version} closed, re-evaluated as ${prevState.version + 1}`
            : `Strikes re-selected - version ${prevState.version} superseded by ${prevState.version + 1}`;
          persistInvalidation(prevState, "INVALIDATED", reason, new Date(now));
          logChange(prevState, {
            from: prevState.status,
            to: "INVALIDATED",
            trigger,
            reasons: [reason],
            changes: { spot: { from: prevState.spot, to: spot }, regime: { from: prevState.regimeCondition, to: regime.condition }, strikes: { from: prevState.structureKey, to: structureKey } },
            before: prevState.score,
            after: opp.score,
          });
          // Only alert users on a real invalidation (a level break). A routine strike re-pick where the signal
          // continues keeps its READY state (signalBase below), so broadcasting "superseded (market moved)" on
          // every re-pick would just be contradictory noise - the refreshed strikes show on the next list refresh.
          if (levelBreak !== null) {
            resetToday(optionTodayKey(symbol, opp.strategy));
            broadcastAlert({
              id: `${oppKey}:v${prevState.version}:superseded`,
              type: "STATE_CHANGE",
              underlyingSymbol: symbol,
              strategy: opp.strategy,
              previousState: prevState.status,
              newState: "INVALIDATED",
              confidenceScore: prevState.score,
              message: `${symbol} ${STRATEGY_LABELS[opp.strategy]}: ${reason.toLowerCase()} (market moved).`,
              timestamp,
            });
          }
        }
        const baseline = superseded ? undefined : prevState;
        // The READY/signal lifecycle (its confirmation window, status age and hysteresis) follows the SIGNAL, not
        // the exact strikes: a pure strike re-selection (the ATM drifted a point, no invalidation level broke) is
        // the same thesis continuing with refreshed contracts, so it carries the confirmation instead of restarting
        // the 15s window every re-pick - that is what kept strong setups flickering out of READY. Only a real
        // invalidation (a level break) resets it. Version/snapshot/decay tracking still uses `baseline` above.
        const signalBase = levelBreak !== null ? undefined : prevState;

        // V2.2 s11/s12: executable quotes must be fresh (their own bid/ask time) and, for a multi-leg structure,
        // synchronised. A failed quote check removes READY on this scan - no hysteresis or grace can carry it.
        const quotes = readyQuotesCheck(opp.legs, now, { maxAgeMs: env.market.readyQuoteMaxAgeMs, syncMs: env.market.readyMultiLegSyncMs });
        const readyAllowed =
          readyDataQualityOk && quotes.ok && safeModePolicy.allowReady && opp.riskCheck?.status !== "UNAVAILABLE" && Boolean(opp.netGreeks ?? opp.payoff.netGreeks) && !opp.heldBack?.length;
        const lifecycleBase = signalBase?.status === "DECAYING" || signalBase?.status === "PAUSED" ? "WATCH" : signalBase?.status;
        let status = nextLifecycleStatus(opp.score, lifecycleBase, readyAllowed, readyCutoff, watchCutoff);

        // Version reference for decay: fixed when the version is created.
        const spotAtVersion = baseline?.spotAtVersion ?? spot;
        const expectedMoveAtVersion =
          baseline?.expectedMoveAtVersion ?? (opp.payoff.expectedMove ? (opp.payoff.expectedMove.upperBound - opp.payoff.expectedMove.lowerBound) / 2 : null);
        const decay = decayFraction(strategyBias(opp.strategy), spot, spotAtVersion, expectedMoveAtVersion);
        if (opp.heldBack?.some((line) => line.startsWith("Event in progress"))) status = "PAUSED";
        else if (decay !== null && decay >= DECAY_THRESHOLD && status !== "EMERGING") status = "DECAYING";

        // A score dip under the cutoff gets one scan of grace; anything else that stops READY restarts confirmation.
        const scoreOnly = readyAllowed && (status === "WATCH" || status === "WEAKENING");
        // Only this symbol's data quality failed (everything else that READY needs still holds): a feed hiccup of a
        // few seconds - give it the data grace instead of throwing away the confirmation.
        const dataOnly = (!readyDataQualityOk || !quotes.ok) && safeModePolicy.allowReady && opp.riskCheck?.status !== "UNAVAILABLE" && Boolean(opp.netGreeks ?? opp.payoff.netGreeks) && !opp.heldBack?.length;
        const readiness = confirmRadarReady(status === "READY", now, signalBase?.readyWindow, { reset: status !== "READY" && !scoreOnly && !dataOnly, dataGlitch: dataOnly });
        const confirmingReady = status === "READY" && !readiness.confirmed;
        if (confirmingReady) status = "WATCH";
        // The band keeps the tracked lifecycle (and its alerts) steady, but a person buys from the label: under the
        // cut-off the row shows WATCH until the score is back (29 Dec: a NIFTY put butterfly read READY at 79.79).
        const belowBar = status === "READY" && opp.score < readyCutoff;
        const shownStatus: OpportunityLifecycleStatus = belowBar ? "WATCH" : status;

        const nextState: PreviousOppState = {
          readyWindow: readiness.window,
          shownState: displayedState(shownStatus, opp.recommendationState, confirmingReady),
          shownGrade: opp.grade ?? null,
          challenger: opp.pendingChallenger ? (prevState?.challenger?.structureKey === opp.pendingChallenger ? prevState.challenger : { structureKey: opp.pendingChallenger, since: now }) : null,
          symbol,
          strategy: opp.strategy,
          status,
          score: opp.score,
          scoreBreakdown: opp.scoreBreakdown,
          lastUpdated: now,
          expiry: opp.legs[0]?.expiry ?? null,
          structureKey,
          version: superseded ? prevState.version + 1 : prevState?.version ?? 1,
          snapshotId: baseline?.snapshotId ?? null,
          snapshotWriteInFlight: baseline?.snapshotWriteInFlight ?? false,
          lastPersistedValidationAt: baseline?.lastPersistedValidationAt ?? now,
          lastScoreAlertAt: baseline?.lastScoreAlertAt ?? 0,
          invalidationLevels: opp.invalidationLevels ?? null,
          spotAtVersion,
          expectedMoveAtVersion,
          spot,
          regimeCondition: regime.condition,
          versionSince: baseline?.versionSince ?? now,
          statusSince: signalBase && signalBase.status === status ? signalBase.statusSince : now,
        };

        // Alerts go only to the shared scan - the WS gateway broadcasts to
        // every client, so a personalized alert would leak one user's data.
        if (baseline && !personalized) {
          const scoreDelta = Math.round((opp.score - baseline.score) * 100) / 100;
          if (baseline.status !== status) {
            logChange(nextState, {
              from: baseline.status,
              to: status,
              trigger,
              reasons: [
                ...(status === "DECAYING" ? [`${Math.round((decay ?? 0) * 100)}% of the expected move already travelled since version ${nextState.version} was created`] : []),
                ...(opp.heldBack ?? []),
                describeScoreDriftReason(baseline.scoreBreakdown, opp.scoreBreakdown) ?? `score ${baseline.score} -> ${opp.score}`,
              ],
              changes: { spot: { from: baseline.spot, to: spot }, score: { from: baseline.score, to: opp.score }, regime: { from: baseline.regimeCondition, to: regime.condition } },
              before: baseline.score,
              after: opp.score,
            });
            // World news pauses every setup at once: announceWorldShock sent the one market alert, not one per setup.
            const pausedByWorldNews = status === "PAUSED" && activeWorldShock(now) !== null;
            if (!pausedByWorldNews && shouldAlertStateChange(baseline.status, status, scoreDelta)) broadcastAlert({
              id: `${oppKey}:v${nextState.version}:${baseline.status}->${status}:${now}`,
              type: "STATE_CHANGE",
              underlyingSymbol: symbol,
              strategy: opp.strategy,
              previousState: baseline.status,
              newState: status,
              confidenceScore: opp.score,
              scoreShift: scoreDelta,
              message: `${symbol} ${STRATEGY_LABELS[opp.strategy]} changed state from ${baseline.status} to ${status} (Score: ${opp.score}). ${status === "READY" ? `Review the entry trigger and risk limits before entering.` : "Review this setup before entering; for an existing position, check its locked-trade exit plan."}`,
              timestamp,
            });
          } else if (Math.abs(scoreDelta) >= 12 && now - baseline.lastScoreAlertAt >= SCORE_ALERT_MIN_INTERVAL_MS) {
            // §23 wants a *reason*, not just the swing - name the factor
            // that moved the most. Throttled per prediction.
            const reason = describeScoreDriftReason(baseline.scoreBreakdown, opp.scoreBreakdown);
            const reasonSuffix = reason ? ` — mainly because ${reason}` : "";
            nextState.lastScoreAlertAt = now;
            broadcastAlert({
              id: `${oppKey}:v${nextState.version}:shift:${now}`,
              type: "SCORE_CHANGE",
              underlyingSymbol: symbol,
              strategy: opp.strategy,
              confidenceScore: opp.score,
              scoreShift: scoreDelta,
              message: `${symbol} ${STRATEGY_LABELS[opp.strategy]} score ${scoreDelta > 0 ? "surged" : "dropped"} by ${Math.abs(scoreDelta)} pts to ${opp.score}${reasonSuffix}`,
              timestamp,
            });
          }
        }

        stateMap.set(oppKey, nextState);
        if (!personalized) {
          if (baseline && baseline.status !== status) persistStatusChange(nextState);
          persistPrediction(nextState, opp, regime, result.prediction, now);
        }

        // "Already bought today's signal?" lists what was Ready today. Setups built on a user's own shares stay private.
        if (shownStatus === "READY" && !isResearchOnlyStrategy(opp.legs) && !opp.legs.some((leg) => leg.existingPosition)) {
          recordReady({
            symbol, label: STRATEGY_LABELS[opp.strategy] ?? opp.strategy, legs: optionTodayLegs(opp.legs), link: `/opportunity/${encodeURIComponent(symbol)}/${opp.strategy}`,
            contract: `${opp.legs.map((leg) => (leg.optionType === "EQ" ? `${leg.action} shares` : `${leg.action} ${leg.strike} ${leg.optionType}`)).join(" + ")} · ${String(opp.legs[0]?.expiry ?? "").slice(0, 10)}`,
          }, now);
        }

        const riskClass = STRATEGY_CATALOG[opp.strategy]?.riskTier ?? "MODERATE";
        const riskOrder = { CONSERVATIVE: 0, MODERATE: 1, AGGRESSIVE: 2 } as const;
        if (user && (opp.score < user.minConfidence || riskOrder[riskClass] > riskOrder[user.maxRisk])) continue;

        const rankedOpp: RankedOpportunityDto = {
          rank: 0, // Assigned after sorting
          underlyingSymbol: symbol,
          strategy: opp.strategy,
          strategyLabel: STRATEGY_LABELS[opp.strategy] ?? opp.strategy,
          status: shownStatus,
          predictionVersion: nextState.version,
          signalSince: new Date(nextState.versionSince).toISOString(),
          statusSince: new Date(nextState.statusSince).toISOString(),
          confidenceScore: opp.score,
          confidence: opp.confidence,
          riskClass,
          spotPrice: regime.indicators.ltp,
          netPremium: opp.payoff.netPremium,
          maxLoss: opp.payoff.netMaxLoss ?? opp.payoff.maxLoss,
          marginRequired: opp.payoff.marginRequired ?? null,
          maxProfit: opp.payoff.netMaxProfit ?? opp.payoff.maxProfit,
          riskRewardRatio: opp.payoff.riskRewardRatio,
          breakevens: opp.payoff.breakevens,
          legs: opp.legs,
          // Unknown Greeks stay unknown - never rendered as a fake flat 0.
          netGreeks: opp.netGreeks ?? opp.payoff.netGreeks ?? null,
          probabilityOfProfit: opp.probabilityOfProfit ?? opp.payoff.probabilityOfProfit ?? null,
          reason: opp.reason,
          ...(opp.bestFit ? { bestFit: opp.bestFit } : {}),
          riskWarning: opp.payoff.riskWarning,
          riskCheck: opp.riskCheck,
          invalidationConditions: opp.invalidationConditions,
          dataQuality: regime.dataQuality ?? null,
          marketEvidence: {
            regimeCondition: regime.condition,
            regimeSentiment: regime.sentiment,
            indiaVix: regime.indicators.indiaVix,
            putCallRatio: regime.indicators.putCallRatio,
            averageIv: regime.indicators.averageIv,
            eventRisk: opp.eventRisk,
          },
          scoreBreakdown: opp.scoreBreakdown,
          lastRecalculated: timestamp,
          dataTimestamp: regime.dataQuality?.dataTimestamp ?? null,
          decay: decay === null ? null : { travelledFraction: decay, spotAtVersion, expectedMoveAtVersion },
          heldBack: confirmingReady ? [...(opp.heldBack ?? []), "Confirming entry conditions across scans for at least 15 seconds"]
            : belowBar ? [...(opp.heldBack ?? []), `Score ${opp.score} is just under the Ready bar (${readyCutoff}) - wait until it is back`] : opp.heldBack,
          ...(opp.aiReview ? { aiReview: opp.aiReview } : {}),
          decision: result.decision?.decision,
          recommendationState: displayedState(shownStatus, opp.recommendationState, confirmingReady),
          confidenceLevels: opp.confidenceLevels,
          grade: opp.grade,
          expiry: opp.expiry,
          nearestExpiry: regime.indicators.nearestExpiry ?? undefined,
          exitPlan: opp.exitPlan,
          validUntil: opp.validUntil,
          expectedEdge: opp.expectedEdge ?? null,
          ...(opp.shortTermOnly ? { shortTermOnly: true } : {}),
          prediction: result.prediction
            ? {
                direction: result.prediction.direction,
                probabilityUp: result.prediction.probabilityUp,
                directionConfidence: result.prediction.directionConfidence,
                expectedRange: result.prediction.expectedRange,
                summary: result.prediction.summary,
                validUntil: result.prediction.validUntil,
              }
            : null,
        };

        allOpportunities.push(rankedOpp);
      }
    } catch (err) {
      noTradeReasonBySymbol.set(symbol, "Evaluation failed for this underlying");
      // A missing live price is already logged (once, briefly) where it was found - no stack for it here either.
      if (err instanceof NotFoundError) logger.debug({ symbol, reason: err.message }, "Scan skipped for symbol");
      else logger.debug({ err, symbol }, "Scan skipped or failed for symbol");
    }
  });

  // PRD §22: a tracked prediction that no longer appears in this scan is
  // either past its expiry (EXPIRED) or its setup stopped qualifying -
  // regime shifted, data went stale, liquidity dried up, risk blocked it
  // (INVALIDATED). Runs for personalized state too (Part 18): a user's own
  // view gets the same transitions, reported in `recentlyInvalidated`.
  const recentlyInvalidated: RadarSummaryDto["recentlyInvalidated"] = [];
  let missingSince = missingSinceByMap.get(stateMap);
  if (!missingSince) missingSinceByMap.set(stateMap, (missingSince = new Map()));
  for (const key of missingSince.keys()) if (seenKeys.has(key) || !stateMap.has(key)) missingSince.delete(key);
  for (const [oppKey, prevState] of stateMap) {
    if (seenKeys.has(oppKey) || prevState.status === "INVALIDATED" || prevState.status === "EXPIRED" || skippedSymbols.has(prevState.symbol)) {
      continue;
    }
    // Scoped to what this scan covered - a personalized scan narrowed to
    // the user's markets must not invalidate symbols it never looked at.
    if (!trackedSymbols.includes(prevState.symbol)) continue;

    const { symbol, strategy } = prevState;
    const isExpired = prevState.expiry !== null && new Date(prevState.expiry).getTime() <= now;
    // A short absence is not an invalidation - see MISSING_SCAN_GRACE_MS. Only a blip qualifies: the stock still
    // evaluated cleanly (no stock-wide no-trade reason) in the same regime. A stated reason or a regime change is a
    // real invalidation and goes out at once.
    const blip = !noTradeReasonBySymbol.has(symbol) && regimeBySymbol.get(symbol) === prevState.regimeCondition;
    if (!isExpired && blip) {
      const since = missingSince.get(oppKey) ?? now;
      missingSince.set(oppKey, since);
      if (now - since < MISSING_SCAN_GRACE_MS) {
        // V2.2 s12: the grace only defers the INVALIDATED alert. A setup the engine did not return has failed this
        // scan's checks, so its READY/QUALIFIED status and confirmation are dropped immediately.
        if (prevState.readyWindow || prevState.status === "READY" || prevState.shownState === "QUALIFIED") {
          stateMap.set(oppKey, {
            ...prevState,
            readyWindow: null,
            status: prevState.status === "READY" ? "WATCH" : prevState.status,
            shownState: prevState.shownState === "QUALIFIED" ? "WATCH" : prevState.shownState,
          });
        }
        continue;
      }
    }
    missingSince.delete(oppKey);
    const newState: OpportunityLifecycleStatus = isExpired ? "EXPIRED" : "INVALIDATED";
    const reason = isExpired ? "Reached expiry" : noTradeReasonBySymbol.get(symbol) ?? "No longer qualifies under current market conditions";

    recentlyInvalidated.push({ underlyingSymbol: symbol, strategy, previousState: prevState.status, newState, reason, at: timestamp });

    if (!personalized) {
      persistInvalidation(prevState, newState, reason, new Date(now));
      logChange(prevState, { from: prevState.status, to: newState, trigger, reasons: [reason], changes: { spot: { from: prevState.spot, to: null } }, before: prevState.score, after: null });
      broadcastAlert({
        id: `${oppKey}:v${prevState.version}:${newState.toLowerCase()}`,
        type: "STATE_CHANGE",
        underlyingSymbol: symbol,
        strategy,
        previousState: prevState.status,
        newState,
        confidenceScore: prevState.score,
        message: isExpired
          ? `${symbol} ${STRATEGY_LABELS[strategy] ?? strategy} reached its expiry and is no longer tracked.`
          : `${symbol} ${STRATEGY_LABELS[strategy] ?? strategy} no longer qualifies: ${reason}`,
        timestamp,
      });
    }

    stateMap.delete(oppKey);
  }

  // Safe mode (Part 76) re-evaluated from this scan's own health signals -
  // shared scan only, so personalized requests can't move it.
  let effectiveSafeMode = safeModePolicy;
  const sharedScan = !personalized && !partial;
  const smoothedDegraded = sharedScan && isIndianMarketOpen() ? recordDegradedScan(now, degradedSymbols, scannedSymbols) : null;
  if (sharedScan) {
    const counters = marketService.getTickCounters();
    const accepted = counters.accepted - lastTickCounters.accepted;
    const rejected = counters.rejected - lastTickCounters.rejected;
    lastTickCounters = counters;
    const previousLevel = safeModePolicy.level;
    effectiveSafeMode = evaluateSafeMode({
      degradedSymbolRatio: smoothedDegraded,
      feedDisconnectsLast10Min: marketService.getRecentDisconnectCount(10 * 60_000),
      rejectedTickRatio: accepted + rejected > 0 ? rejected / (accepted + rejected) : null,
      driftDetected: modelHealthService.isDriftDetected(),
      vixSpike: vixDetails?.isSpike ?? false,
    });
    if (effectiveSafeMode.level !== previousLevel) {
      broadcastAlert({
        id: `safe_mode_${effectiveSafeMode.level}_${now}`,
        type: "SAFE_MODE",
        underlyingSymbol: "MARKET",
        message: `Safe mode ${previousLevel} -> ${effectiveSafeMode.level}${effectiveSafeMode.reasons.length ? `: ${effectiveSafeMode.reasons.join("; ")}` : ""}`,
        timestamp,
      });
    }
  }

  // §13/§23: fire once on spike onset, not on every tick it stays spiked.
  if (!personalized && !partial && vixDetails) {
    if (vixDetails.isSpike && !lastVixSpikeState) {
      broadcastAlert({
        id: `vix_spike_${now}`,
        type: "VIX_ALERT",
        underlyingSymbol: "MARKET",
        message: `India VIX ${vixDetails.current.toFixed(1)}${vixDetails.changePercent !== null ? ` (${vixDetails.changePercent > 0 ? "+" : ""}${vixDetails.changePercent.toFixed(1)}%)` : ""} - risk conditions have changed.`,
        timestamp,
      });
    }
    lastVixSpikeState = vixDetails.isSpike;
  }

  // §14/§23: fire once per event the first time it's seen inside the
  // lookahead window, not on every scan while it remains upcoming.
  for (const event of personalized ? [] : upcomingEvents) {
    if (alertedEventIds.has(event.id)) continue;
    alertedEventIds.add(event.id);

    if (event.riskLevel === "MEDIUM" || event.riskLevel === "HIGH") {
      broadcastAlert({
        id: `event_${event.id}`,
        type: "EVENT_ALERT",
        underlyingSymbol: "MARKET",
        message: `New scheduled event: ${event.name} (${event.riskLevel} impact) on ${event.startDate.toISOString().slice(0, 10)}.`,
        timestamp,
      });
    }
  }

  // A triggered single-symbol revalidation merges into the last full summary.
  if (partial && !personalized && latestRadarSummary) {
    const covered = new Set(trackedSymbols);
    const merged = [...latestRadarSummary.topOpportunities.filter((opp) => !covered.has(opp.underlyingSymbol)), ...allOpportunities].sort(
      (a, b) => compareOpportunities({ expectedEdge: a.expectedEdge, score: a.confidenceScore }, { expectedEdge: b.expectedEdge, score: b.confidenceScore })
    );
    merged.forEach((opp, idx) => {
      opp.rank = idx + 1;
    });
    if (!personalized) markSymbolLeads(merged, now);
    const summary: RadarSummaryDto = {
      ...latestRadarSummary,
      totalOpportunitiesFound: merged.length,
      topOpportunities: merged.slice(0, 300),
      recentlyInvalidated,
      bestAdvice: selectBestAdvice(assignClusters(merged)),
      symbolDecisions: [...(latestRadarSummary.symbolDecisions ?? []).filter((item) => !covered.has(item.underlyingSymbol)), ...symbolDecisions],
      lastRecalculated: timestamp,
      lastTrigger: { trigger, symbols: trackedSymbols, at: timestamp },
    };
    latestRadarSummary = summary;
    broadcastSummary(summary);
    return summary;
  }

  // Sort cross-asset by confidence score descending
  allOpportunities.sort((a, b) => compareOpportunities({ expectedEdge: a.expectedEdge, score: a.confidenceScore }, { expectedEdge: b.expectedEdge, score: b.confidenceScore }));

  // Assign sequential 1-based ranks
  allOpportunities.forEach((opp, idx) => {
    opp.rank = idx + 1;
  });
  if (!personalized) markSymbolLeads(allOpportunities, now);

  const worldShock = activeWorldShock(now);
  const highSeverityEvent = upcomingEvents.find((e) => e.riskLevel === "HIGH");

  const fallbackSentiment = niftyRegime?.sentiment ?? "NEUTRAL";
  const fallbackCondition = niftyRegime?.condition ?? "UNCERTAIN";

  let optionsEnvironment: RadarSummaryDto["optionsEnvironment"] = "MODERATE_VOLATILITY";
  if (vixDetails?.regime === "HIGH_VOLATILITY" || fallbackCondition === "HIGH_VOLATILITY") {
    optionsEnvironment = "HIGH_VOLATILITY";
  } else if (vixDetails?.regime === "LOW_VOLATILITY" || fallbackCondition === "LOW_VOLATILITY") {
    optionsEnvironment = "LOW_VOLATILITY";
  } else if (fallbackCondition === "VOLATILITY_EXPANSION") {
    optionsEnvironment = "VOLATILITY_EXPANSION";
  } else if (fallbackCondition === "VOLATILITY_COMPRESSION") {
    optionsEnvironment = "VOLATILITY_COMPRESSION";
  }

  // Not just NIFTY: a dropped feed or a mostly-degraded scan is not a live read either.
  const mostlyDegraded = smoothedDegraded !== null ? smoothedDegraded >= 0.5 : scannedSymbols > 0 && degradedSymbols / scannedSymbols >= 0.5;
  const dataStatus = niftyRegime?.dataQuality?.status === "STALE" || !marketService.getFeedStatus().connected || mostlyDegraded ? "STALE" : "LIVE";

  // A personalized scan reads the market on the user's own timeframe too - setups against its signal are held at WATCH -
  // and over the user's own holding period.
  const listed = personalized
    ? rankForShortHold(applyHoldingOutlook(await applyTimeframeSignals(allOpportunities, user.traderType), user.traderType), user.traderType)
    : allOpportunities;
  // Intraday viewers were just re-ordered by hold probability of profit; keep rank in step with the shown order.
  if (personalized) listed.forEach((opp, index) => { opp.rank = index + 1; });
  if (!partial) {
    logFunnel(personalized ? `scan:${userId}` : "scan:shared", {
      traderType: user?.traderType ?? null,
      tracked: trackedSymbols.length,
      scanned: scannedSymbols,
      symbolsReady: symbolsAt(listed, "READY"),
      symbolsWatch: symbolsAt(listed, "WATCH"),
      decisions: tally(symbolDecisions.map((item) => item.decision)),
      noTradeCodes: tally(symbolDecisions.flatMap((item) => item.noTradeCodes ?? [])),
    });
  }

  const summary: RadarSummaryDto = {
    isMarketOpen: isIndianMarketOpen(),
    dataStatus,
    marketBreadth: marketService.getMarketBreadth(),
    marketMode: {
      sentiment: fallbackSentiment,
      condition: fallbackCondition,
      description: `Market is ${fallbackCondition.replace(/_/g, " ").toLowerCase()} with ${fallbackSentiment.toLowerCase()} sentiment`,
    },
    indiaVix: vixDetails,
    majorEventRisk: worldShock ? { active: true, name: worldShock.title, riskLevel: "HIGH", warning: shockText(worldShock) } : {
      active: !!highSeverityEvent,
      name: highSeverityEvent?.name ?? null,
      riskLevel: highSeverityEvent?.riskLevel ?? null,
      warning: highSeverityEvent ? `High impact scheduled event: ${highSeverityEvent.name}` : null,
    },
    optionsEnvironment,
    trackedUnderlyingsCount: trackedSymbols.length,
    totalOpportunitiesFound: listed.length,
    // RadarPage fetches this once and paginates/filters client-side; 300 is
    // a generous ceiling against an unbounded tracked-symbol list.
    topOpportunities: listed.slice(0, 300),
    recentlyInvalidated,
    bestAdvice: selectBestAdvice(assignClusters(listed)),
    safeMode: effectiveSafeMode,
    symbolDecisions,
    lastRecalculated: timestamp,
    lastTrigger: { trigger, symbols: [], at: timestamp },
  };

  // A scan that outlived SCAN_TIMEOUT_MS may finish after a newer one - it must not overwrite it.
  const startedAt = Date.parse(timestamp);
  if (!personalized && startedAt >= appliedFullScanStartedAt) {
    appliedFullScanStartedAt = startedAt;
    latestRadarSummary = summary;
    broadcastSummary(summary);
  }

  return summary;
}

/** Zero-opportunity shell for a cold boot that happens while the market is already closed - no prior snapshot exists yet to freeze. */
function buildEmptySummary(): RadarSummaryDto {
  return {
    isMarketOpen: false,
    dataStatus: "MARKET_CLOSED",
    marketMode: { sentiment: "NEUTRAL", condition: "UNCERTAIN", description: "Market is closed" },
    indiaVix: null,
    majorEventRisk: { active: false, name: null, riskLevel: null, warning: null },
    optionsEnvironment: "MODERATE_VOLATILITY",
    trackedUnderlyingsCount: 0,
    totalOpportunitiesFound: 0,
    topOpportunities: [],
    recentlyInvalidated: [],
    lastRecalculated: new Date().toISOString(),
  };
}

/**
 * Returns latest cached Radar summary or scans immediately if empty.
 *
 * While the market is closed, this never runs the full per-symbol strategy
 * engine. It serves the last real snapshot from while the market was open,
 * explicitly marked as such: `dataStatus: "MARKET_CLOSED"`, its ORIGINAL
 * `lastRecalculated` (never bumped to look fresh), and every opportunity
 * downgraded to STALE so no client can present it as an actionable
 * READY/WATCH setup.
 */
/** Tells every client about a world-news shock the moment it is confirmed (worldNews.service). */
export function announceWorldShock(shock: WorldShock): void {
  broadcastAlert({ id: `world_${shock.key}`, type: "EVENT_ALERT", underlyingSymbol: "MARKET", message: `${shockText(shock)}. If you hold a trade, check its stop-loss.`, timestamp: new Date().toISOString() });
}

/**
 * The last shared scan as-is, without ever starting one - for background
 * readers (locked-trade monitor) that must not trigger a full radar scan.
 * Null before the first scan.
 */
export function peekRadarSummary(): RadarSummaryDto | null {
  return latestRadarSummary;
}

export async function getRadarSummary(userId?: string, options: { maxAgeMs?: number; autoPilot?: boolean } = {}): Promise<RadarSummaryDto> {
  if (!isIndianMarketOpen()) {
    if (!latestRadarSummary) return buildEmptySummary();
    return { ...markSummaryStale(latestRadarSummary, "MARKET_CLOSED"), isMarketOpen: false };
  }

  if (userId) return getPersonalizedSummary(userId, Date.now(), options.maxAgeMs, options.autoPilot);
  if (latestRadarSummary) {
    // The scanner has stopped producing (errors / hung scans) - say so.
    return isCachedSummaryExpired() ? markSummaryStale(latestRadarSummary, "STALE") : latestRadarSummary;
  }
  return scanRadarNow();
}

/**
 * The shared summary as one user may act on it: every setup their account
 * can't take (margin, exposure, per-trade loss limit, capital) moves to
 * `blockedForYou` with the reason - the same checks their opportunity
 * detail page applies, so the list never offers what the detail refuses.
 * Anything that can't be verified (no user, portfolio unavailable) passes
 * through unchanged.
 */
/**
 * What a user may act on (signalQuality B5 / C1), on top of everything else the list applies:
 *  - C1: a multi-leg strategy is research / advanced only - never READY to buy (status WATCH, surface RESEARCH);
 *  - B5: a single-leg setup is READY only with a proven backtest EDGE verdict for its strategy at the viewer's hold
 *    (the bar Auto-Pilot already uses); otherwise it waits at WATCH with the reason.
 * Applied to the user-facing list only - Auto-Pilot's own scan is unchanged. Pure.
 */
export function applyBuySurfaceRules(opps: RankedOpportunityDto[], proven: ProvenStrategies | null): RankedOpportunityDto[] {
  return opps.map((opp) => {
    const buyable = opp.status === "READY" || opp.recommendationState === "QUALIFIED" || opp.recommendationState === "WAIT_CONFIRMATION";
    const demote = (why: string): RankedOpportunityDto => ({
      ...opp,
      status: opp.status === "READY" ? "WATCH" : opp.status,
      recommendationState: opp.recommendationState === "QUALIFIED" || opp.recommendationState === "WAIT_CONFIRMATION" ? "WATCH" : opp.recommendationState,
      heldBack: [...(opp.heldBack ?? []), why],
    });
    if (isResearchOnlyStrategy(opp.legs)) {
      const out = buyable ? demote("Multi-leg strategy - shown for research / advanced study only, not as a trade to take") : { ...opp };
      return { ...out, surface: "RESEARCH" as const };
    }
    if (buyable && edgeGateBlocks(opp.strategy, proven ? proven[scopeOf(opp.underlyingSymbol)] : null)) {
      return { ...demote("No proven profit after costs for this strategy in backtests (no EDGE verdict) - waiting, not a trade to take"), surface: "BUY" as const };
    }
    return { ...opp, surface: "BUY" as const };
  });
}

export async function personalizeSummary(summary: RadarSummaryDto, userId: string, options: { ownScan?: boolean } = {}): Promise<RadarSummaryDto> {
  const out = await personalizeSummaryCore(summary, userId, options);
  if (out.topOpportunities.length === 0) return out;
  try {
    const user = await userRepository.findById(userId);
    const proven = await getProvenStrategies(horizonForTraderType(user?.traderType ?? null)).catch(() => null);
    const listed = applyBestFit(applyBuySurfaceRules(out.topOpportunities, proven), user?.traderType);
    return { ...out, topOpportunities: listed, bestAdvice: selectBestAdvice(assignClusters(listed)) };
  } catch (err) {
    logger.debug({ err, userId }, "Could not apply buy-surface rules");
    // Fail closed on validation/research gating: never leak un-gated READY when user lookup/evidence fails.
    const listed = applyBuySurfaceRules(out.topOpportunities, null);
    return { ...out, topOpportunities: listed, bestAdvice: selectBestAdvice(assignClusters(listed)) };
  }
}

async function personalizeSummaryCore(summary: RadarSummaryDto, userId: string, options: { ownScan?: boolean } = {}): Promise<RadarSummaryDto> {
  if (summary.topOpportunities.length === 0) return summary;
  try {
    const user = await userRepository.findById(userId);
    if (!user) return summary;
    // `ownScan` (the live list): a trader type the shared scan can't serve (its expiries are too short, or it's judged
    // without the five-minute veto) gets its own scan - the same list its REST radar shows.
    if (options.ownScan && summary.dataStatus === "LIVE" && isIndianMarketOpen() && needsOwnScan(summary.topOpportunities, user.traderType)) {
      return await getPersonalizedSummary(userId, Date.now(), OWN_SCAN_LIST_TTL_MS);
    }
    // Broker margin / positions only filter the list when account limits are enforced (env.risk.enforceAccountLimits).
    const risk = env.risk.enforceAccountLimits ? await portfolioRiskService.getRiskContext(userId).catch(() => null) : null;
    const hasTodayFn = Object.prototype.hasOwnProperty.call(trackedTradeRepository, "findTodayEnteredByUser");
    const openTrades = isSchemaCurrent()
      ? (hasTodayFn
          ? await trackedTradeRepository.findTodayEnteredByUser(userId).catch(() => [])
          : await trackedTradeRepository.findOpenByUser(userId).catch(() => []))
      : [];
    const { kept, blocked } = splitForUser(summary.topOpportunities.map((opp) => ({ ...opp })), {
      preferredStrategies: env.risk.applyPreferredStrategies ? user.preferredStrategies ?? [] : [],
      traderType: user.traderType ?? null,
      openTrades: openTrades.map((trade) => ({ underlyingSymbol: trade.underlyingSymbol, strategy: trade.strategy, expiry: trade.expiry, maxLoss: trade.maxLoss, openedAt: trade.openedAt })),
      risk,
      lossLimit: perTradeLossLimit(user.riskLevel),
      riskLevel: user.riskLevel ?? null,
      accountCapital: user.accountCapital ?? null,
      maxRiskPerTradePercent: user.maxRiskPerTradePercent ?? null,
    });
    // Read over the user's own hold - a setup that pays only if held far longer is hidden, with the reason.
    const held = splitByHolding(applyHoldingOutlook(await applyTimeframeSignals(kept, user.traderType), user.traderType));
    // The same expected-edge bar the lock applies over this user's hold - so the list never offers what locking refuses.
    const edged = splitByHoldEdge(held.kept, user.traderType);
    const signalled = rankForShortHold(edged.kept, user.traderType);
    signalled.forEach((opp, index) => {
      opp.rank = index + 1;
    });
    blocked.push(...held.blocked, ...edged.blocked);
    logFunnel(`list:${userId}`, {
      traderType: user.traderType ?? null,
      symbolsReady: symbolsAt(signalled, "READY"),
      symbolsWatch: symbolsAt(signalled, "WATCH"),
      // Numbers masked so "Expires in 24 days" and "Expires in 25 days" count as one reason.
      blocked: tally(blocked.map((item) => item.reason.replace(/[\d.,₹]+/g, "#"))),
    });
    if (blocked.length === 0 && signalled === kept) return summary;
    return { ...summary, topOpportunities: signalled, totalOpportunitiesFound: signalled.length, bestAdvice: selectBestAdvice(assignClusters(signalled)), blockedForYou: blocked.length ? blocked : summary.blockedForYou };
  } catch (err) {
    logger.debug({ err, userId }, "Could not personalize radar summary - sending the shared one");
    return summary;
  }
}

/**
 * A personalized scan runs the full engine for every tracked symbol, so
 * concurrent/rapid requests from one user share one in-flight computation
 * for PERSONALIZED_SUMMARY_TTL_MS instead of each starting their own.
 */
function getPersonalizedSummary(userId: string, now = Date.now(), ttlMs = PERSONALIZED_SUMMARY_TTL_MS, autoPilot = false): Promise<RadarSummaryDto> {
  const key = personalStateKey(userId, autoPilot);
  const hit = personalizedSummaryCache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.summary;

  const summary = scanRadarNow(userId, { autoPilot });
  personalizedSummaryCache.delete(key);
  personalizedSummaryCache.set(key, { at: now, summary });
  // A failed scan must not be served from cache.
  summary.catch(() => {
    if (personalizedSummaryCache.get(key)?.summary === summary) personalizedSummaryCache.delete(key);
  });
  if (personalizedSummaryCache.size > MAX_PERSONALIZED_SUMMARIES_CACHED) {
    const oldest = personalizedSummaryCache.keys().next().value;
    if (oldest !== undefined) personalizedSummaryCache.delete(oldest);
  }
  return summary;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Radar scan exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Starts the continuous background scanning loop.
 *
 * Skips the actual scan entirely outside NSE trading hours - `getRadarSummary`
 * serves the frozen (explicitly stale) last-open snapshot meanwhile.
 */
export function startRadarScanner(intervalMs = 3000): void {
  if (scanTimer) return;

  logger.info({ intervalMs }, "Starting Options Radar background scanner");

  // Restore persisted predictions before the first scan so anything that
  // stopped qualifying while the process was down is invalidated properly.
  const hydrated = hydrateLifecycleState();

  if (isIndianMarketOpen()) {
    hydrated
      .then(() => scanRadarNow())
      .catch((err) => {
        logger.warn({ err }, "Initial radar scan failed");
      });
  } else {
    logger.info("Market is closed - radar scanner will idle until the next session");
  }

  // The summary clients were last told is stale - told once per summary, while a slow scan holds the lock.
  let staleAnnouncedFor: RadarSummaryDto | null = null;
  const announceIfStale = () => {
    if (!latestRadarSummary || staleAnnouncedFor === latestRadarSummary || !isCachedSummaryExpired()) return;
    staleAnnouncedFor = latestRadarSummary;
    broadcastSummary(markSummaryStale(latestRadarSummary, "STALE"));
  };

  scanTimer = setInterval(async () => {
    if (!isIndianMarketOpen()) return;
    if (isScanning) {
      // Clients only hear from the radar when a scan succeeds - while one runs long, tell them what they hold isn't live.
      announceIfStale();
      return;
    }
    isScanning = true;
    const scan = hydrated.then(() => scanRadarNow());
    // The lock is held until this scan really settles (or SCAN_HARD_RELEASE_MS for a hung one) - never just until the
    // timeout below, which would start a second full scan next to a slow one.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(hardRelease);
      isScanning = false;
    };
    const hardRelease = setTimeout(() => {
      logger.warn({ afterMs: SCAN_HARD_RELEASE_MS }, "Radar scan still running - releasing the scanner lock");
      release();
    }, SCAN_HARD_RELEASE_MS);
    hardRelease.unref?.();
    void scan.then(release, release);
    try {
      await withTimeout(scan, SCAN_TIMEOUT_MS);
    } catch (err) {
      logger.warn({ err }, "Periodic radar scan iteration error");
      announceIfStale();
    }
  }, intervalMs);
}

/**
 * Stops the continuous background scanner
 */
export function stopRadarScanner(): void {
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
    logger.info("Stopped Options Radar background scanner");
  }
}

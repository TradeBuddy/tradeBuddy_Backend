import type { TraderType } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { isIndianMarketOpen } from "../utils/marketHours.js";
import type { CandleInterval } from "../constants/candleIntervals.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import type { RankedOpportunityDto } from "../models/radar.model.js";
import type { ScoredOpportunityDto } from "../models/strategy.model.js";
import { syncHistoricalCandles } from "./candleSync.service.js";
import type { SignalSide, SignalStrategyId } from "./candleSignals.js";
import { strategyBias } from "./strategyCatalog.js";
import { opportunityRadarStatus } from "./radarOutput.js";
import { liveBarStore, type Bar } from "./intradayBars.service.js";
import { getActiveConfig } from "./strategyConfig.service.js";
import {
  DEFAULT_TIMEFRAME_PROFILES,
  TIMEFRAME_KEYS,
  TIMEFRAME_LOOKBACK_DAYS,
  TRADER_RULES,
  intervalLabel,
  resolveTimeframeProfile,
  type Timeframe,
  type TimeframeProfile,
  type TimeframeProfileOverrides,
} from "./traderProfile.js";
import {
  MIN_ANALYSIS_BARS,
  analyzeTimeframe,
  barCloseTime,
  decideTimeframes,
  type TfBar,
  type TimeframeAnalysis,
  type TimeframeDecision,
  type TimeframeRoles,
  type TradeDirection,
} from "./timeframeAnalysis.js";

/**
 * The user's own timeframes (trader type -> primary / confirmation / entry,
 * traderProfile.ts) read against each radar setup's direction.
 *
 * Holds back only, never promotes: a READY setup that the timeframes don't
 * call BUY is held at WATCH with the reason; the options engine's own gates
 * (expiry, liquidity, risk, costs) still decide everything else. Analyses
 * use closed candles from the store - the live price only says whether the
 * developing bar is turning - and are cached per symbol and timeframe, so
 * many users on the same profile share one read.
 */

export type TimeframeFit = "AGREES" | "AGAINST" | "NEUTRAL" | "UNKNOWN";

/** The entry trigger on the user's entry timeframe (kept for the radar row's one-line read). */
export interface TimeframeSignalDto {
  interval: Timeframe;
  /** "5m", "4h", "1D". */
  intervalLabel: string;
  strategy: SignalStrategyId;
  strategyLabel: string;
  /** The strategy's position on CLOSED candles. Null = no signal yet (too little history). */
  side: SignalSide | null;
  /** Start of the closed bar the signal fired on. */
  since: string | null;
  price: number | null;
  /** Closed bars since it fired (0 = the last closed bar). */
  barsAgo: number | null;
  reason: string | null;
  /** The developing bar points the other way - a flip that only counts once that bar closes. */
  forming: SignalSide | null;
  /** Entry candles are behind / unusable - shown, not acted on. */
  lagging: boolean;
  fit: TimeframeFit;
}

export type TimeframeRole = "primary" | "confirmation" | "entry";

export interface MultiTimeframeDto {
  traderType: TraderType;
  traderLabel: string;
  horizon: string;
  profile: Pick<TimeframeProfile, "primary" | "confirmation" | "entry" | "entryStrategy" | "entryConfirmBars" | "confirmationConflict">;
  timeframes: Array<TimeframeAnalysis & { role: TimeframeRole }>;
  /** Judged for buying the underlying (want UP); `bias` says which way the horizon leans either way. */
  decision: TimeframeDecision;
  /** When it was read. */
  asOf: string;
  /** An admin override for this type was ignored (why). */
  profileProblem: string | null;
}

/** Per radar row: the decision for that setup's direction plus a compact timeframe line - the full read is GET /radar/timeframes/:symbol. */
export interface SetupTimeframeDto {
  traderType: TraderType;
  horizon: string;
  timeframes: Array<{ role: TimeframeRole; label: string; trend: TimeframeAnalysis["trend"]; strength: TimeframeAnalysis["strength"]; status: TimeframeAnalysis["quality"]["status"]; lastClosedAt: string | null }>;
  /** Null for a setup with no direction (range, volatility, hedge) - the timeframes have nothing to time. */
  decision: TimeframeDecision | null;
}

const MINUTE = 60_000;
const SOURCE: Partial<Record<Timeframe, CandleInterval>> = { "4hour": "1hour" };
const sourceOf = (tf: Timeframe): CandleInterval => SOURCE[tf] ?? (tf as CandleInterval);
const ANALYSIS_CACHE_MS = 15_000;
/** Most a refresh of one symbol's candles may wait - the periodic candle job covers the slow timeframes anyway. */
const MAX_REFRESH_MS = 15 * MINUTE;
/** A deep (history) fetch that still left too few bars - a new listing - isn't retried for this long. */
const DEEP_RETRY_MS = 6 * 60 * MINUTE;

const analysisCache = new Map<string, { at: number; analysis: TimeframeAnalysis }>();
const lastRefresh = new Map<string, number>();
const refreshQueue: Array<{ key: string; instrumentKey: string; interval: CandleInterval; fromDate: Date | null; done: () => void }> = [];
const pendingRefresh = new Map<string, Promise<void>>();
const lastQuality = new Map<string, string>();
const lastVerdict = new Map<string, string>();
let draining = false;

/** Test hook. */
export function resetTimeframeSignalState(): void {
  analysisCache.clear();
  lastRefresh.clear();
  refreshQueue.length = 0;
  pendingRefresh.clear();
  lastQuality.clear();
  lastVerdict.clear();
  draining = false;
}

/**
 * Stored candles only move every CANDLE_SYNC_INTERVAL_MS (15 min) - far too slow for 1m/5m reads. A symbol a
 * user's radar is reading on such a timeframe gets its candles pulled again once per bar (at most every minute),
 * one symbol at a time so a scalper's radar can't burst the broker's rate limit. `fromDate`: a history fetch for
 * a timeframe with too few bars. Resolves when that refresh is done (at once when it isn't due).
 */
function scheduleRefresh(instrumentKey: string, interval: CandleInterval, fromDate: Date | null, now: number): Promise<void> {
  const key = `${instrumentKey}|${interval}${fromDate ? "|deep" : ""}`;
  const pending = pendingRefresh.get(key);
  if (pending) return pending;
  const barMs = (interval === "day" || interval === "week" || interval === "month" ? 1440 : Number.parseInt(interval, 10) * (interval.endsWith("hour") ? 60 : 1)) * MINUTE;
  const every = fromDate ? DEEP_RETRY_MS : Math.min(MAX_REFRESH_MS, Math.max(MINUTE, barMs));
  if (now - (lastRefresh.get(key) ?? 0) < every) return Promise.resolve();
  lastRefresh.set(key, now);
  const promise = new Promise<void>((done) => refreshQueue.push({ key, instrumentKey, interval, fromDate, done }));
  pendingRefresh.set(key, promise);
  if (!draining) void drainRefreshQueue();
  return promise;
}

async function drainRefreshQueue(): Promise<void> {
  draining = true;
  try {
    while (refreshQueue.length > 0) {
      const job = refreshQueue.shift()!;
      try {
        const connection = await connectionRepository.findAnyConnected().catch(() => null);
        if (connection) {
          await syncHistoricalCandles(job.instrumentKey, job.interval, connection.accessToken, job.fromDate ? { fromDate: job.fromDate } : undefined).catch((error) =>
            logger.warn({ error, instrumentKey: job.instrumentKey, interval: job.interval }, "Timeframe candle refresh failed")
          );
        }
      } finally {
        pendingRefresh.delete(job.key);
        job.done();
      }
    }
  } finally {
    draining = false;
  }
}

/** Minute intervals whose live-bar buckets (epoch-aligned) coincide with the exchange's 09:15-anchored candles. */
const LIVE_BAR_MINUTES: Partial<Record<CandleInterval, number>> = { "1minute": 1, "3minute": 3, "5minute": 5, "15minute": 15 };

/**
 * Stored candles extended with the closed bars built from live ticks since the last stored one. Stored 1m/5m candles
 * come from a REST refresh queue that serves one symbol at a time; with many scalper/intraday accounts it fell 8+
 * minutes behind (2 Nov: NIFTY's 1m read STALE, every intraday decision AVOID) while the feed itself was ~2s behind.
 * The bar still forming is never added. Pure.
 */
export function mergeLiveBars(stored: TfBar[], live: Bar[], minutes: number, now: number): TfBar[] {
  const barMs = minutes * MINUTE;
  const lastStored = stored.length ? stored[stored.length - 1].timestamp.getTime() : Number.NEGATIVE_INFINITY;
  const fresh = live
    .filter((bar) => bar.t > lastStored && bar.t + barMs <= now)
    .map((bar): TfBar => ({ timestamp: new Date(bar.t), open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume }));
  return fresh.length ? [...stored, ...fresh] : stored;
}

async function loadSource(instrumentId: string, tf: Timeframe, now: number, instrumentKey?: string): Promise<TfBar[]> {
  const from = new Date(now - TIMEFRAME_LOOKBACK_DAYS[tf] * 1440 * MINUTE);
  const stored = (await candleRepository.findRange(instrumentId, sourceOf(tf), from, new Date(now))).map((row) => ({
    timestamp: row.timestamp,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: row.volume === null || row.volume === undefined ? null : Number(row.volume),
  }));
  const minutes = LIVE_BAR_MINUTES[sourceOf(tf)];
  return minutes && instrumentKey ? mergeLiveBars(stored, liveBarStore.getBars(instrumentKey, minutes, now), minutes, now) : stored;
}

/**
 * One timeframe of one symbol as of `now`. `wait`: when the stored candles are behind, wait for the refresh
 * before reading (recording a decision) instead of reading what's there (a live radar view).
 */
async function timeframeAnalysis(
  instrument: { id: string; instrumentKey: string; symbol: string },
  tf: Timeframe,
  strategy: SignalStrategyId | undefined,
  livePrice: number | null,
  now: number,
  wait: boolean
): Promise<TimeframeAnalysis> {
  const cacheKey = `${instrument.symbol}|${tf}|${strategy ?? ""}`;
  const hit = wait ? undefined : analysisCache.get(cacheKey);
  if (hit && now - hit.at < ANALYSIS_CACHE_MS) return hit.analysis;

  const open = isIndianMarketOpen(new Date(now));
  let source = await loadSource(instrument.id, tf, now, instrument.instrumentKey);
  const lastSourceEnd = source.length ? barCloseTime(sourceOf(tf), source[source.length - 1].timestamp.getTime()) : null;
  const thin = source.length < MIN_ANALYSIS_BARS * (tf === "4hour" ? 4 : 1);
  const due = thin
    ? scheduleRefresh(instrument.instrumentKey, sourceOf(tf), new Date(now - TIMEFRAME_LOOKBACK_DAYS[tf] * 1440 * MINUTE), now)
    : open && lastSourceEnd !== null && lastSourceEnd <= now
      ? scheduleRefresh(instrument.instrumentKey, sourceOf(tf), null, now)
      : null;
  if (due && wait) {
    await due;
    source = await loadSource(instrument.id, tf, now, instrument.instrumentKey);
  }

  const analysis = analyzeTimeframe(tf, source, { now, signalStrategy: strategy, livePrice: open ? livePrice : null });
  const qualityKey = `${instrument.symbol}|${tf}`;
  const status = `${analysis.quality.status}:${analysis.quality.issues.join("|")}`;
  if (!wait && lastQuality.get(qualityKey) !== status) {
    const fields = { symbol: instrument.symbol, timeframe: tf, status: analysis.quality.status, issues: analysis.quality.issues, lastClosedAt: analysis.lastClosedAt };
    if (analysis.quality.status === "OK") {
      if (lastQuality.has(qualityKey)) logger.info(fields, "Timeframe data quality recovered");
    } else logger.warn(fields, "Timeframe data quality problem");
    lastQuality.set(qualityKey, status);
  }
  if (!wait) analysisCache.set(cacheKey, { at: now, analysis });
  return analysis;
}

async function adminOverrides(): Promise<TimeframeProfileOverrides | null> {
  try {
    return (await getActiveConfig()).timeframeProfiles ?? null;
  } catch {
    return null;
  }
}

type RolesMemo = Map<string, Promise<TimeframeAnalysis>>;

/** The three role analyses of one profile for one symbol; `memo` shares identical reads across profiles in one pass. */
async function rolesFor(
  instrument: { id: string; instrumentKey: string; symbol: string },
  profile: TimeframeProfile,
  livePrice: number | null,
  now: number,
  wait: boolean,
  memo: RolesMemo = new Map()
): Promise<TimeframeRoles> {
  const read = (tf: Timeframe, strategy?: SignalStrategyId) => {
    const key = `${tf}|${strategy ?? ""}`;
    if (!memo.has(key)) memo.set(key, timeframeAnalysis(instrument, tf, strategy, livePrice, now, wait));
    return memo.get(key)!;
  };
  const [primary, confirmation, entry] = await Promise.all([read(profile.primary), read(profile.confirmation), read(profile.entry, profile.entryStrategy)]);
  return { primary, confirmation, entry };
}

/** One structured log line whenever a symbol's decision for a profile and direction changes - not on every scan. */
function logDecision(symbol: string, traderType: TraderType, scope: string, decision: TimeframeDecision, roles: TimeframeRoles): void {
  const key = `${symbol}|${traderType}|${scope}`;
  const fingerprint = `${decision.verdict}|${decision.gate ?? ""}`;
  const previous = lastVerdict.get(key);
  if (previous === fingerprint) return;
  lastVerdict.set(key, fingerprint);
  logger.info(
    {
      symbol,
      traderType,
      scope,
      verdict: decision.verdict,
      previous: previous?.split("|")[0] ?? null,
      gate: decision.gate,
      restriction: decision.restriction,
      bias: decision.bias,
      alignment: decision.alignment,
      score: decision.score,
      conflicts: decision.conflicting.length,
      candles: { primary: roles.primary.lastClosedAt, confirmation: roles.confirmation.lastClosedAt, entry: roles.entry.lastClosedAt },
    },
    "Timeframe decision changed"
  );
}

/** A setup's direction for the timeframes: bullish UP, bearish DOWN, none for range / volatility / hedge. */
function setupDirection(strategy: RankedOpportunityDto["strategy"]): TradeDirection | null {
  const bias = strategyBias(strategy);
  return bias === "UP" || bias === "DOWN" ? bias : null;
}

/** The timeframes say BUY but the options engine hasn't qualified the setup - its gates win. */
function withEngine(decision: TimeframeDecision, engineReady: boolean, engineState: string): TimeframeDecision {
  if (decision.verdict !== "BUY" || engineReady) return decision;
  return { ...decision, verdict: "WATCH", gate: "ENGINE", restriction: "TEMPORARY", summary: `Timeframes agree, but the options engine has this setup at ${engineState.toLowerCase()} - its liquidity, risk and cost checks haven't passed`, confirmWhen: [...decision.confirmWhen, "The options engine qualifying the setup"] };
}

/** "Held at Watch for your Swing Trader timeframes: ..." - the line added to a held setup's heldBack. */
export function holdReason(decision: TimeframeDecision, traderType: TraderType): string {
  const label = TRADER_RULES[traderType].label;
  return decision.verdict === "AVOID" ? `Avoid for your ${label} timeframes: ${decision.summary}` : `Held at Watch for your ${label} timeframes: ${decision.summary}`;
}

/** AGREES / AGAINST of a directional setup with a closed-candle signal; range, volatility and hedge setups have no side to agree with. */
export function timeframeFit(strategy: RankedOpportunityDto["strategy"], signal: { side: SignalSide | null; lagging: boolean } | null): TimeframeFit {
  const bias = strategyBias(strategy);
  if (bias !== "UP" && bias !== "DOWN") return "NEUTRAL";
  if (!signal?.side || signal.lagging) return "UNKNOWN";
  return (bias === "UP") === (signal.side === "BUY") ? "AGREES" : "AGAINST";
}

function entrySignalDto(entry: TimeframeAnalysis, strategy: RankedOpportunityDto["strategy"]): TimeframeSignalDto | undefined {
  if (!entry.signal) return undefined;
  const { signal } = entry;
  const lagging = !entry.quality.usable;
  return {
    interval: entry.timeframe,
    intervalLabel: entry.label,
    strategy: signal.strategy,
    strategyLabel: signal.strategyLabel,
    side: signal.side,
    since: signal.since,
    price: signal.price,
    barsAgo: signal.heldBars === null ? null : signal.heldBars - 1,
    reason: signal.reason,
    forming: signal.forming,
    lagging,
    fit: timeframeFit(strategy, { side: signal.side, lagging }),
  };
}

const ROLES: TimeframeRole[] = ["primary", "confirmation", "entry"];

function compactRoles(roles: TimeframeRoles): SetupTimeframeDto["timeframes"] {
  return ROLES.map((role) => ({ role, label: roles[role].label, trend: roles[role].trend, strength: roles[role].strength, status: roles[role].quality.status, lastClosedAt: roles[role].lastClosedAt }));
}

/**
 * The full multi-timeframe read of one symbol for one trader type - what the instrument page's recommendation
 * card shows. Null when the symbol isn't a known instrument.
 */
export async function multiTimeframeFor(symbol: string, traderType: TraderType, livePrice: number | null, now = Date.now(), options: { overrides?: TimeframeProfileOverrides | null } = {}): Promise<MultiTimeframeDto | null> {
  const instrument = await instrumentRepository.findBySymbol(symbol);
  if (!instrument) return null;
  const { profile, problem } = resolveTimeframeProfile(traderType, options.overrides !== undefined ? options.overrides : await adminOverrides());
  const roles = await rolesFor(instrument, profile, livePrice, now, false);
  const decision = decideTimeframes(profile, roles, "UP");
  logDecision(symbol, traderType, "UNDERLYING", decision, roles);
  return {
    traderType,
    traderLabel: TRADER_RULES[traderType].label,
    horizon: profile.horizon,
    profile: { primary: profile.primary, confirmation: profile.confirmation, entry: profile.entry, entryStrategy: profile.entryStrategy, entryConfirmBars: profile.entryConfirmBars, confirmationConflict: profile.confirmationConflict },
    timeframes: ROLES.map((role) => ({ ...roles[role], role })),
    decision,
    asOf: new Date(now).toISOString(),
    profileProblem: problem,
  };
}

/** Every trader type's resolved profile (defaults + admin overrides) - for the preferences page. */
export async function timeframeProfiles(): Promise<Array<{ traderType: TraderType; label: string } & TimeframeProfile & { labels: Record<TimeframeRole, string>; problem: string | null }>> {
  const overrides = await adminOverrides();
  return (Object.keys(DEFAULT_TIMEFRAME_PROFILES) as TraderType[]).map((traderType) => {
    const { profile, problem } = resolveTimeframeProfile(traderType, overrides);
    return { traderType, label: TRADER_RULES[traderType].label, ...profile, labels: { primary: intervalLabel(profile.primary), confirmation: intervalLabel(profile.confirmation), entry: intervalLabel(profile.entry) }, problem };
  });
}

/**
 * Each setup with this user's timeframe decision; a READY setup the timeframes don't call BUY is held at WATCH
 * with the reason. Setups already read are left alone, so a summary personalized twice isn't held twice. Returns
 * new objects - the shared summary other users see is never touched. No trader type (not chosen) = unchanged.
 */
export async function applyTimeframeSignals(opportunities: RankedOpportunityDto[], traderType: TraderType | null | undefined, now = Date.now()): Promise<RankedOpportunityDto[]> {
  if (!traderType || opportunities.length === 0) return opportunities;
  const { profile } = resolveTimeframeProfile(traderType, await adminOverrides());
  const symbols = [...new Set(opportunities.filter((opp) => !opp.multiTimeframe).map((opp) => opp.underlyingSymbol))];
  const rolesBySymbol = new Map<string, TimeframeRoles | null>();
  await Promise.all(
    symbols.map(async (symbol) => {
      const spot = opportunities.find((opp) => opp.underlyingSymbol === symbol)?.spotPrice ?? null;
      try {
        const instrument = await instrumentRepository.findBySymbol(symbol);
        rolesBySymbol.set(symbol, instrument ? await rolesFor(instrument, profile, spot, now, false) : null);
      } catch (error) {
        logger.debug({ error, symbol }, "Timeframe analysis unavailable");
        rolesBySymbol.set(symbol, null);
      }
    })
  );

  return opportunities.map((opp) => {
    if (opp.multiTimeframe) return opp;
    const roles = rolesBySymbol.get(opp.underlyingSymbol);
    if (!roles) return opp;
    const want = setupDirection(opp.strategy);
    const decision = want ? withEngine(decideTimeframes(profile, roles, want), opp.status === "READY", opp.status) : null;
    if (decision) logDecision(opp.underlyingSymbol, traderType, opp.strategy, decision, roles);
    const next: RankedOpportunityDto = {
      ...opp,
      multiTimeframe: { traderType, horizon: profile.horizon, timeframes: compactRoles(roles), decision },
      timeframeSignal: entrySignalDto(roles.entry, opp.strategy),
    };
    if (decision && decision.verdict !== "BUY" && opp.status === "READY") {
      next.status = "WATCH";
      next.recommendationState = "WATCH";
      next.heldBack = [...(opp.heldBack ?? []), holdReason(decision, traderType)];
    }
    return next;
  });
}

/**
 * The same hold for one stock's detail evaluation (findOpportunity for this user), so its page never calls Ready
 * what the user's radar list holds at Watch.
 */
export async function holdDetailForTimeframe<T extends { opportunities: ScoredOpportunityDto[]; radarStatus?: ScoredOpportunityDto["radarStatus"] }>(
  result: T,
  symbol: string,
  traderType: TraderType | null | undefined,
  livePrice: number | null,
  now = Date.now()
): Promise<T> {
  if (!traderType || result.opportunities.length === 0) return result;
  const instrument = await instrumentRepository.findBySymbol(symbol).catch(() => null);
  if (!instrument) return result;
  const { profile } = resolveTimeframeProfile(traderType, await adminOverrides());
  const roles = await rolesFor(instrument, profile, livePrice, now, false).catch(() => null);
  if (!roles) return result;
  const opportunities = result.opportunities.map((opp) => {
    const want = setupDirection(opp.strategy);
    const qualified = opp.recommendationState === "QUALIFIED";
    const decision = want ? withEngine(decideTimeframes(profile, roles, want), qualified, opp.recommendationState ?? "WATCH") : null;
    const next: ScoredOpportunityDto & { timeframeSignal?: TimeframeSignalDto; multiTimeframe?: SetupTimeframeDto } = {
      ...opp,
      multiTimeframe: { traderType, horizon: profile.horizon, timeframes: compactRoles(roles), decision },
      timeframeSignal: entrySignalDto(roles.entry, opp.strategy),
    };
    if (decision && decision.verdict !== "BUY" && qualified) {
      next.status = "WATCH";
      next.recommendationState = "WATCH";
      next.radarStatus = opportunityRadarStatus("WATCH");
      next.heldBack = [...(opp.heldBack ?? []), holdReason(decision, traderType)];
      next.entryTrigger = `WAIT - do not enter until: ${next.heldBack.join("; ")}.`;
    }
    return next;
  });
  return { ...result, opportunities, radarStatus: opportunityRadarStatus(opportunities[0].recommendationState) };
}

/** What a prediction stores per trader type: the decision and the exact candles it rested on. */
export type RecordedProfileDecision = {
  verdict: TimeframeDecision["verdict"];
  gate: TimeframeDecision["gate"];
  bias: TimeframeDecision["bias"];
  alignment: TimeframeDecision["alignment"];
  score: number;
  candles: Record<TimeframeRole, { timeframe: Timeframe; lastClosedAt: string | null; status: TimeframeAnalysis["quality"]["status"] }>;
};

export type RecordedTimeframeFits = Record<string, TimeframeFit | Record<string, RecordedProfileDecision>> & { profiles?: Record<string, RecordedProfileDecision> };

/**
 * How a new paper prediction fit every trader type's timeframes when it appeared - the entry trigger per
 * TIMEFRAME_KEYS (legacy keys) plus each profile's full decision under `profiles`, with the source candle times.
 * Recorded for every type, not the viewer's, so a user changing type never rewrites history and the settled
 * results can compare profiles. Default profiles (admin overrides change live advice, not the research record).
 * Null for setups with no direction.
 */
export async function timeframeFitsAt(symbol: string, strategy: RankedOpportunityDto["strategy"], at: number): Promise<RecordedTimeframeFits | null> {
  const want = setupDirection(strategy);
  if (!want) return null;
  const instrument = await instrumentRepository.findBySymbol(symbol);
  if (!instrument) return null;
  const memo: RolesMemo = new Map();
  const fits: RecordedTimeframeFits = {};
  const profiles: Record<string, RecordedProfileDecision> = {};
  for (const traderType of Object.keys(DEFAULT_TIMEFRAME_PROFILES) as TraderType[]) {
    const profile = DEFAULT_TIMEFRAME_PROFILES[traderType];
    const roles = await rolesFor(instrument, profile, null, at, true, memo);
    const decision = decideTimeframes(profile, roles, want);
    profiles[traderType] = {
      verdict: decision.verdict,
      gate: decision.gate,
      bias: decision.bias,
      alignment: decision.alignment,
      score: decision.score,
      candles: Object.fromEntries(ROLES.map((role) => [role, { timeframe: roles[role].timeframe, lastClosedAt: roles[role].lastClosedAt, status: roles[role].quality.status }])) as RecordedProfileDecision["candles"],
    };
    const key = `${profile.entry}:${profile.entryStrategy}`;
    if (TIMEFRAME_KEYS.includes(key) && !(key in fits)) fits[key] = entrySignalDto(roles.entry, strategy)?.fit ?? "UNKNOWN";
  }
  fits.profiles = profiles;
  return fits;
}

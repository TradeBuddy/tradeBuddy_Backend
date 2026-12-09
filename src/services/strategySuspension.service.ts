import { prisma } from "../config/database.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import {
  DEFAULT_BREAKER_LIMITS,
  entryDecision,
  evaluateCircuitBreakers,
  istPeriodStart,
  signalOutcomes,
  nextLifecycleState,
  type BreakerLimits,
  type BreakerTrade,
  type BreakerTrip,
  type EntryDecision,
  type LifecycleEvent,
  type LifecycleState,
  LIFECYCLE_STATES,
} from "./circuitBreaker.js";

/**
 * I/O around circuitBreaker.ts for auto-pilot (V2.3 AP-07 / AP-08; added 2026-12-09).
 *
 * Lifecycle history is the append-only FuturesStrategyPromotion table under profile OPTIONS_AUTOPILOT (no schema
 * change; futures readers key by their own profiles). Administrator notifications are FuturesStrategyAlert rows, one
 * per strategy, rule and IST day. Fails CLOSED for new entries: if the breaker inputs cannot be read, nothing new is
 * bought this pass - open positions are never touched here.
 */

export const LIFECYCLE_PROFILE = "OPTIONS_AUTOPILOT";
/** Strategy versions of the auto-pilot experiments; bump when an entry/exit rule changes (approval is per version). */
export const AUTOPILOT_STRATEGY_VERSIONS: Readonly<Record<string, number>> = Object.freeze({ GAP_FADE: 1, MIDDAY_MOMENTUM: 1, INDICATOR: 1 });
const LOOKBACK_MS = 60 * 86_400_000;

export const strategyKeyOf = (source: string) => `${source}@v${AUTOPILOT_STRATEGY_VERSIONS[source] ?? 1}`;

export function breakerLimits(): BreakerLimits {
  const raw = env.autoPilot.circuitBreakerLimitsJson;
  if (!raw) return { ...DEFAULT_BREAKER_LIMITS, dailyLossPct: env.autoPilot.dailyLossPercent };
  try {
    const parsed = JSON.parse(raw) as Partial<BreakerLimits>;
    const out = { ...DEFAULT_BREAKER_LIMITS, dailyLossPct: env.autoPilot.dailyLossPercent };
    for (const key of Object.keys(out) as Array<keyof BreakerLimits>) if (typeof parsed[key] === "number" && Number.isFinite(parsed[key]) && (parsed[key] as number) > 0) out[key] = parsed[key] as number;
    return out;
  } catch {
    logger.warn("CIRCUIT_BREAKER_LIMITS_JSON is not valid JSON - using defaults");
    return { ...DEFAULT_BREAKER_LIMITS, dailyLossPct: env.autoPilot.dailyLossPercent };
  }
}

export interface StoredLifecycle {
  state: LifecycleState;
  version: number;
  since: number;
}

/** Latest lifecycle row per strategy key (strategy@vN). Missing = ACTIVE since the lookback start. */
export async function loadLifecycles(): Promise<Map<string, StoredLifecycle>> {
  const rows = await prisma.futuresStrategyPromotion.findMany({ where: { profile: LIFECYCLE_PROFILE }, orderBy: { createdAt: "desc" }, take: 500 });
  const out = new Map<string, StoredLifecycle>();
  for (const row of rows) {
    const key = `${row.strategyId}@v${row.strategyVersion}`;
    if (out.has(key) || !(LIFECYCLE_STATES as readonly string[]).includes(row.toState)) continue;
    out.set(key, { state: row.toState as LifecycleState, version: row.strategyVersion, since: row.createdAt.getTime() });
  }
  return out;
}

/** Apply a lifecycle event (validated by nextLifecycleState) and record it with the reason and actor. */
export async function transitionStrategy(strategyId: string, event: LifecycleEvent, reason: string, evidence?: Record<string, unknown>): Promise<{ ok: true; to: LifecycleState; changed: boolean } | { ok: false; error: string }> {
  const version = AUTOPILOT_STRATEGY_VERSIONS[strategyId] ?? 1;
  const current = (await loadLifecycles()).get(`${strategyId}@v${version}`)?.state ?? "ACTIVE";
  const next = nextLifecycleState(current, event);
  if ("error" in next) return { ok: false, error: next.error };
  if (next.to === current) return { ok: true, to: current, changed: false };
  await prisma.futuresStrategyPromotion.create({ data: { strategyId, strategyVersion: version, profile: LIFECYCLE_PROFILE, side: "BUY", fromState: current, toState: next.to, reason, actor: event.actor, evidence: (evidence ?? undefined) as never } });
  return { ok: true, to: next.to, changed: true };
}

const toBreakerTrade = (row: Awaited<ReturnType<typeof trackedTradeRepository.findClosedForBreakers>>[number]): BreakerTrade | null =>
  row.closedAt && row.realizedPnl !== null
    ? { strategy: row.sourceStrategy ?? row.strategy, symbol: row.underlyingSymbol, closedAt: row.closedAt.getTime(), netPnl: row.realizedPnl, estimatedCost: row.chargesEstimate, actualCost: null }
    : null;

export interface PassBreakers {
  lifecycles: Map<string, StoredLifecycle>;
  /** Strategy-scope trades since each strategy's last reactivation (all users). */
  strategyTrades: Record<string, BreakerTrade[]>;
  /** Strategy trips already recorded this pass (persist once per pass). */
  recorded: Set<string>;
}

/** Once per auto-pilot pass: lifecycles and strategy-scope statistics shared by every account. */
export async function loadPassBreakers(now: number): Promise<PassBreakers> {
  const lifecycles = await loadLifecycles();
  const sources = Object.keys(AUTOPILOT_STRATEGY_VERSIONS);
  const rows = await trackedTradeRepository.findClosedForBreakers({ since: new Date(now - LOOKBACK_MS), sources });
  const strategyTrades: Record<string, BreakerTrade[]> = {};
  for (const source of sources) {
    const key = strategyKeyOf(source);
    const life = lifecycles.get(key);
    // Count only trades after the latest return to ACTIVE - an approved reactivation starts a clean record.
    const since = life && life.state === "ACTIVE" ? life.since : 0;
    // One outcome per signal: N accounts taking the same signal are one strategy decision (median net).
    const own = rows.filter((r) => r.sourceStrategy === source && (r.closedAt?.getTime() ?? 0) >= since);
    strategyTrades[key] = signalOutcomes(own.flatMap((r) => {
      const t = toBreakerTrade(r);
      return t ? [{ ...t, openedAt: r.openedAt.getTime() }] : [];
    }));
  }
  return { lifecycles, strategyTrades, recorded: new Set() };
}

/** This account's trips now (account, instrument, strategy, global scopes). */
export async function accountTrips(user: { id: string; accountCapital: number | null }, openNet: number, pass: PassBreakers, now: number, extra: { exposureBreaches?: string[]; dataQualityFailures?: string[] } = {}): Promise<BreakerTrip[]> {
  const since = new Date(Math.min(istPeriodStart(now, "MONTH"), istPeriodStart(now, "WEEK")));
  const own = (await trackedTradeRepository.findClosedForBreakers({ since, userId: user.id })).map(toBreakerTrade).filter((t): t is BreakerTrade => t !== null);
  return evaluateCircuitBreakers({
    now,
    accountKey: user.id,
    capital: user.accountCapital,
    fallbackCapital: env.risk.paperFund,
    accountTrades: own,
    openNet,
    strategyTrades: pass.strategyTrades,
    // Experiments trade 1 lot per account: the strategy drawdown limit is a % of the paper fund, the same for everyone.
    strategyReferenceCapital: env.risk.paperFund,
    emergencyStop: env.autoPilot.emergencyStop,
    exposureBreaches: extra.exposureBreaches,
    dataQualityFailures: extra.dataQualityFailures,
    limits: breakerLimits(),
  });
}

/**
 * Entry decision for one candidate, honouring AUTO_PILOT_CIRCUIT_BREAKERS (ENFORCE / OBSERVE / OFF). A STRATEGY-scope
 * SUSPEND trip is persisted once (ACTIVE/DEGRADED -> SUSPENDED by "circuit-breaker") with an administrator alert;
 * a DEGRADE trip moves ACTIVE -> DEGRADED. Never reactivates.
 */
export async function decideEntry(trips: BreakerTrip[], pass: PassBreakers, entry: { accountKey: string; source: string; symbol: string }, now: number): Promise<EntryDecision> {
  const strategyKey = strategyKeyOf(entry.source);
  const stored = pass.lifecycles.get(strategyKey)?.state ?? null;
  const decision = entryDecision(trips, stored, { accountKey: entry.accountKey, strategyKey, symbol: entry.symbol });
  for (const trip of trips.filter((t) => t.scope === "STRATEGY" && t.key === strategyKey)) {
    const marker = `${strategyKey}|${trip.rule}|${trip.severity}`;
    if (pass.recorded.has(marker) || env.autoPilot.circuitBreakers !== "ENFORCE") continue;
    pass.recorded.add(marker);
    try {
      const result = await transitionStrategy(entry.source, { kind: trip.severity === "SUSPEND" ? "SUSPEND" : "DEGRADE", actor: "circuit-breaker" }, `Circuit breaker ${trip.rule}: ${trip.detail}`, { trip });
      if (result.ok && result.changed) {
        pass.lifecycles.set(strategyKey, { state: result.to, version: AUTOPILOT_STRATEGY_VERSIONS[entry.source] ?? 1, since: now });
        const day = new Date(now + 330 * 60_000).toISOString().slice(0, 10);
        const dedupeKey = `${LIFECYCLE_PROFILE}:${strategyKey}:${trip.rule}:${day}`;
        await prisma.futuresStrategyAlert.upsert({
          where: { dedupeKey },
          create: { dedupeKey, strategyId: entry.source, strategyVersion: AUTOPILOT_STRATEGY_VERSIONS[entry.source] ?? 1, profile: LIFECYCLE_PROFILE, side: "BUY", kind: trip.severity === "SUSPEND" ? "CIRCUIT_BREAKER_SUSPENDED" : "CIRCUIT_BREAKER_DEGRADED", severity: trip.severity === "SUSPEND" ? "HIGH" : "MEDIUM", message: `${strategyKey}: ${trip.rule} - ${trip.detail}. New entries ${trip.severity === "SUSPEND" ? "blocked" : "limited to 1 lot"}; open positions keep their protection.`, metrics: { trip } as never },
          update: {},
        });
        logger.warn({ strategyKey, trip, to: result.to }, "Circuit breaker changed a strategy lifecycle");
      }
    } catch (err) {
      logger.error({ err, strategyKey }, "Circuit breaker: failed to record the lifecycle change");
    }
  }
  if (env.autoPilot.circuitBreakers === "OFF") return { ...decision, allowed: true, reasons: [] };
  if (env.autoPilot.circuitBreakers === "OBSERVE") {
    if (!decision.allowed) logger.info({ entry, reasons: decision.reasons }, "Circuit breaker (observe only) would block this entry");
    return { ...decision, allowed: true };
  }
  return decision;
}

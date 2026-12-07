import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { BadRequestError, ConflictError } from "../../../utils/errors.js";
import { getActive } from "../../../services/engineConfig.service.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import { ALL_STRATEGIES } from "../strategies/catalog.js";
import type { Profile, Side } from "../strategies/types.js";
import { lifecycleOf, type LifecycleDecision, type PromotionState } from "../calculations/lifecycle.js";
import { latestPromotions, loadReplayVerdicts, resetEvidenceCache, type ReplayVerdictRecord } from "./futuresEvidence.service.js";

/**
 * Strategy lifecycle administration (spec §3 / §13): the per strategy + version + profile + side lifecycle with its
 * forward-testing progress, administrator promotion to ACTIVE (only from VALIDATED, on fresh evidence) and suspension,
 * and the automatic suspension of an ACTIVE strategy whose evidence degraded or failed. Every decision is appended to
 * FuturesStrategyPromotion (never updated) - the audit trail the lifecycle reads back.
 */

export interface LifecycleRow {
  profile: Profile;
  strategyId: string;
  strategyName: string;
  strategyVersion: number;
  side: Side;
  enabled: boolean;
  state: LifecycleDecision["state"];
  reason: string;
  paperEligible: boolean;
  recommendable: boolean;
  /** The strict validation status behind it (validationStateOf) and the run it came from. */
  validationStatus: string | null;
  validatedAt: string | null;
  validationAgeDays: number | null;
  validationStale: boolean;
  historicalTrades: number;
  forward: { completed: number; required: number };
  promotion: { toState: string; actor: string; at: string } | null;
}

const DAY = 86_400_000;

function rowFor(profile: Profile, strategyId: string, side: Side, rec: ReplayVerdictRecord | undefined, cfg: RadarConfig, promotions: Awaited<ReturnType<typeof latestPromotions>>, now: number): LifecycleRow {
  const st = ALL_STRATEGIES.find((s) => s.id === strategyId)!;
  const promo = promotions.get(`${profile}:${strategyId}:${side}:v${st.version}`) ?? null;
  const enabled = cfg.enabledStrategies.includes(strategyId as never);
  const decision = rec?.lifecycle ?? lifecycleOf({ enabled, strategyVersion: st.version, validation: null, forwardTrades: 0, requireApproval: cfg.validation.requireApproval, promotion: promo });
  const age = rec ? (now - Date.parse(rec.finishedAt)) / DAY : null;
  return {
    profile, strategyId, strategyName: st.name, strategyVersion: st.version, side, enabled,
    state: decision.state, reason: decision.reason, paperEligible: decision.paperEligible, recommendable: decision.recommendable,
    validationStatus: rec?.strictStatus ?? null, validatedAt: rec?.finishedAt ?? null,
    validationAgeDays: age === null ? null : Math.floor(age), validationStale: age !== null && age > cfg.evidenceGate.maximumAgeDays,
    historicalTrades: rec?.trades ?? 0,
    forward: { completed: rec?.forwardTrades ?? 0, required: cfg.validation.minimumPaperTrades },
    promotion: promo ? { toState: promo.toState, actor: promo.actor, at: promo.createdAt } : null,
  };
}

/** Every strategy x profile x side the catalogue can run, with its lifecycle. */
export async function listLifecycles(now = Date.now()): Promise<{ rows: LifecycleRow[]; counts: Record<string, number>; requireApproval: boolean }> {
  const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  const [records, promotions] = await Promise.all([loadReplayVerdicts(now), latestPromotions()]);
  const rows: LifecycleRow[] = [];
  for (const st of ALL_STRATEGIES) for (const profile of st.profiles as Profile[]) for (const side of st.sides) {
    rows.push(rowFor(profile, st.id, side, records.get(`${profile}:${st.id}:${side}`), cfg, promotions, now));
  }
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.state] = (counts[r.state] ?? 0) + 1;
  return { rows, counts, requireApproval: cfg.validation.requireApproval };
}

export interface PromotionRequest {
  profile: Profile;
  strategyId: string;
  side: Side;
  toState: PromotionState;
  reason: string;
}

/**
 * ACTIVE: only when this version's own evidence is VALIDATED (historical + forward), the validation isn't stale, and -
 * after a suspension - the validation is newer than the suspension (fresh evidence, never a plain re-switch).
 * SUSPENDED: always allowed (an administrator's kill switch for one strategy key).
 */
export async function promoteStrategy(actorId: string, request: PromotionRequest, now = Date.now()): Promise<LifecycleRow> {
  const st = ALL_STRATEGIES.find((s) => s.id === request.strategyId);
  if (!st || !(st.profiles as string[]).includes(request.profile) || !(st.sides as string[]).includes(request.side)) throw new BadRequestError("Unknown strategy, style or side");
  if (!request.reason.trim()) throw new BadRequestError("A reason is required");
  const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  resetEvidenceCache();
  const records = await loadReplayVerdicts(now);
  const key = `${request.profile}:${request.strategyId}:${request.side}`;
  const rec = records.get(key);
  const promotions = await latestPromotions();
  const current = promotions.get(`${key}:v${st.version}`) ?? null;

  if (request.toState === "ACTIVE") {
    // The evidence on its own (no promotion) must read VALIDATED for this exact version.
    const evidence = lifecycleOf({
      enabled: cfg.enabledStrategies.includes(st.id as never), strategyVersion: st.version, validation: rec?.strict ?? null,
      forwardTrades: rec?.forwardTrades ?? 0, requireApproval: true, promotion: null,
    });
    if (evidence.state !== "VALIDATED") throw new ConflictError(`Can't activate: lifecycle is ${evidence.state} - ${evidence.reason}`);
    if (!rec || (now - Date.parse(rec.finishedAt)) / DAY > cfg.evidenceGate.maximumAgeDays) throw new ConflictError("Can't activate: the validation is stale - rerun it first");
    if (current?.toState === "ACTIVE") throw new ConflictError("Already ACTIVE");
    if (current?.toState === "SUSPENDED" && Date.parse(rec.finishedAt) <= Date.parse(current.createdAt)) {
      throw new ConflictError("Can't reactivate: suspended after the latest validation - it needs fresh validation first");
    }
  } else if (current?.toState === "SUSPENDED") {
    throw new ConflictError("Already SUSPENDED");
  }

  await prisma.futuresStrategyPromotion.create({
    data: {
      strategyId: st.id, strategyVersion: st.version, profile: request.profile, side: request.side,
      fromState: rec?.lifecycle?.state ?? null, toState: request.toState, reason: request.reason.trim(), actor: actorId,
      evidence: rec ? { runId: rec.runId, validatedAt: rec.finishedAt, validationStatus: rec.strictStatus ?? null, trades: rec.trades, netPnl: rec.netPnl, profitFactor: rec.profitFactor, forwardTrades: rec.forwardTrades ?? 0 } : undefined,
    },
  });
  resetEvidenceCache();
  logger.info({ actorId, ...request, version: st.version }, "Futures strategy lifecycle changed");
  const fresh = await loadReplayVerdicts(Date.now());
  return rowFor(request.profile, st.id, request.side, fresh.get(key), cfg, await latestPromotions(), Date.now());
}

/**
 * After every validation refresh: an ACTIVE strategy whose strict evidence turned DEGRADED / FAILED / UNDER_REVIEW
 * (rolling forward results, or the history itself) is suspended by "system" with an alert. Reactivation needs fresh
 * validation and an administrator (promoteStrategy). Returns how many were suspended.
 */
export async function applyAutoSuspensions(now = Date.now()): Promise<number> {
  resetEvidenceCache();
  const records = await loadReplayVerdicts(now);
  const promotions = await latestPromotions();
  let suspended = 0;
  for (const [key, rec] of records) {
    const [profile, strategyId, side] = key.split(":");
    const version = rec.strategyVersion ?? 1;
    const promo = promotions.get(`${key}:v${version}`);
    const status = rec.strict?.evidenceStatus;
    if (promo?.toState !== "ACTIVE" || !status || !["DEGRADED", "FAILED", "UNDER_REVIEW"].includes(status)) continue;
    const reason = `Automatic suspension: validation ${status.replace(/_/g, " ").toLowerCase()} in run ${rec.runId}`;
    await prisma.futuresStrategyPromotion.create({ data: { strategyId, strategyVersion: version, profile, side, fromState: "ACTIVE", toState: "SUSPENDED", reason, actor: "system", evidence: { runId: rec.runId, validationStatus: status } } });
    const day = new Date(now + 5.5 * 3_600_000).toISOString().slice(0, 10);
    await prisma.futuresStrategyAlert.upsert({
      where: { dedupeKey: `${key}:v${version}:SUSPENDED:${day}` },
      create: { dedupeKey: `${key}:v${version}:SUSPENDED:${day}`, strategyId, strategyVersion: version, profile, side, kind: "AUTO_SUSPENDED", severity: "HIGH", message: reason, metrics: { status, runId: rec.runId } },
      update: {},
    });
    suspended++;
  }
  if (suspended) {
    resetEvidenceCache();
    logger.warn({ suspended }, "Futures strategies automatically suspended after validation");
  }
  return suspended;
}

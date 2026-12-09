import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import { contractFor, roundTripCharges, type Experiment } from "./autoSignals.service.js";
import { assessRecovery, DEFAULT_RECOVERY_CRITERIA, type LifecycleEvent, type LifecycleState, type RecoveryAssessment, type RecoveryTrade } from "./circuitBreaker.js";
import { AUTOPILOT_STRATEGY_VERSIONS, LIFECYCLE_PROFILE, loadLifecycles, strategyKeyOf, transitionStrategy } from "./strategySuspension.service.js";

/**
 * V2.3 AP-01 / AP-08 shadow paper track for suspended auto-pilot strategies.
 *
 * While a strategy may not open user entries (SUSPENDED, SHADOW_TESTING, RECOVERY_REVIEW, APPROVED_FOR_REACTIVATION),
 * every entry it WOULD have taken is logged once (not per account) as a hidden OptionsRadarSignal row, experiment
 * "SHADOW_<STRATEGY>", priced at the live ask (+ slippage) like the radar's own signals, and followed by the radar
 * signal pass with the strategy's own exit rule (radarSignals.settleStep) at live bid prices, 1 lot after charges. No
 * user P&L is touched and nothing is shown to users. These rows are the SHADOW_PAPER evidence the recovery assessment
 * counts - only those opened after the recovery criteria were registered (the START_SHADOW transition).
 */
export { SHADOW_STATES } from "./circuitBreaker.js";
export const SHADOW_PREFIX = "SHADOW_";
export const shadowExperiment = (source: string) => `${SHADOW_PREFIX}${source}`;
export const isShadowExperiment = (experiment: string | null | undefined) => Boolean(experiment?.startsWith(SHADOW_PREFIX));
/** The live strategy name behind a shadow row ("SHADOW_MIDDAY_MOMENTUM" -> "MIDDAY_MOMENTUM"). */
export const baseExperiment = (experiment: string) => (isShadowExperiment(experiment) ? experiment.slice(SHADOW_PREFIX.length) : experiment);

/**
 * Log one shadow entry. `identity` (the AP-02 opportunity identity, when available) makes it one row per breakout
 * episode, as the duplicate guard does for real entries; otherwise one per IST minute slot. Idempotent. Never throws.
 */
export async function recordShadowEntry(input: { source: Experiment; symbol: string; optionType: "CE" | "PE"; spot: number | null; indexStop: number | null; identity: string | null; now: number }): Promise<"RECORDED" | "EXISTS" | "NO_CONTRACT" | "FAILED"> {
  try {
    const tradeDate = istDateKey(new Date(input.now));
    const slot = input.identity ?? String(Math.floor(((input.now + 19_800_000) % 86_400_000) / 60_000));
    const experiment = shadowExperiment(input.source);
    const signalKey = `${tradeDate}|${input.symbol}|${experiment}|${slot}`;
    if (await prisma.optionsRadarSignal.findUnique({ where: { signalKey }, select: { id: true } })) return "EXISTS";
    const c = await contractFor(input.symbol, input.source, input.optionType, input.spot, input.now);
    if (!c) return "NO_CONTRACT";
    await prisma.optionsRadarSignal.upsert({
      where: { signalKey },
      create: {
        signalKey, tradeDate, symbol: input.symbol, experiment, optionType: c.optionType, instrumentKey: c.instrumentKey, contractLabel: c.tradingName, strike: c.strike, expiry: c.expiry, lotSize: c.lotSize,
        shownAt: new Date(input.now), entryPremium: c.premium, indexAtEntry: input.spot, indexStop: input.indexStop, targetPremium: c.targetPremium, stopPremium: c.stopPremium ?? null,
        lastPremium: c.premium, lastPremiumAt: new Date(input.now), peakPremium: c.premium, bidAtEntry: c.bid ?? null, askAtEntry: c.ask ?? null,
        hidden: true, hiddenReason: `SHADOW:${strategyKeyOf(input.source)}`,
      },
      update: {},
    });
    return "RECORDED";
  } catch (err) {
    logger.warn({ err, source: input.source, symbol: input.symbol }, "Shadow entry could not be recorded");
    return "FAILED";
  }
}

type ShadowRow = { shownAt: Date; exitAt: Date | null; netPnl: number | null; entryPremium: number; exitPremium: number | null; lotSize: number; tradeDate: string; hiddenReason: string | null };

/** Closed shadow rows -> recovery evidence (SHADOW_PAPER). Costs: charges at the entry price vs on the actual exit. Pure. */
export function shadowRecoveryTrades(rows: ShadowRow[], strategyVersion: string): RecoveryTrade[] {
  return rows.flatMap((r) => {
    if (r.exitAt === null || r.netPnl === null || r.exitPremium === null) return [];
    const version = r.hiddenReason?.split("@v")[1] ?? null;
    return [{
      openedAt: r.shownAt.getTime(), closedAt: r.exitAt.getTime(), netPnl: r.netPnl, strategyVersion: version ? `v${version}` : "unknown", evidenceType: "SHADOW_PAPER",
      estimatedCost: roundTripCharges(r.entryPremium, r.entryPremium, r.lotSize, r.tradeDate), actualCost: roundTripCharges(r.entryPremium, r.exitPremium, r.lotSize, r.tradeDate),
      // Closed on its own trading day with a live quote; a row closed later at its last price is not complete data.
      dataComplete: istDateKey(r.exitAt) === r.tradeDate,
    }].filter((t) => t.strategyVersion === strategyVersion);
  });
}

export interface StrategyRecoveryView {
  strategyId: string;
  strategyVersion: string;
  state: LifecycleState;
  since: string | null;
  /** When the recovery criteria were registered (START_SHADOW); null before shadow testing started. */
  criteriaRegisteredAt: string | null;
  shadowTrades: { open: number; closed: number; net: number };
  assessment: RecoveryAssessment | null;
  allowedActions: string[];
  history: Array<{ at: string; from: string; to: string; actor: string; reason: string }>;
}

async function registeredAt(strategyId: string, version: number): Promise<Date | null> {
  const row = await prisma.futuresStrategyPromotion.findFirst({ where: { profile: LIFECYCLE_PROFILE, strategyId, strategyVersion: version, toState: "SHADOW_TESTING" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return row?.createdAt ?? null;
}

const ACTIONS_BY_STATE: Record<LifecycleState, string[]> = {
  ACTIVE: ["SUSPEND"], DEGRADED: ["SUSPEND"], SUSPENDED: ["START_SHADOW"], SHADOW_TESTING: ["SUBMIT_REVIEW", "SUSPEND"],
  RECOVERY_REVIEW: ["APPROVE", "REJECT"], APPROVED_FOR_REACTIVATION: ["REACTIVATE", "SUSPEND"],
};

/** Lifecycle, shadow evidence and the recovery assessment for every auto-pilot strategy (admin view). */
export async function strategyRecoveryViews(regimeSuitable: boolean | null = null): Promise<StrategyRecoveryView[]> {
  const lifecycles = await loadLifecycles();
  const out: StrategyRecoveryView[] = [];
  for (const [strategyId, version] of Object.entries(AUTOPILOT_STRATEGY_VERSIONS)) {
    const key = strategyKeyOf(strategyId);
    const life = lifecycles.get(key);
    const state = life?.state ?? "ACTIVE";
    const reg = await registeredAt(strategyId, version);
    const rows = await prisma.optionsRadarSignal.findMany({ where: { experiment: shadowExperiment(strategyId), hiddenReason: `SHADOW:${key}` }, select: { shownAt: true, exitAt: true, netPnl: true, entryPremium: true, exitPremium: true, lotSize: true, tradeDate: true, hiddenReason: true, status: true } });
    const closed = rows.filter((r) => r.status === "CLOSED");
    const history = await prisma.futuresStrategyPromotion.findMany({ where: { profile: LIFECYCLE_PROFILE, strategyId, strategyVersion: version }, orderBy: { createdAt: "desc" }, take: 20 });
    out.push({
      strategyId, strategyVersion: `v${version}`, state, since: life ? new Date(life.since).toISOString() : null, criteriaRegisteredAt: reg?.toISOString() ?? null,
      shadowTrades: { open: rows.length - closed.length, closed: closed.length, net: Math.round(closed.reduce((s, r) => s + (r.netPnl ?? 0), 0)) },
      assessment: reg && (state === "SHADOW_TESTING" || state === "RECOVERY_REVIEW")
        ? assessRecovery(shadowRecoveryTrades(closed, `v${version}`), { ...DEFAULT_RECOVERY_CRITERIA, registeredAt: reg.getTime(), strategyVersion: `v${version}` }, { regimeSuitable })
        : null,
      allowedActions: ACTIONS_BY_STATE[state],
      history: history.map((h) => ({ at: h.createdAt.toISOString(), from: h.fromState ?? "-", to: h.toState, actor: h.actor, reason: h.reason })),
    });
  }
  return out;
}

export type AdminLifecycleAction = "SUSPEND" | "START_SHADOW" | "SUBMIT_REVIEW" | "APPROVE" | "REJECT" | "REACTIVATE";

/**
 * An administrator's lifecycle action, validated by circuitBreaker.nextLifecycleState: SUBMIT_REVIEW only when the
 * pre-registered criteria pass on fresh shadow evidence (with the administrator confirming the regime is suitable);
 * APPROVE / REACTIVATE only for the exact running version. Every action is recorded with the administrator and note.
 */
export async function adminLifecycleAction(input: { strategyId: string; action: AdminLifecycleAction; adminId: string; note: string; approvedVersion?: string; regimeSuitable?: boolean }): Promise<{ ok: true; to: LifecycleState; changed: boolean; assessment?: RecoveryAssessment } | { ok: false; error: string; assessment?: RecoveryAssessment }> {
  const version = AUTOPILOT_STRATEGY_VERSIONS[input.strategyId];
  if (version === undefined) return { ok: false, error: `Unknown auto-pilot strategy ${input.strategyId}` };
  const actor = `admin:${input.adminId}`;
  const strategyVersion = `v${version}`;
  let event: LifecycleEvent;
  let assessment: RecoveryAssessment | undefined;
  switch (input.action) {
    case "SUSPEND":
    case "START_SHADOW":
    case "REJECT":
      event = { kind: input.action, actor };
      break;
    case "SUBMIT_REVIEW": {
      const reg = await registeredAt(input.strategyId, version);
      if (!reg) return { ok: false, error: "Shadow testing has not been started - no recovery criteria are registered" };
      const rows = await prisma.optionsRadarSignal.findMany({ where: { experiment: shadowExperiment(input.strategyId), status: "CLOSED", hiddenReason: `SHADOW:${strategyKeyOf(input.strategyId)}` }, select: { shownAt: true, exitAt: true, netPnl: true, entryPremium: true, exitPremium: true, lotSize: true, tradeDate: true, hiddenReason: true } });
      assessment = assessRecovery(shadowRecoveryTrades(rows, strategyVersion), { ...DEFAULT_RECOVERY_CRITERIA, registeredAt: reg.getTime(), strategyVersion }, { regimeSuitable: input.regimeSuitable ?? null });
      event = { kind: "SUBMIT_REVIEW", actor, recovery: assessment };
      break;
    }
    case "APPROVE":
    case "REACTIVATE":
      if (!input.approvedVersion) return { ok: false, error: "Name the exact strategy version being approved (approvedVersion)" };
      event = { kind: input.action, actor, approvedVersion: input.approvedVersion, strategyVersion };
      break;
  }
  const result = await transitionStrategy(input.strategyId, event, `${input.action} by administrator: ${input.note}`, assessment ? { assessment } : undefined);
  return result.ok ? { ...result, assessment } : { ...result, assessment };
}

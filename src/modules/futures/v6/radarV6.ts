import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { FuturesPrediction } from "../types/radar.types.js";
import type { BestRadarRow } from "../bestRadar/bestRadar.rules.js";
import type { V6Regime } from "./regimeEngine.js";

/**
 * Futures Radar V6 opportunity view (pure apart from reading the evidence registry file). Builds the V6 fields for one
 * shadow Best Radar row and applies the V6 READY gate. READY needs ALL of:
 *   1 valid technical setup   2 market-regime compatibility   3 entry confirmation   4 sufficient liquidity
 *   5 acceptable portfolio risk   6 APPROVED statistical evidence   7 fresh market data
 * Evidence comes from research/futures/v6/evidence_registry.json; nothing there is APPROVED (approval needs the forward
 * paper test and an admin), so READY is never produced today - by construction, not by a hidden switch.
 */

export type EvidenceStatus = "INSUFFICIENT_DATA" | "NEGATIVE_EXPECTANCY" | "UNCERTAIN" | "RESEARCH_CANDIDATE" | "OUT_OF_SAMPLE_PASSED" | "PAPER_VALIDATED" | "APPROVED" | "SUSPENDED";
export interface Evidence { source: string; status: EvidenceStatus; reason: string; sample: number; profitFactor: number | null; expectancyR: number | null; ci: [number, number] | null }
export interface RegimeTriplet { index: V6Regime; sector: V6Regime | "NO_SECTOR"; instrument: V6Regime }
export type V6Status = "READY" | "WATCH" | "EMERGING" | "AVOID" | "INSUFFICIENT_DATA";
export type Liquidity = "GOOD" | "THIN" | "UNKNOWN";

export interface V6Opportunity {
  instrument: string; contract: string; expiry: string; style: string; direction: string; strategy: string | null;
  regime: RegimeTriplet | null; regimeCompatible: boolean | null;
  entryZone: [number | null, number | null]; stopLoss: number | null; target: number | null; rewardRisk: number | null; technicalScore: number;
  evidence: Evidence | null; liquidity: Liquidity; signalTimestamp: string; entryValidUntil: string | null; invalidation: string;
  v6Status: V6Status; readyGate: Array<{ condition: string; passed: boolean; detail: string }>;
}

type RegistryCohort = { strategy: string; style: string; side: string; status: EvidenceStatus; status_reason: string; all: { n: number; pf: number | null; avgR: number | null; ci_lo?: number | null; ci_hi?: number | null } };
type RegistrySet = { status: EvidenceStatus; status_reason: string; all: { n: number; pf: number | null; avgR: number | null; ci_lo?: number | null; ci_hi?: number | null } };
let cache: { file: string; mtime: number; cohorts: RegistryCohort[]; sets: Record<string, RegistrySet> } | null = null;

export function loadRegistry(file = path.resolve("research/futures/v6/evidence_registry.json")): { cohorts: RegistryCohort[]; sets: Record<string, RegistrySet> } {
  if (!existsSync(file)) return { cohorts: [], sets: {} };
  const mtime = statSync(file).mtimeMs;
  if (!cache || cache.file !== file || cache.mtime !== mtime) {
    const j = JSON.parse(readFileSync(file, "utf8")) as { cohorts?: RegistryCohort[]; sets?: Record<string, RegistrySet> };
    cache = { file, mtime, cohorts: j.cohorts ?? [], sets: j.sets ?? {} };
  }
  return { cohorts: cache.cohorts, sets: cache.sets };
}

const toEvidence = (source: string, x: RegistryCohort | RegistrySet): Evidence => ({
  source, status: x.status, reason: x.status_reason, sample: x.all.n, profitFactor: x.all.pf, expectancyR: x.all.avgR,
  ci: typeof x.all.ci_lo === "number" && typeof x.all.ci_hi === "number" ? [x.all.ci_lo, x.all.ci_hi] : null,
});

/** The evidence that applies: the best-rules BUY set for an Intraday candidate, else the primary strategy's own cohort. */
export function evidenceFor(row: BestRadarRow, registry = loadRegistry()): Evidence | null {
  if (row.candidate && row.profile === "INTRADAY" && row.direction === "BUY" && registry.sets.INTRADAY_BEST_RULES_BUY) return toEvidence("INTRADAY_BEST_RULES_BUY", registry.sets.INTRADAY_BEST_RULES_BUY);
  const c = registry.cohorts.find((x) => x.strategy === row.primaryStrategy && x.style === row.profile && x.side === row.direction);
  return c ? toEvidence(`${c.strategy}:${c.style}:${c.side}`, c) : null;
}

export function liquidityOf(p: FuturesPrediction): Liquidity {
  const ci = p.contractInfo;
  if (!ci || ci.spreadPct === null || ci.spreadPct === undefined) return "UNKNOWN";
  if (ci.contractMonth !== "CURRENT" || ci.spreadPct > 0.1 || !ci.volume) return "THIN";
  return "GOOD";
}

const bearish = (r: string) => r === "STRONG_BEARISH" || r === "MODERATE_BEARISH";
const bullish = (r: string) => r === "STRONG_BULLISH" || r === "MODERATE_BULLISH";

/** BUY needs neither the index nor the instrument bearish; SELL the mirror. EVENT_DRIVEN / UNKNOWN index = not compatible. */
export function regimeCompatible(direction: string, r: RegimeTriplet | null): boolean | null {
  if (!r) return null;
  if (r.index === "EVENT_DRIVEN" || r.index === "UNKNOWN") return false;
  if (direction === "BUY") return !bearish(r.index) && !bearish(r.instrument);
  if (direction === "SELL") return !bullish(r.index) && !bullish(r.instrument);
  return false;
}

export function toV6(p: FuturesPrediction, row: BestRadarRow, ctx: { regime: RegimeTriplet | null; evidence: Evidence | null; portfolioOk?: boolean | null; now: number }): V6Opportunity {
  const compatible = regimeCompatible(row.direction, ctx.regime);
  const liquidity = liquidityOf(p);
  const fresh = row.checks.find((c) => c.id === "DATA")?.result === "PASS" && p.session?.tradable !== false && !p.basedOnPreviousSession;
  const technical = row.bestStatus === "WATCH" && row.checks.filter((c) => ["ENGINE", "PERMISSIONS", "BR-T1", "BR-R1", "BR-A1", "CONFLICT", "STYLE"].includes(c.id)).every((c) => c.result !== "FAIL");
  const confirmed = p.classification.status === "READY" || (p.classification.status === "WATCH" && p.classification.research === true);
  const gate = [
    { condition: "Valid technical setup", passed: technical, detail: technical ? "setup passes every frozen best rule" : row.reasons.filter((x) => !x.startsWith("Not validated")).join("; ") || `status ${row.bestStatus}` },
    { condition: "Market-regime compatibility", passed: compatible === true, detail: ctx.regime ? `index ${ctx.regime.index}, sector ${ctx.regime.sector}, instrument ${ctx.regime.instrument}` : "regime unavailable" },
    { condition: "Entry confirmation", passed: confirmed, detail: confirmed ? "every live entry check passed" : `live engine status ${p.classification.status}` },
    { condition: "Sufficient liquidity", passed: liquidity === "GOOD", detail: `spread ${p.contractInfo?.spreadPct ?? "n/a"}%, ${p.contractInfo?.contractMonth ?? "?"} month, volume ${p.contractInfo?.volume ?? "n/a"}` },
    { condition: "Acceptable portfolio risk", passed: ctx.portfolioOk === true, detail: ctx.portfolioOk === null || ctx.portfolioOk === undefined ? "not assessed (no account / capital given)" : ctx.portfolioOk ? "within limits" : "a portfolio limit is reached" },
    { condition: "Approved statistical evidence", passed: ctx.evidence?.status === "APPROVED", detail: ctx.evidence ? `${ctx.evidence.source}: ${ctx.evidence.status} (n ${ctx.evidence.sample}, PF ${ctx.evidence.profitFactor?.toFixed(2) ?? "-"})` : "no evidence record" },
    { condition: "Fresh market data", passed: !!fresh, detail: fresh ? "live data" : "stale, missing or previous-session data" },
  ];
  let v6Status: V6Status;
  if (row.bestStatus === "DATA UNAVAILABLE") v6Status = "INSUFFICIENT_DATA";
  else if (gate.every((g) => g.passed)) v6Status = "READY";
  else if (row.bestStatus === "AVOID" || ctx.evidence?.status === "NEGATIVE_EXPECTANCY" || ctx.evidence?.status === "SUSPENDED") v6Status = "AVOID";
  else if (row.bestStatus === "EMERGING") v6Status = "EMERGING";
  else if (row.bestStatus === "WATCH" || row.bestStatus === "INSUFFICIENT CAPITAL") v6Status = "WATCH";
  else v6Status = "AVOID";
  const target = row.plan.targets[0] ?? null;
  const entryMid = row.plan.entryMin !== null && row.plan.entryMax !== null ? (row.plan.entryMin + row.plan.entryMax) / 2 : row.plan.entryMin;
  const rr = target !== null && row.plan.stopLoss !== null && entryMid !== null && Math.abs(entryMid - row.plan.stopLoss) > 0 ? Math.abs(target - entryMid) / Math.abs(entryMid - row.plan.stopLoss) : null;
  return {
    instrument: row.instrument, contract: row.contract, expiry: p.expiry, style: row.profile, direction: row.direction, strategy: row.primaryStrategy,
    regime: ctx.regime, regimeCompatible: compatible, entryZone: [row.plan.entryMin, row.plan.entryMax], stopLoss: row.plan.stopLoss, target,
    rewardRisk: p.netRewardRisk ?? (rr === null ? null : Math.round(rr * 100) / 100), technicalScore: row.setupScore, evidence: ctx.evidence, liquidity,
    signalTimestamp: p.predictionTimestamp, entryValidUntil: p.validUntil ?? null,
    invalidation: row.plan.stopLoss !== null ? `price ${row.direction === "BUY" ? "at or below" : "at or above"} ${row.plan.stopLoss}, or no fill before ${p.validUntil ?? "the entry window ends"}` : "no stop available",
    v6Status, readyGate: gate,
  };
}

/**
 * Central strategy evidence lifecycle (V2.3 VAL-02), engineering vs trading status (VAL-04) and evidence types
 * (DATA-06). Added 2026-12-09. Pure.
 *
 * Trading lifecycle: RESEARCH_ONLY -> PRELIMINARY -> BACKTEST_PASSED -> PAPER_TESTING -> VALIDATED -> APPROVED, plus
 * INSUFFICIENT_DATA, FAILED, SUSPENDED, DISABLED and EVIDENCE_EXPIRED. A backtest "EDGE" verdict is PRELIMINARY research
 * evidence, never VALIDATED. Evidence is kept per dimension (strategy id, version, BUY/SELL, trading style, instrument
 * group, regime, expiry category) - a pass in one cell says nothing about another.
 *
 * Paper evidence does not need READY: research strategies collect SHADOW_PAPER trades on their own signals, so
 * validation never waits on a READY status that itself requires validation (no circular dependency).
 *
 * Engineering status (IMPLEMENTED ... VERIFIED) records that the code behaves as specified. It is reported separately and
 * never promotes a trading status: passing software tests does not show that a strategy makes money.
 */

const DAY_MS = 86_400_000;

export const TRADING_STATUSES = ["RESEARCH_ONLY", "PRELIMINARY", "BACKTEST_PASSED", "PAPER_TESTING", "VALIDATED", "APPROVED", "INSUFFICIENT_DATA", "FAILED", "SUSPENDED", "DISABLED", "EVIDENCE_EXPIRED"] as const;
export type TradingStatus = (typeof TRADING_STATUSES)[number];

export const ENGINEERING_STATUSES = ["NOT_IMPLEMENTED", "IMPLEMENTED", "INTEGRATED", "UNIT_TESTED", "INTEGRATION_TESTED", "VERIFIED"] as const;
export type EngineeringStatus = (typeof ENGINEERING_STATUSES)[number];

export const EVIDENCE_TYPES = ["SPOT_PROXY", "THEORETICAL_OPTION_PRICE", "ACTUAL_CONTRACT_PRICE", "SHADOW_PAPER", "USER_PAPER", "BROKER_EXECUTION"] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

/** Evidence types that may count toward each stage. Proxies and theoretical prices are research only. */
export const STAGE_EVIDENCE: Readonly<Record<"BACKTEST" | "PAPER", ReadonlySet<EvidenceType>>> = Object.freeze({
  BACKTEST: new Set<EvidenceType>(["ACTUAL_CONTRACT_PRICE"]),
  PAPER: new Set<EvidenceType>(["SHADOW_PAPER", "USER_PAPER", "BROKER_EXECUTION"]),
});

export interface ValidationDimension {
  strategyId: string;
  strategyVersion: string;
  side: "BUY" | "SELL";
  style: "INTRADAY" | "SWING" | "POSITIONAL";
  instrumentGroup: string;
  regime: string | "ALL";
  expiryCategory?: string | null;
}

export const dimensionKey = (d: ValidationDimension) => [d.strategyId, d.strategyVersion, d.side, d.style, d.instrumentGroup, d.regime, d.expiryCategory ?? "-"].join("|");

export interface EvidenceSummary {
  evidenceType: EvidenceType;
  trades: number;
  netPnl: number;
  profitFactor: number | null;
  /** Out-of-sample on data never used to choose the rule (chronological split). */
  outOfSample: boolean;
  /** Pre-registered thresholds were met (see VALIDATION_THRESHOLDS). */
  passed: boolean;
  /** When the evidence window ended (epoch ms). */
  asOf: number;
  /** When the result was last (re)computed on current data (epoch ms). Defaults to asOf. */
  computedAt?: number;
}

/**
 * Pre-registered minimums - fixed before evaluation, never relaxed to make a result pass.
 *
 * Freshness has TWO rules that answer different questions (V2.3 resolution of the "7 days vs 180 days" inconsistency):
 *  - maxRunAgeDays (7): how recently the validation must have been RE-RUN on current data. A verdict computed more than
 *    7 days ago is stale even if its evidence is recent - new bars, contract rolls or cost changes may alter it. This is
 *    the futures radar's evidenceGate.maximumAgeDays (radar.config.ts reads its default from here).
 *  - maxEvidenceAgeDays (180): how old the evidence WINDOW may be. Re-running a test every week on a window that ended
 *    a year ago does not make the evidence current.
 * Both must pass; either failing gives EVIDENCE_EXPIRED. Neither is relaxed per strategy.
 */
export const VALIDATION_THRESHOLDS = Object.freeze({
  minBacktestTrades: 100,
  minPaperTrades: 30,
  minProfitFactor: 1.2,
  /** The validation must have been re-computed on current data within this many days. */
  maxRunAgeDays: 7,
  /** Evidence whose window ended longer ago than this expires: markets change; a 2024 pass says little about 2026. */
  maxEvidenceAgeDays: 180,
});

/** Whether one piece of evidence is fresh under both freshness rules, with the reason when not. Pure. */
export function evidenceFreshness(e: Pick<EvidenceSummary, "asOf" | "computedAt">, now: number): { fresh: boolean; reason: string | null } {
  const T = VALIDATION_THRESHOLDS;
  const windowAge = (now - e.asOf) / DAY_MS;
  const runAge = (now - (e.computedAt ?? e.asOf)) / DAY_MS;
  if (!Number.isFinite(windowAge) || !Number.isFinite(runAge)) return { fresh: false, reason: "evidence date unknown" };
  if (windowAge > T.maxEvidenceAgeDays) return { fresh: false, reason: `evidence window ended ${Math.floor(windowAge)} days ago (max ${T.maxEvidenceAgeDays})` };
  if (runAge > T.maxRunAgeDays) return { fresh: false, reason: `validation last re-run ${Math.floor(runAge)} days ago (max ${T.maxRunAgeDays}) - rerun it` };
  return { fresh: true, reason: null };
}

export interface LifecycleInput {
  dimension: ValidationDimension;
  evidence: EvidenceSummary[];
  /** Administrator approval of THIS version, if any. */
  approval?: { strategyVersion: string; at: number } | null;
  /** Operational overrides recorded elsewhere (circuit breaker, admin). */
  suspended?: boolean;
  disabled?: boolean;
  now: number;
}

export interface LifecycleResult {
  status: TradingStatus;
  reasons: string[];
  /** Whether this dimension may produce actionable (READY / automated) entries. Only VALIDATED + APPROVED. */
  actionable: boolean;
}

/** The trading status of one dimension from its evidence. Pure; never reads engineering status. */
export function tradingStatus(input: LifecycleInput): LifecycleResult {
  const T = VALIDATION_THRESHOLDS;
  const reasons: string[] = [];
  if (input.disabled) return { status: "DISABLED", reasons: ["disabled by an administrator"], actionable: false };
  if (input.suspended) return { status: "SUSPENDED", reasons: ["suspended (circuit breaker or administrator)"], actionable: false };

  const usable = input.evidence.filter((e) => evidenceFreshness(e, input.now).fresh);
  const expired = input.evidence.length > 0 && usable.length === 0;
  const backtests = usable.filter((e) => STAGE_EVIDENCE.BACKTEST.has(e.evidenceType));
  const papers = usable.filter((e) => STAGE_EVIDENCE.PAPER.has(e.evidenceType));
  const research = usable.filter((e) => !STAGE_EVIDENCE.BACKTEST.has(e.evidenceType) && !STAGE_EVIDENCE.PAPER.has(e.evidenceType));

  if (expired) return { status: "EVIDENCE_EXPIRED", reasons: [...new Set(input.evidence.map((e) => evidenceFreshness(e, input.now).reason ?? ""))].filter(Boolean), actionable: false };
  if (usable.length === 0) return { status: "RESEARCH_ONLY", reasons: ["no evidence yet"], actionable: false };

  const failedOos = backtests.find((e) => e.outOfSample && e.trades >= T.minBacktestTrades && !e.passed);
  if (failedOos) return { status: "FAILED", reasons: [`out-of-sample ${failedOos.evidenceType} evidence failed (${failedOos.trades} trades, net ${Math.round(failedOos.netPnl)})`], actionable: false };

  const btPass = backtests.find((e) => e.outOfSample && e.passed && e.trades >= T.minBacktestTrades && (e.profitFactor ?? 0) >= T.minProfitFactor);
  if (!btPass) {
    if (research.some((e) => e.passed)) reasons.push("only proxy / theoretical-price evidence passes - research, not validation");
    if (backtests.some((e) => e.trades < T.minBacktestTrades)) return { status: "INSUFFICIENT_DATA", reasons: [...reasons, `fewer than ${T.minBacktestTrades} actual-price trades`], actionable: false };
    return { status: research.some((e) => e.passed) ? "PRELIMINARY" : "RESEARCH_ONLY", reasons: reasons.length ? reasons : ["no out-of-sample actual-contract-price backtest has passed"], actionable: false };
  }

  const paperTrades = papers.reduce((s, e) => s + e.trades, 0);
  const paperNet = papers.reduce((s, e) => s + e.netPnl, 0);
  if (paperTrades < T.minPaperTrades) return { status: paperTrades > 0 ? "PAPER_TESTING" : "BACKTEST_PASSED", reasons: [`${paperTrades} forward paper trades, need ${T.minPaperTrades}`], actionable: false };
  if (!papers.every((e) => e.passed) || paperNet <= 0) return { status: "FAILED", reasons: [`forward paper evidence did not hold up (net ${Math.round(paperNet)})`], actionable: false };

  if (input.approval && input.approval.strategyVersion === input.dimension.strategyVersion) return { status: "APPROVED", reasons: ["validated and approved for this exact version"], actionable: true };
  return { status: "VALIDATED", reasons: ["validated - awaiting administrator approval of this version"], actionable: false };
}

/** A legacy backtest verdict mapped onto the lifecycle. EDGE is preliminary research evidence, not validation. */
export function fromLegacyVerdict(verdict: string | null | undefined): TradingStatus {
  switch ((verdict ?? "").toUpperCase()) {
    case "EDGE":
      return "PRELIMINARY";
    case "NO_EDGE":
    case "LOSS":
      return "FAILED";
    case "INSUFFICIENT":
    case "INSUFFICIENT_DATA":
      return "INSUFFICIENT_DATA";
    default:
      return "RESEARCH_ONLY";
  }
}

export interface EngineeringEvidence {
  implemented: boolean;
  integrated: boolean;
  unitTests: number;
  integrationTests: number;
  /** All tests passed in the last run, and a mutation/revert check showed the tests detect the fix. */
  verified: boolean;
}

/** Engineering status from build facts. Independent of trading evidence. Pure. */
export function engineeringStatus(e: EngineeringEvidence): EngineeringStatus {
  if (!e.implemented) return "NOT_IMPLEMENTED";
  if (!e.integrated) return e.unitTests > 0 ? "UNIT_TESTED" : "IMPLEMENTED";
  if (e.integrationTests > 0) return e.verified ? "VERIFIED" : "INTEGRATION_TESTED";
  return e.unitTests > 0 ? "UNIT_TESTED" : "INTEGRATED";
}

/** Results of different evidence types must never be summed into one profitability claim (DATA-06). */
export function separateByEvidence<T extends { evidenceType: EvidenceType }>(rows: T[]): Record<EvidenceType, T[]> {
  const out = Object.fromEntries(EVIDENCE_TYPES.map((t) => [t, [] as T[]])) as unknown as Record<EvidenceType, T[]>;
  for (const row of rows) {
    if (!(EVIDENCE_TYPES as readonly string[]).includes(row.evidenceType)) throw new Error(`Unknown evidence type ${String(row.evidenceType)} - every result must carry one`);
    out[row.evidenceType].push(row);
  }
  return out;
}

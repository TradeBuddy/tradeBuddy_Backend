import type { TraderType } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import { DEFAULT_BACKTEST_CONFIG, validateAcrossSymbols, type CrossSymbolValidation } from "./backtest.service.js";
import { STRATEGY_CATALOG } from "./strategyCatalog.js";
import { INDEX_UNDERLYINGS } from "./lockedTradeRules.js";
import { env } from "../config/env.js";
import { confirmsEdge, indexRealEvidence, parseEvidenceSource, parseStrategyPolicy, realEvidenceFor, type RealEvidenceRow } from "./optionsEvidencePolicy.js";

/**
 * Which strategies have proven a profit after costs out of sample - the gate auto-pilot buys through - per market scope
 * (indices and stocks behave differently) and per holding period (a strategy that pays over 5 days can lose over 1).
 *
 * The walk-forward backtest (validateAcrossSymbols) runs nightly for every scope x VERDICT_HORIZONS and its verdicts
 * are saved (StrategyVerdict). Auto-pilot buys a strategy on a symbol for a user only while the verdict for the
 * symbol's scope at the user's trader-type horizon (horizonForTraderType) is EDGE. No verdict = nothing bought.
 */

export type StrategyScope = "INDEX" | "STOCK";
export const SCOPES: StrategyScope[] = ["INDEX", "STOCK"];

export function scopeOf(symbol: string): StrategyScope {
  return INDEX_UNDERLYINGS.has(symbol.toUpperCase()) ? "INDEX" : "STOCK";
}

/**
 * Backtest holding period (trading days) for each trader type, from its hold in traderProfile.HOLDING_PERIODS:
 * scalper / intraday exit the same day -> 1; options trader (3 days, premium selling to expiry), swing (7 calendar) and
 * short-term (10 calendar = ~7 trading) -> 5; positional (30 calendar) and the hold-to-expiry types -> 20.
 */
export const TRADER_TYPE_HORIZON: Record<TraderType, number> = {
  SCALPER: 1,
  INTRADAY_TRADER: 1,
  OPTIONS_TRADER: 5,
  SWING_TRADER: 5,
  SHORT_TERM_INVESTOR: 5,
  POSITIONAL_TRADER: 20,
  LONG_TERM_INVESTOR: 20,
  CONSERVATIVE_INVESTOR: 20,
};
/** Every horizon a trader type maps to - the nightly job validates each. */
export const VERDICT_HORIZONS = [...new Set(Object.values(TRADER_TYPE_HORIZON))].sort((a, b) => a - b);

export function horizonForTraderType(traderType: TraderType | null | undefined): number {
  return traderType ? TRADER_TYPE_HORIZON[traderType] : DEFAULT_BACKTEST_CONFIG.horizonDays;
}

/** Strategies with an EDGE verdict, per scope, for one horizon. */
export type ProvenStrategies = Record<StrategyScope, Set<string>>;

const REFRESH_MS = 60_000;
/** horizonDays -> scope -> EDGE strategies. */
let proven = new Map<number, ProvenStrategies>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

const empty = (): ProvenStrategies => ({ INDEX: new Set(), STOCK: new Set() });

/** scope|horizon|strategy -> latest verdict (any verdict) - for the central validation label (validationGate.ts). */
let verdicts = new Map<string, { verdict: string; trades: number; testedAt: Date }>();
const verdictKey = (scope: string, horizonDays: number, strategy: string) => `${scope}|${horizonDays}|${strategy}`;

async function loadVerdicts(): Promise<void> {
  const rows = await prisma.strategyVerdict.findMany({ select: { scope: true, horizonDays: true, strategy: true, verdict: true, trades: true, testedAt: true } });
  const next = new Map<string, { verdict: string; trades: number; testedAt: Date }>();
  for (const row of rows ?? []) {
    if (!row || typeof row.verdict !== "string" || !(row.testedAt instanceof Date)) continue;
    next.set(verdictKey(row.scope, row.horizonDays, row.strategy), { verdict: row.verdict, trades: row.trades ?? 0, testedAt: row.testedAt });
  }
  verdicts = next;
}

/** The stored verdict for a strategy at a scope and horizon (refreshed with the EDGE set), or null. */
export async function getVerdictFor(strategy: string, scope: StrategyScope, horizonDays: number): Promise<{ verdict: string; trades: number; testedAt: Date } | null> {
  await refresh();
  return verdicts.get(verdictKey(scope, horizonDays, strategy)) ?? null;
}

/** Real option-price evidence (OptionRealEvidence), read only when OPTIONS_EVIDENCE_SOURCE=REAL_CONFIRMED. */
let realEvidence = new Map<string, RealEvidenceRow>();

async function loadRealEvidence(): Promise<void> {
  const rows = await prisma.optionRealEvidence.findMany({ select: { scope: true, horizonDays: true, strategy: true, classification: true, trades: true, profitFactor: true, netPnl: true, evidenceTo: true, computedAt: true } });
  realEvidence = indexRealEvidence(rows ?? []);
}

/** The real-price evidence row for a strategy (REAL_CONFIRMED only; null otherwise or when none exists). */
export async function getRealEvidenceFor(strategy: string, scope: StrategyScope, horizonDays: number): Promise<RealEvidenceRow | null> {
  if (parseEvidenceSource(env.optionsV2?.evidenceSource) !== "REAL_CONFIRMED") return null;
  await refresh();
  return realEvidenceFor(realEvidence, scope, horizonDays, strategy);
}

async function load(): Promise<void> {
  await loadVerdicts().catch((error) => logger.warn({ error }, "Strategy verdict labels unavailable"));
  const source = parseEvidenceSource(env.optionsV2?.evidenceSource);
  const policy = parseStrategyPolicy(env.optionsV2?.strategyPolicy);
  // Fail closed: under REAL_CONFIRMED an unreadable evidence table confirms nothing (empty map).
  if (source === "REAL_CONFIRMED") await loadRealEvidence().catch((error) => { realEvidence = new Map(); logger.warn({ error }, "Real option-price evidence unavailable - nothing confirmed"); });
  const rows = await prisma.strategyVerdict.findMany({ where: { verdict: "EDGE" }, select: { scope: true, horizonDays: true, strategy: true } });
  const next = new Map<number, ProvenStrategies>();
  for (const row of rows) {
    if (row.scope !== "INDEX" && row.scope !== "STOCK") continue;
    // Options v2 (OFF by default = unchanged): research-only strategies and modelled edges without real-price confirmation drop out.
    if (!confirmsEdge({ scope: row.scope, horizonDays: row.horizonDays, strategy: row.strategy, source, policy, real: realEvidence })) continue;
    const byScope = next.get(row.horizonDays) ?? next.set(row.horizonDays, empty()).get(row.horizonDays)!;
    byScope[row.scope].add(row.strategy);
  }
  proven = next;
  loadedAt = Date.now();
}

async function refresh(): Promise<void> {
  if (Date.now() - loadedAt > REFRESH_MS) {
    loading ??= load()
      .catch((error) => {
        // Keep the last set and wait the normal interval before retrying - not a database round trip per caller
        // (the radar asks for every symbol of every scan).
        loadedAt = Date.now();
        logger.warn({ error }, "Strategy verdict refresh failed - keeping the last set");
      })
      .finally(() => {
        loading = null;
      });
    await loading;
  }
}

/** EDGE strategies per scope at this holding period. Refreshed from the DB at most once a minute; a failed refresh keeps the last set. */
export async function getProvenStrategies(horizonDays: number): Promise<ProvenStrategies> {
  await refresh();
  return proven.get(horizonDays) ?? empty();
}

/**
 * Strategies proven for this symbol's market (indices / stocks) at the viewer's holding period, minus the ones that
 * need shares already held - the radar tries these on top of the market state's own families (strategy.service.ts),
 * so a borderline state ("neutral with a bullish lean") can't hide the one structure the backtest found an edge in.
 */
export async function provenStrategiesFor(symbol: string, traderType: TraderType | null | undefined): Promise<string[]> {
  const proven = await getProvenStrategies(horizonForTraderType(traderType));
  return [...proven[scopeOf(symbol)]].filter((strategy) => !(STRATEGY_CATALOG as Record<string, { requiresHolding?: boolean }>)[strategy]?.requiresHolding);
}

/** EDGE strategies for every horizon - for the admin signal board. */
export async function getAllProvenStrategies(): Promise<Map<number, ProvenStrategies>> {
  await refresh();
  return proven;
}

/** Stores every strategy's verdict from one validation run of a scope and horizon (replacing that scope+horizon's previous ones). */
export async function saveStrategyVerdicts(result: CrossSymbolValidation, scope: StrategyScope, horizonDays: number, testedAt = new Date()): Promise<number> {
  const rows = result.strategies.map((s) => ({
    scope,
    horizonDays,
    strategy: s.strategy,
    verdict: s.verdict,
    trades: s.pooled.trades,
    winRate: s.pooled.winRate,
    expectancyPercent: s.pooled.expectancyPercent,
    tStat: s.pooled.tStat,
    symbolsPositive: s.symbolsPositive,
    symbolsTested: s.symbolsTested,
    reasons: s.reasons,
    testedAt,
  }));
  // A run with no trades at all (no candles synced) says nothing - keep the previous verdicts.
  if (rows.every((row) => row.trades === 0)) return 0;
  await prisma.$transaction([prisma.strategyVerdict.deleteMany({ where: { scope, horizonDays } }), prisma.strategyVerdict.createMany({ data: rows })]);
  await load();
  return rows.length;
}

/** Tradable symbols per scope: every tracked underlying, split into indices and stocks. */
export async function symbolsByScope(): Promise<Record<StrategyScope, string[]>> {
  const tracked = await instrumentRepository.findTrackedUnderlyings();
  const symbols = [...new Set(tracked.map((instrument) => instrument.underlyingSymbol ?? instrument.symbol).filter((s): s is string => Boolean(s)))];
  return { INDEX: symbols.filter((s) => scopeOf(s) === "INDEX"), STOCK: symbols.filter((s) => scopeOf(s) === "STOCK") };
}

export type ValidationRun = { saved: number; edge: Array<{ scope: StrategyScope; horizonDays: number; strategies: string[] }> };

/** The nightly job: backtest every strategy for each scope (default: both) and holding period, and save the verdicts. */
export async function runNightlyStrategyValidation(scopes: StrategyScope[] = SCOPES): Promise<ValidationRun> {
  const byScope = await symbolsByScope();
  let saved = 0;
  const edge: ValidationRun["edge"] = [];
  for (const scope of scopes) {
    if (byScope[scope].length === 0) continue;
    for (const horizonDays of VERDICT_HORIZONS) {
      try {
        const result = await validateAcrossSymbols({ symbols: byScope[scope], horizonDays }, Object.keys(STRATEGY_CATALOG));
        saved += await saveStrategyVerdicts(result, scope, horizonDays);
        edge.push({ scope, horizonDays, strategies: result.strategies.filter((s) => s.verdict === "EDGE").map((s) => s.strategy) });
      } catch (error) {
        logger.warn({ error, scope, horizonDays }, "Strategy validation failed for one scope/horizon - its previous verdicts stay");
      }
    }
  }
  return { saved, edge };
}

/**
 * An on-demand run (admin button, or startup with no verdicts stored) - in the background, one at a time. Until the
 * first run saves verdicts auto-pilot buys nothing, so a fresh deploy would otherwise sit idle until 18:30.
 */
let backgroundRun: { scopes: StrategyScope[]; startedAt: string } | null = null;
let lastRun: (ValidationRun & { scopes: StrategyScope[]; finishedAt: string; error?: string }) | null = null;

export function validationRunStatus(): { running: typeof backgroundRun; last: typeof lastRun } {
  return { running: backgroundRun, last: lastRun };
}

/** Starts a validation run in the background; false if one is already running. */
export function startValidationInBackground(scopes: StrategyScope[] = SCOPES): boolean {
  if (backgroundRun) return false;
  backgroundRun = { scopes, startedAt: new Date().toISOString() };
  void runNightlyStrategyValidation(scopes)
    .then((result) => {
      lastRun = { ...result, scopes, finishedAt: new Date().toISOString() };
      logger.info({ saved: result.saved, edge: result.edge, scopes }, "Strategy verdicts updated (on-demand run)");
    })
    .catch((error: unknown) => {
      lastRun = { saved: 0, edge: [], scopes, finishedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) };
      logger.warn({ error, scopes }, "On-demand strategy validation failed");
    })
    .finally(() => {
      backgroundRun = null;
    });
  return true;
}

/** Whether any verdict is stored at all. */
export async function hasAnyVerdict(): Promise<boolean> {
  return (await prisma.strategyVerdict.count()) > 0;
}

/** Test hook: set the EDGE strategies for one horizon. */
export function setProvenStrategiesForTests(horizonDays: number, strategies: Partial<Record<StrategyScope, string[]>>): void {
  proven = new Map(proven);
  proven.set(horizonDays, { INDEX: new Set(strategies.INDEX ?? []), STOCK: new Set(strategies.STOCK ?? []) });
  loadedAt = Date.now();
}

/**
 * Freezes the current Futures baseline (configs, strategy versions, latest replay results and execution assumptions)
 * into research/futures/baseline-<tag>.json, so later experiments can be compared against an exact, versioned record.
 *   npx tsx scripts/futuresFreezeBaseline.ts v1-2026-11-30 <replayRunId>
 */
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { signalsConfigSchema } from "../src/modules/futures/configurations/signals.config.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";
import { MODEL_VERSION } from "../src/modules/futures/strategies/engine.js";

const [tag = "v1", runId] = process.argv.slice(2);
const run = runId ? await prisma.futuresReplayRun.findUnique({ where: { id: runId }, select: { id: true, createdAt: true, finishedAt: true, params: true } }) : null;
const validations = runId ? await prisma.futuresStrategyValidation.findMany({ where: { runId }, select: { profile: true, strategyId: true, strategyVersion: true, side: true, status: true, metrics: true } }) : [];
const manifest = {
  tag, frozenAt: new Date().toISOString(), modelVersion: MODEL_VERSION,
  configs: { radar: radarConfigSchema.parse({}), backtest: backtestConfigSchema.parse({}), signals: signalsConfigSchema.parse({}) },
  strategies: ALL_STRATEGIES.map((s) => ({ id: s.id, version: s.version, name: s.name, family: s.family, profiles: s.profiles, sides: s.sides })),
  executionAssumptions: {
    prices: "spot candles stand in for futures prices (basis 0); assumed spread from the backtest config",
    lotSize: "today's lot size applied to all history (historical lot changes not modelled)",
    fills: "entry-zone limit on the bar after the signal; stop/target same bar = stop; gaps exit at the bar open",
    costs: "radar charge rates + 2 bps slippage per side",
    data: "Jan-Nov 2026 replay window - already used for selection; NOT an independent holdout any more",
  },
  replayRun: run,
  validation: validations.map((v) => ({ profile: v.profile, strategyId: v.strategyId, version: v.strategyVersion, side: v.side, status: v.status, trades: (v.metrics as any)?.all?.validTrades ?? null, profitFactor: (v.metrics as any)?.all?.profitFactor ?? null, avgNetR: (v.metrics as any)?.all?.avgNetR ?? null, netPnl: (v.metrics as any)?.all?.netPnl ?? null })),
};
writeFileSync(`research/futures/baseline-${tag}.json`, JSON.stringify(manifest, null, 2));
console.log(`research/futures/baseline-${tag}.json - ${manifest.strategies.length} strategies, ${manifest.validation.length} validation rows`);
await prisma.$disconnect();

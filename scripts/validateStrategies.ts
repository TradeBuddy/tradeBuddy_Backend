/**
 * Radar spec §§19-20 from the command line: walk-forward every tracked
 * underlying (or the given symbols) on stored daily candles and print the
 * per-strategy verdicts and recommendations. Read-only - nothing is applied.
 *
 *   npm run validate:strategies
 *   npm run validate:strategies -- --symbols=NIFTY,BANKNIFTY,RELIANCE --horizon=5
 *   npm run validate:strategies -- --json > validation.json
 *   npm run validate:strategies -- --grid=contrarian   (mean-reversion hypothesis; also: both)
 *   npm run validate:strategies -- --save              run what the server runs nightly at 18:30 IST: indices and stocks
 *                                                      at every trader-type holding period, and store the verdicts -
 *                                                      auto-pilot buys only what is EDGE for the user's trading type
 */
import { disconnectDatabase } from "../src/config/database.js";
import { validateAcrossSymbols, type GridChoice } from "../src/services/backtest.service.js";
import { STRATEGY_CATALOG } from "../src/services/strategyCatalog.js";
import { runNightlyStrategyValidation, TRADER_TYPE_HORIZON } from "../src/services/strategyEvidence.service.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    const [key, value] = arg.replace(/^--/, "").split("=");
    args[key] = value ?? true;
  }
  return args;
}

const fmt = (value: number | null | undefined, digits = 3) => (value === null || value === undefined ? "-" : value.toFixed(digits));

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const symbols = typeof args.symbols === "string" ? args.symbols.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const horizonDays = typeof args.horizon === "string" ? Number(args.horizon) : undefined;
  const grid = args.grid === "contrarian" || args.grid === "both" ? (args.grid as GridChoice) : "momentum";

  if (args.save) {
    if (symbols || horizonDays || grid !== "momentum") console.log("! --save runs the nightly set (all symbols, every holding period, momentum grid) - --symbols/--horizon/--grid are ignored.\n");
    console.log("Backtesting indices and stocks at every trader-type holding period - this takes a while...");
    const { saved, edge } = await runNightlyStrategyValidation();
    console.log(`\n✓ Saved ${saved} verdicts. What auto-pilot may buy, per trading type:`);
    for (const [traderType, days] of Object.entries(TRADER_TYPE_HORIZON)) {
      const of = (scope: "INDEX" | "STOCK") => edge.find((e) => e.scope === scope && e.horizonDays === days)?.strategies ?? [];
      const list = (xs: string[]) => (xs.length ? xs.join(", ") : "nothing");
      console.log(`  ${traderType.padEnd(22)} ${String(days).padStart(2)}-day hold   indices: ${list(of("INDEX"))}   stocks: ${list(of("STOCK"))}`);
    }
    return;
  }

  const result = await validateAcrossSymbols({ symbols, horizonDays, grid }, Object.keys(STRATEGY_CATALOG));

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const withData = result.symbols.filter((s) => s.trades > 0);
  if (withData.length === 0) {
    console.error("No symbol produced any out-of-sample trades - sync daily history first: npm run sync:candles -- --interval=day --all");
    process.exitCode = 1;
    return;
  }

  console.log(`\nSymbols tested: ${result.symbols.length} (${withData.length} with trades)\n`);
  console.log("STRATEGY           VERDICT       TRADES  WIN%   EXPECT%  PF     SHARPE  MAXDD%  T-STAT  SYMBOLS+");
  for (const s of result.strategies) {
    const p = s.pooled;
    console.log(
      `${s.strategy.padEnd(18)} ${s.verdict.padEnd(13)} ${String(p.trades).padStart(6)}  ${fmt(p.winRate === null ? null : p.winRate * 100, 1).padStart(5)}  ${fmt(p.expectancyPercent).padStart(7)}  ${fmt(p.profitFactor, 2).padStart(5)}  ${fmt(p.sharpe, 2).padStart(6)}  ${fmt(p.maxDrawdownPercent, 2).padStart(6)}  ${fmt(p.tStat, 2).padStart(6)}  ${s.symbolsPositive}/${s.symbolsTested}`
    );
    for (const reason of s.reasons) console.log(`   - ${reason}`);
  }
  if (result.pricingCheck) {
    const p = result.pricingCheck;
    console.log(`\nPricing check vs recorded quotes: ${p.verdict}`);
    for (const bucket of [p.overall, ...p.byMoneyness]) {
      console.log(`   ${bucket.bucket.padEnd(28)} n=${String(bucket.samples).padStart(5)}  median |err| ${fmt(bucket.medianAbsErrorPercent, 1)}%  bias ${fmt(bucket.meanBiasPercent, 1)}%  quoted spread ${fmt(bucket.medianQuotedSpreadPercent, 1)}%`);
    }
  }
  if (result.inactiveSymbolsIncluded?.length) console.log(`\nIncluded ${result.inactiveSymbolsIncluded.length} no-longer-tracked symbols (survivorship): ${result.inactiveSymbolsIncluded.join(", ")}`);
  console.log("\nRecommendations (not applied):");
  for (const line of result.recommendations) console.log(` * ${line}`);
  console.log("\nAssumptions:");
  for (const line of result.assumptions) console.log(` - ${line}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());

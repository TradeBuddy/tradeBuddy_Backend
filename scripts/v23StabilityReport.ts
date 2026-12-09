/**
 * V2.3 VAL-03 / DATA-08 - profitability stability and regime breakdown of the stored momentum backtests
 * (storage/momentum-v2/results.json, read-only). Evidence type: THEORETICAL_OPTION_PRICE (Black-Scholes model premiums
 * on index spot data) - research evidence, not validation. Writes storage/v23/val03-data08-stability.json.
 *   npx tsx scripts/v23StabilityReport.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { regimeTable, stabilityReport, type StabilityTrade } from "../src/services/performanceStability.js";

const results = JSON.parse(readFileSync("storage/momentum-v2/results.json", "utf8")) as { generatedAt: string; trades: Record<string, Array<{ date: string; net: number; sym: string; regime: string; rule: string; period: string }>> };
const out: Record<string, unknown> = { generatedAt: new Date().toISOString(), source: "storage/momentum-v2/results.json", sourceGeneratedAt: results.generatedAt, evidenceType: "THEORETICAL_OPTION_PRICE", note: "Model option premiums, not traded prices. Regime = point-in-time label computed from bars up to the entry bar (detectRegime on session.slice(0, k + 1))." };
for (const [variant, trades] of Object.entries(results.trades)) {
  const ts: StabilityTrade[] = trades.map((t) => ({ date: t.date, net: t.net, symbol: t.sym, regime: t.regime, rule: t.rule }));
  out[variant] = {
    stability: stabilityReport(ts),
    regimes: regimeTable(ts, ["BOOK_PROFIT", "TARGET"], ["INDEX_STOP", "STOP"]),
    byPeriod: Object.fromEntries(["train", "validation", "oos"].map((p) => [p, stabilityReport(ts.filter((_, i) => trades[i].period === p)).overall])),
  };
}
mkdirSync("storage/v23", { recursive: true });
writeFileSync("storage/v23/val03-data08-stability.json", JSON.stringify(out, null, 2));
console.log("written storage/v23/val03-data08-stability.json");

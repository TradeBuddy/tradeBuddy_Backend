/**
 * Options backtest on REAL traded option prices (Upstox 1-minute history, Sep 2024 on) - research only.
 *
 *   npx tsx scripts/optionsRealHistoryBacktest.ts                    every underlying with option data
 *   npx tsx scripts/optionsRealHistoryBacktest.ts --symbols=NIFTY,SBIN
 *
 * Writes summary.json, verdicts.csv and trades.csv.gz to storage/options-real-backtest/<IST time>/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { backtestUnderlying, NOT_TESTABLE, RULES, stats, TESTABLE, verdict, type OptionTrade } from "../src/modules/optionsRealBacktest/minuteHistoryBacktest.js";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

async function main() {
  const symbols = arg("symbols")?.split(",") ?? (await prisma.instrument.findMany({ where: { instrumentType: "OPTION" }, distinct: ["underlyingSymbol"], select: { underlyingSymbol: true } }))
    .map((r) => r.underlyingSymbol!).filter(Boolean).sort();
  const stamp = new Date(Date.now() + 19_800_000).toISOString().slice(0, 16).replace(/[T:]/g, "-");
  const outDir = path.resolve("storage/options-real-backtest", stamp);
  mkdirSync(outDir, { recursive: true });
  const trades: OptionTrade[] = [];
  const coverage: Array<Record<string, unknown>> = [];
  const t0 = Date.now();
  for (const [k, s] of symbols.entries()) {
    const t1 = Date.now();
    const r = await backtestUnderlying(s);
    trades.push(...r.trades);
    const st = stats(r.trades);
    coverage.push({ symbol: s, segment: r.segment, quoteDays: r.days, decisions: r.decisions, trades: r.trades.length, skips: r.skips, net: st.net, profitFactor: st.profitFactor });
    console.log(`[${k + 1}/${symbols.length}] ${s}: ${r.days} days with option prices, ${r.trades.length} trades, net ₹${st.net.toLocaleString("en-IN")} PF ${st.profitFactor ?? "-"} (${Math.round((Date.now() - t1) / 1000)}s) skipped ${JSON.stringify(r.skips)}`);
  }
  const dates = [...new Set(trades.map((t) => t.date))].sort();
  const cutDate = dates[Math.floor(dates.length * (1 - RULES.oosShare))] ?? "9999";
  const groups = new Map<string, OptionTrade[]>();
  const add = (k: string, t: OptionTrade) => groups.set(k, [...(groups.get(k) ?? []), t]);
  for (const t of trades) { add(`${t.strategy}|${t.horizon}d|ALL`, t); add(`${t.strategy}|${t.horizon}d|${t.segment}`, t); add(`${t.strategy}|ALL|ALL`, t); }
  const verdicts = [...groups.entries()].map(([k, ts]) => { const [strategy, horizon, segment] = k.split("|"); return { strategy, horizon, segment, ...verdict(ts, cutDate) }; })
    .sort((a, b) => (b.all.profitFactor ?? 0) - (a.all.profitFactor ?? 0));
  const overall = stats(trades);
  const bySegment = Object.fromEntries(["INDEX", "STOCK"].map((s) => [s, stats(trades.filter((t) => t.segment === s))]));
  const byHorizon = Object.fromEntries([1, 2, 3, 5].map((h) => [`${h}d`, stats(trades.filter((t) => t.horizon === h))]));
  const model = trades.filter((t) => t.modelPerUnit !== null);
  const modelCheck = {
    trades: model.length,
    realNetPerLot: Math.round(model.reduce((s, t) => s + t.netPerLot, 0)),
    modelNetPerLot: Math.round(model.reduce((s, t) => s + (t.modelPerUnit as number) * t.lotSize, 0)),
    modelWinRate: model.length ? model.filter((t) => (t.modelPerUnit as number) > 0).length / model.length : null,
    realWinRate: model.length ? model.filter((t) => t.win).length / model.length : null,
  };
  const summary = { generatedAt: new Date().toISOString(), rules: RULES, cutDate, period: { from: dates[0], to: dates[dates.length - 1] }, tested: TESTABLE, notTested: NOT_TESTABLE, overall, bySegment, byHorizon, modelCheck, coverage, verdicts: verdicts.map(({ halves, ...v }) => ({ ...v, halves })) };
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  const csv = (rows: Array<Array<unknown>>) => rows.map((r) => r.map((c) => (typeof c === "string" && /[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c ?? "")).join(",")).join("\n");
  writeFileSync(path.join(outDir, "verdicts.csv"), csv([["Strategy", "Horizon", "Segment", "Status", "Trades", "Win rate", "Profit factor", "Net ₹ (1 lot each)", "Net at wide spreads", "Avg return on risk", "OOS trades", "OOS net", "OOS PF", "Profitable half-years", "Max drawdown", "Reasons"],
    ...verdicts.map((v) => [v.strategy, v.horizon, v.segment, v.status, v.all.trades, v.all.winRate?.toFixed(3), v.all.profitFactor, v.all.net, v.all.netStress, v.all.avgRoR, v.oos.trades, v.oos.net, v.oos.profitFactor, v.profitableHalves.toFixed(2), v.all.maxDrawdown, v.reasons.join("; ")])]));
  writeFileSync(path.join(outDir, "trades.csv.gz"), gzipSync(csv([["Symbol", "Segment", "Strategy", "Horizon", "Date", "Exit date", "Expiry", "Direction", "Regime", "Spot", "Exit spot", "Legs", "Lot", "Gross/unit", "Charges/unit", "Spread/unit", "Net/lot", "Net/lot wide spread", "Risk/unit", "Return on risk", "Model (Black-Scholes) net/lot"],
    ...trades.map((t) => [t.symbol, t.segment, t.strategy, t.horizon, t.date, t.exitDate, t.expiry, t.direction, t.regime, t.spot.toFixed(2), t.exitSpot.toFixed(2), t.legs.map((l) => `${l.action} ${l.strike}${l.type} ${l.entry}->${l.exit}${l.settled ? "(expiry)" : ""}`).join(" | "), t.lotSize, t.grossPerUnit.toFixed(2), t.chargesPerUnit.toFixed(2), t.spreadPerUnit.toFixed(2), Math.round(t.netPerLot), Math.round(t.netStressPerLot), t.riskPerUnit?.toFixed(2), t.returnOnRisk?.toFixed(3), t.modelPerUnit === null ? "" : Math.round(t.modelPerUnit * t.lotSize)])])));
  console.log(`\nDone in ${Math.round((Date.now() - t0) / 60000)} min - ${trades.length} trades, net ₹${overall.net.toLocaleString("en-IN")}, PF ${overall.profitFactor}. Out-of-sample from ${cutDate}. Report: ${outDir}`);
  for (const v of verdicts.filter((x) => x.segment === "ALL" && x.horizon !== "ALL").slice(0, 25)) console.log(`${v.status.padEnd(20)} ${v.strategy.padEnd(18)} ${v.horizon} n=${v.all.trades} PF=${v.all.profitFactor} net=${v.all.net} OOS=${v.oos.net}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

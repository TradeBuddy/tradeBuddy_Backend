// Read-only options P&L report: best strategy + overall profit/loss ratio across all accounts. Writes nothing.
import { PrismaClient } from "@prisma/client";

const p = new PrismaClient();
const MIN_TRADES = 20;
const r2 = (x) => Math.round(x * 100) / 100;
const sum = (a) => a.reduce((s, x) => s + x, 0);

function calc(pnls) {
  const wins = pnls.filter((x) => x > 0);
  const losses = pnls.filter((x) => x < 0);
  const gp = sum(wins);
  const gl = -sum(losses);
  return {
    trades: pnls.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: pnls.length ? r2((wins.length / pnls.length) * 100) : null,
    netPnl: r2(sum(pnls)),
    grossProfit: r2(gp),
    grossLoss: r2(gl),
    profitFactor: gl > 0 ? r2(gp / gl) : gp > 0 ? "no losses" : null,
    avgWin: wins.length ? r2(gp / wins.length) : null,
    avgLoss: losses.length ? r2(gl / losses.length) : null,
    avgWinToAvgLoss: wins.length && losses.length ? r2(gp / wins.length / (gl / losses.length)) : null,
    expectancyPerTrade: pnls.length ? r2(sum(pnls) / pnls.length) : null,
  };
}

function report(title, rows) {
  console.log(`\n==================== ${title} ====================`);
  if (rows.length === 0) {
    console.log("No closed trades with a realized P&L.");
    return;
  }
  const by = new Map();
  for (const r of rows) by.set(r.strategy, [...(by.get(r.strategy) ?? []), r.pnl]);
  const per = [...by].map(([strategy, pnls]) => ({ strategy, ...calc(pnls) })).sort((a, b) => b.netPnl - a.netPnl);

  console.log("\nOVERALL (all strategies, all accounts):");
  console.table([calc(rows.map((r) => r.pnl))]);
  console.log("\nPER STRATEGY (sorted by net P&L):");
  console.table(per);

  const qualified = per.filter((s) => s.trades >= MIN_TRADES && (s.profitFactor === "no losses" || s.profitFactor > 1));
  if (qualified.length) {
    const b = qualified[0];
    console.log(`\nBEST (>= ${MIN_TRADES} trades, profit factor > 1): ${b.strategy} | net ${b.netPnl} | PF ${b.profitFactor} | win ${b.winRatePct}% | ${b.trades} trades`);
  } else {
    const t = per[0];
    console.log(`\nNo strategy has >= ${MIN_TRADES} trades AND profit factor > 1. Highest net (small sample / not proven): ${t.strategy} | net ${t.netPnl} | PF ${t.profitFactor} | ${t.trades} trades`);
  }
}

try {
  // 1) Real locked trades users actually took and exited - realized P&L after estimated charges.
  const tracked = await p.trackedTrade.findMany({
    where: { realizedPnl: { not: null } },
    select: { strategy: true, realizedPnl: true },
  });
  report("OPTIONS - USERS' CLOSED TRADES (realized, after charges)", tracked.map((t) => ({ strategy: t.strategy, pnl: Number(t.realizedPnl) })));

  // 2) Radar predictions settled at expiry - model outcome per lot (hypothetical, not executed).
  const snaps = await p.opportunitySnapshot.findMany({
    where: { realizedPnl: { not: null }, outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] } },
    select: { strategy: true, realizedPnl: true },
  });
  report("OPTIONS - RADAR PREDICTION OUTCOMES (settled, per lot, not executed)", snaps.map((s) => ({ strategy: s.strategy, pnl: Number(s.realizedPnl) })));

  // 3) Backtest verdicts already stored.
  const verdicts = await p.strategyVerdict.findMany({ orderBy: [{ expectancyPercent: "desc" }] });
  console.log("\n==================== OPTIONS - BACKTEST VERDICTS (stored) ====================");
  if (verdicts.length === 0) console.log("No backtest verdicts stored.");
  else console.table(verdicts.map((v) => ({ scope: v.scope, horizonDays: v.horizonDays, strategy: v.strategy, verdict: v.verdict, trades: v.trades, winRatePct: v.winRate == null ? null : r2(v.winRate * (v.winRate <= 1 ? 100 : 1)), expectancyPct: v.expectancyPercent == null ? null : r2(v.expectancyPercent), tStat: v.tStat == null ? null : r2(v.tStat), testedAt: v.testedAt.toISOString().slice(0, 10) })));
} finally {
  await p.$disconnect();
}

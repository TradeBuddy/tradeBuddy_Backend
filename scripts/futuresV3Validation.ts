import { prisma } from "../src/config/database.js";
import { runV3PortfolioValidation } from "../src/modules/futures/v3/v3Runner.service.js";

async function main() {
  const t0 = Date.now();
  const summary = await runV3PortfolioValidation();
  console.log(`V3 validation completed in ${Math.round((Date.now() - t0) / 1000)}s`);
  console.log(`Output directory: ${summary.outDir}`);
  console.log("\n=== REPORT D: VERSION COMPARISON ===");
  console.table(summary.reportD);
  console.log("\n=== REPORT A (Priority & Non-Empty Cohorts) ===");
  console.table(summary.reportA.map((r) => ({
    strategy: r.strategy, style: r.style, side: r.side, closed: r.closedTrades, open: r.openTrades,
    realised: r.realisedPnl, unrealised: r.unrealisedPnl, pf: r.pf, verdict: r.verdict,
  })));
  console.log("\n=== REPORT B: CAPITALS (P01-P07) ===");
  console.table(summary.reportB_capitals.map((p) => ({
    id: p.capitalId, capital: p.capitalLabel, taken: p.takenTrades, rejected: p.rejectedTrades,
    netPnl: p.netPnl, returnPct: p.returnPct, ddPct: p.maxDrawdownPct, pf: p.profitFactor,
    insuffCap: p.rejections.INSUFFICIENT_CAPITAL,
  })));
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

/**
 * The radar's live paper-trading record: every WATCH/READY prediction the
 * scanner persisted, settled at expiry against real daily candles (the
 * server does this every 30 minutes). Read-only.
 *
 *   npm run paper:report
 *   npm run paper:report -- --settle      (settle anything expired first)
 *   npm run paper:report -- --from=2026-10-01
 */
import { disconnectDatabase } from "../src/config/database.js";
import { evaluateBatchPendingSnapshots, getPerformanceMetrics } from "../src/services/performanceAnalytics.service.js";
import type { MetricGroupDto } from "../src/models/opportunitySnapshot.model.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    const [key, value] = arg.replace(/^--/, "").split("=");
    args[key] = value ?? true;
  }
  return args;
}

const fmt = (value: number | null | undefined, digits = 1) => (value === null || value === undefined || !Number.isFinite(value) ? "-" : value.toFixed(digits));

function printGroup(title: string, groups: MetricGroupDto[]): void {
  if (!groups.length) return;
  console.log(`\n${title}`);
  console.log("GROUP                    SETUPS  READY  CLOSED  WIN%    AVG P&L    PF");
  for (const g of groups) {
    console.log(
      `${g.category.slice(0, 24).padEnd(24)} ${String(g.totalSetups).padStart(6)}  ${String(g.readySetups).padStart(5)}  ${String(g.closedTrades).padStart(6)}  ${fmt(g.winRatePercent).padStart(5)}  ${fmt(g.avgRealizedPnl, 0).padStart(9)}  ${fmt(g.profitFactor, 2).padStart(5)}`
    );
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.settle) {
    let total = 0;
    for (;;) {
      const { evaluated } = await evaluateBatchPendingSnapshots(50);
      total += evaluated;
      if (evaluated < 50) break;
    }
    console.log(`Settled ${total} expired prediction(s).`);
  }

  const from = typeof args.from === "string" ? new Date(args.from) : undefined;
  const metrics = await getPerformanceMetrics(from ? { from } : undefined);
  const o = metrics.overall;
  console.log(`\nPaper record${from ? ` since ${args.from}` : ""} (computed ${metrics.computedAt})`);
  console.log(`Setups persisted: ${o.totalSetupsGenerated} (READY ${o.readySetupsCount}, WATCH ${o.watchSetupsCount}, EMERGING ${o.emergingSetupsCount})`);
  console.log(`Still open (awaiting expiry/candles): ${o.pendingEvaluationCount}`);
  console.log(`Settled: ${o.closedTradesCount}  wins ${o.wins} / losses ${o.losses}  win rate ${fmt(o.winRatePercent)}%`);
  console.log(`P&L per trade (₹, per lot, at expiry, before costs): avg ${fmt(o.avgRealizedPnl, 0)}  total ${fmt(o.totalRealizedPnl, 0)}  PF ${fmt(o.profitFactor, 2)}`);
  if (o.closedTradesCount < 30) console.log(`Only ${o.closedTradesCount} settled trades - far too few to judge; keep the radar running through more expiries.`);

  printGroup("By strategy", metrics.byStrategy);
  printGroup("By regime", metrics.byRegime);
  printGroup("By India VIX tier", metrics.byVixTier);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());

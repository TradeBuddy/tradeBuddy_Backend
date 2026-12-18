/**
 * Settles again the predictions whose outcome was recorded before 16:15 IST on their expiry day (on an unfinished
 * price). Run scripts/repairFormingCandles.ts --apply first: a day whose candle isn't final yet is skipped.
 *
 *   npx tsx scripts/resettleEarlyOutcomes.ts            (preview: changes nothing)
 *   npx tsx scripts/resettleEarlyOutcomes.ts --apply
 */
import { prisma } from "../src/config/database.js";
import { evaluateSnapshotOutcome } from "../src/services/performanceAnalytics.service.js";
import { istDateKey } from "../src/utils/marketHours.js";

const apply = process.argv.includes("--apply");
const settled = await prisma.opportunitySnapshot.findMany({
  where: { outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] }, closedAt: { not: null } },
  select: { id: true, underlyingSymbol: true, expiry: true, closedAt: true, outcomeStatus: true, realizedPnl: true },
});
const early = settled.filter((row) => row.closedAt! < new Date(`${istDateKey(row.expiry)}T16:15:00+05:30`));
console.log(`${early.length} of ${settled.length} settled predictions were settled before the close`);

const changes = new Map<string, number>();
for (const row of early) {
  let result = "would settle again";
  if (apply) {
    try {
      const after = await evaluateSnapshotOutcome(row.id);
      const samePnl = Math.abs((after.realizedPnl ?? 0) - Number(row.realizedPnl)) < 0.01;
      result = `${row.outcomeStatus} -> ${after.outcomeStatus}${samePnl ? ", same P&L" : ", P&L changed"}`;
    } catch (error) {
      result = `skipped: ${(error as Error).message.replace(/'[^']*'/, "")}`;
    }
  }
  const key = `${row.underlyingSymbol} ${istDateKey(row.expiry)}: ${result}`;
  changes.set(key, (changes.get(key) ?? 0) + 1);
}
for (const [key, count] of changes) console.log(`${String(count).padStart(5)}  ${key}`);
await prisma.$disconnect();
process.exit(0);

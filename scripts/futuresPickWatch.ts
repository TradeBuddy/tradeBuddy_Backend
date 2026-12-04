/**
 * Watches today's live radar setups and prints one line for each NEW setup, saying whether it passes the frozen best
 * rules (research only - a "pick" is still WATCH / paper only, never a recommendation). Polls every 60 s until 15:00 IST.
 *
 *   npx tsx scripts/futuresPickWatch.ts
 */
import { prisma } from "../src/config/database.js";
import { evaluateBestRadar } from "../src/modules/futures/bestRadar/bestRadar.rules.js";
import type { FuturesPrediction } from "../src/modules/futures/types/radar.types.js";

const IST = 19_800_000;
const ist = (t: number) => new Date(t + IST).toISOString().slice(11, 16);
const today = new Date(Date.now() + IST).toISOString().slice(0, 10);
const from = new Date(Date.parse(`${today}T${process.env.SINCE ?? "09:15"}:00+05:30`)); // SINCE=HH:MM skips setups already reported
const until = Date.parse(`${today}T15:00:00+05:30`);
const seen = new Set<string>();

while (Date.now() < until) {
  try {
    const rows = await prisma.futuresPrediction.findMany({ where: { predictedAt: { gte: from } }, orderBy: { predictedAt: "asc" } });
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const b = evaluateBestRadar(r.payload as unknown as FuturesPrediction, { now: r.predictedAt.getTime(), capital: null });
      const fails = b.checks.filter((x) => x.result === "FAIL" && x.id !== "VALIDATION").map((x) => x.id);
      const plan = `entry ${b.plan.entryMin}-${b.plan.entryMax} stop ${b.plan.stopLoss} T1 ${b.plan.targets[0]} lot ${b.plan.lotSize} risk/lot Rs ${b.plan.netLossAtStopPerLot ? Math.round(b.plan.netLossAtStopPerLot) : "-"}`;
      console.log(`${ist(r.predictedAt.getTime())} ${r.underlying} ${r.profile} ${r.signal} ${r.strategyId}${b.supportingStrategies.length ? " +" + b.supportingStrategies.join("+") : ""} -> ${b.candidate ? "BEST-RULES PICK (paper only)" : "blocked " + fails.join(",")} | ${plan}`);
    }
  } catch (error) {
    console.log(`watch error: ${(error as Error).message}`);
  }
  await new Promise((r) => setTimeout(r, 60_000));
}
console.log("15:00 IST - Intraday cut-off reached, watch ended");
await prisma.$disconnect();

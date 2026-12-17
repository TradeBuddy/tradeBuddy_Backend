/**
 * Futures signal replay and validation - research only (no orders, nothing activated).
 *
 *   npm run futures:replay                         all profiles, every futures underlying
 *   npm run futures:replay -- --profiles=SWING     one profile
 *   npm run futures:replay -- --symbols=NIFTY,SBIN
 *   npm run futures:replay -- --long-history --futures-context   1-minute history since 2022 + real futures OI (research)
 *
 * Writes CSV per table, futures-replay-report.xlsx, scans.jsonl.gz and summary.json to storage/futures-replay/<runId>/
 * and keeps every unique recommendation in FuturesReplaySignal.
 */
import { prisma } from "../src/config/database.js";
import { runReplay } from "../src/modules/futures/replay/futuresReplay.service.js";
import type { Profile } from "../src/modules/futures/strategies/types.js";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

async function main() {
  const profiles = arg("profiles")?.split(",") as Profile[] | undefined;
  const symbols = arg("symbols")?.split(",");
  const positionalRr = arg("positional-rr") as "T1" | "T2" | undefined;
  const result = await runReplay({
    profiles, symbols, longHistory: process.argv.includes("--long-history"), futuresContext: process.argv.includes("--futures-context"),
    indexFuturesVolume: process.argv.includes("--index-futures-volume"), ...(positionalRr ? { radarOverride: { positionalRewardRiskBasis: positionalRr } } : {}),
  });
  console.log(`Replay ${result.runId} done - report in ${result.outDir}`);
  for (const p of result.summary.profiles) console.log(`${p.profile}: ${p.scans} scans, ${p.recommendations} recommendations, ${p.executed} executed, net ₹${p.original.netPnl}`);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());

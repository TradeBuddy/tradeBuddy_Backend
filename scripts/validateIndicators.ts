/**
 * Out-of-sample validation of the TradingView indicator read (TA_INDICATORS) on stored daily candles. Run on the
 * server, where DATABASE_URL points at the real DB.
 *
 *   npm run validate:indicators                       report only
 *   npm run validate:indicators -- --save             also store the verdict
 *   npm run validate:indicators -- --horizon 3 RELIANCE TCS    3-day horizon, only these symbols
 *
 * A stored KEEP still does nothing until an admin applies it (POST /api/admin/feature-weights
 * { "feature": "TA_INDICATORS", "weight": <= recommendedWeight }).
 */
import { prisma } from "../src/config/database.js";
import { runIndicatorValidation } from "../src/services/indicatorValidation.service.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const persist = args.includes("--save");
  const h = args.indexOf("--horizon");
  const horizonDays = h >= 0 ? Number(args[h + 1]) : undefined;
  const symbols = args.filter((arg, i) => !arg.startsWith("--") && !(h >= 0 && i === h + 1));

  const report = await runIndicatorValidation({ symbols, horizonDays, persist });
  const v = report.verdict;
  const pct = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
  console.log(`${report.symbols.length} symbols, ${report.observations} observations, ${report.periodFrom} .. ${report.periodTo}, ${report.horizonDays}-day horizon, ${report.folds.length} folds`);
  console.log(`Engine alone:        ${pct(v.baselineTestHitRate)} hit rate`);
  console.log(`Engine + indicators: ${pct(v.withFeatureTestHitRate)} hit rate (${v.testCalls} out-of-sample calls)`);
  console.log(`Indicators alone:    ${pct(v.indicatorOnlyTestHitRate)} hit rate (context only)`);
  console.log(`Verdict: ${v.verdict} - ${v.reason}`);
  if (v.verdict === "KEEP") console.log(`Recommended weight: ${v.recommendedWeight}${report.persisted ? " (saved - apply it to turn it on)" : " (rerun with --save to store it)"}`);
  else if (report.persisted) console.log("Saved. The INDICATORS group stays at weight 0.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

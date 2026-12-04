import { prisma } from "../src/config/database.js";
import { runV4Validation } from "../src/modules/futures/v4/v4Runner.service.js";

async function main() {
  const t0 = Date.now();
  const s = await runV4Validation();
  console.log(`V4 validation completed in ${Math.round((Date.now() - t0) / 1000)}s -> ${s.outDir}`);
  console.log("\n=== RECONCILIATION & ATR VERIFICATION ===");
  console.log(JSON.stringify(s.reconciliation, null, 2));
  console.log("\n=== REPORT A: EXIT MODELS ===");
  console.table(s.reportA_exits);
  console.log("\n=== REPORT D: VERSION COMPARISON ===");
  console.table(s.reportD);
  console.log("\n=== STRESS TESTS (EXP-02 / EXIT-04) ===");
  console.table(s.stressResults);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

/**
 * Saves the real option-price gate results of one optionsResearchV2 run (config B = production rules on real prices,
 * corrected execution) into OptionRealEvidence, read only when OPTIONS_EVIDENCE_SOURCE=REAL_CONFIRMED.
 *   npx tsx scripts/optionsRealEvidenceSave.ts --dir=storage/options-research-v2/<run> [--config=B]
 * Replaces every row (one row per scope x horizon x strategy). Execution in that evidence is ESTIMATED from candles.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import { prisma } from "../src/config/database.js";

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];

async function main(): Promise<void> {
  const dir = path.resolve(arg("dir") ?? "");
  const config = arg("config") ?? "B";
  const report = JSON.parse(readFileSync(path.join(dir, "report.json"), "utf8"));
  const trades: Array<{ strategy: string; segment: string; horizon: number; entryDate: string; exitDate: string }> = JSON.parse(gunzipSync(readFileSync(path.join(dir, `trades-${config}.json.gz`))).toString());
  const span = new Map<string, { from: string; to: string }>();
  for (const t of trades) {
    const k = `${t.segment}|${t.horizon}|${t.strategy}`;
    const s = span.get(k);
    if (!s) span.set(k, { from: t.entryDate, to: t.exitDate });
    else { if (t.entryDate < s.from) s.from = t.entryDate; if (t.exitDate > s.to) s.to = t.exitDate; }
  }
  const computedAt = new Date(report.generatedAt);
  const rows = (report.gates as any[]).filter((g) => g.config === config && /^\d+$/.test(g.horizon)).map((g) => {
    const s = span.get(`${g.segment}|${g.horizon}|${g.strategy}`)!;
    const quarters = g.checks.find((c: any) => c.gate.includes("profitable quarters"))?.value as string | undefined;
    return {
      scope: g.segment, horizonDays: Number(g.horizon), strategy: g.strategy, configId: config, engineVersion: "optionsRealBacktest-v2",
      classification: g.classification, trades: g.trades, netPnl: g.net, profitFactor: g.pf, avgR: g.avgR,
      profitableWindows: quarters ? Number(quarters.split("%")[0]) / 100 : null, holmP: g.holmP,
      evidenceFrom: new Date(`${s.from}T00:00:00Z`), evidenceTo: new Date(`${s.to}T00:00:00Z`), computedAt,
      reasons: [g.why, "estimated execution from 1-minute candles (no historical bid/ask)"],
    };
  });
  await prisma.$transaction([prisma.optionRealEvidence.deleteMany({}), prisma.optionRealEvidence.createMany({ data: rows })]);
  const by: Record<string, number> = {};
  for (const r of rows) by[r.classification] = (by[r.classification] ?? 0) + 1;
  console.log(`Saved ${rows.length} rows from ${path.basename(dir)} config ${config}:`, by);
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

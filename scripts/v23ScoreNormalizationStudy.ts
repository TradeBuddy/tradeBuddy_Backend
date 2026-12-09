/**
 * V2.3 OPT-01 controlled research (read-only): how the authoritative normalized options score relates to the live
 * clamped score on recorded opportunity snapshots. Method fixed before running: percentile-equivalent mapping of the
 * live READY (80) and WATCH (65) cut-offs. Output is research only - live thresholds are NOT changed by this script.
 * Run: npx tsx --env-file=.env scripts/v23ScoreNormalizationStudy.ts
 */
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";
import { normalizedOptionsScore } from "../src/services/scoring.service.js";

const rows = await prisma.opportunitySnapshot.findMany({ select: { id: true, score: true, scoreBreakdown: true, dataQualityScore: true, generatedAt: true }, orderBy: { generatedAt: "asc" } });
const pairs: Array<{ live: number; norm: number }> = [];
for (const r of rows) {
  const b = r.scoreBreakdown as Record<string, number> | null;
  if (!b || typeof r.score !== "number") continue;
  pairs.push({ live: r.score, norm: normalizedOptionsScore(b as never, null, r.dataQualityScore ?? 1).final });
}
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
const liveS = sorted(pairs.map((p) => p.live));
const normS = sorted(pairs.map((p) => p.norm));
const pct = (xs: number[], q: number) => xs.length ? xs[Math.min(xs.length - 1, Math.floor(q * xs.length))] : null;
const share = (xs: number[], t: number) => xs.length ? xs.filter((x) => x >= t).length / xs.length : null;
const equiv = (cut: number) => { const s = share(liveS, cut); return s === null ? null : pct(normS, 1 - s); };
const out = {
  generatedAt: new Date().toISOString(), method: "percentile-equivalent mapping, fixed before running", snapshots: pairs.length,
  range: rows.length ? { from: rows[0].generatedAt, to: rows[rows.length - 1].generatedAt } : null,
  live: { p10: pct(liveS, 0.1), p50: pct(liveS, 0.5), p90: pct(liveS, 0.9), shareAtOrAbove80: share(liveS, 80), shareAtOrAbove65: share(liveS, 65) },
  normalized: { p10: pct(normS, 0.1), p50: pct(normS, 0.5), p90: pct(normS, 0.9), shareAtOrAbove80: share(normS, 80), shareAtOrAbove65: share(normS, 65) },
  percentileEquivalentCutoffs: { ready80: equiv(80), watch65: equiv(65) },
  caveat: "Snapshots are only setups the engine persisted (WATCH or better), so the sample is truncated; equivalence is descriptive, not a validated threshold. Live gating unchanged.",
};
writeFileSync("storage/v23/score-normalization-study.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);

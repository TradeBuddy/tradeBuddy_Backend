/**
 * Judges the pre-registered hypotheses (research/futures/registry.json) on UNTOUCHED data only: forward-tracked
 * Swing SELL predictions (SIGNAL or RESEARCH track) issued on/after `policy.untouchedFrom` whose paper evaluation has
 * finished. Conditions come from the market-regime read stored with each prediction at issue time (no look-ahead).
 * Prints n, mean net R per group, a block-bootstrap one-sided p-value and Holm-adjusted p-values. Changes nothing.
 *
 *   npx tsx scripts/futuresHypotheses.ts
 */
import { readFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";

const registry = JSON.parse(readFileSync("research/futures/registry.json", "utf8"));
const from = new Date(registry.policy.untouchedFrom);
const rows = await prisma.futuresPrediction.findMany({
  where: { profile: "SWING", signal: "SELL", predictedAt: { gte: from }, evaluation: { isFinal: true, netR: { not: null } } },
  select: { predictedAt: true, strategyId: true, payload: true, evaluation: { select: { netR: true } } },
  orderBy: { predictedAt: "asc" },
});
type R = { r: number; vix: number | null; vix5: number | null; breadth: number | null };
const trades: R[] = rows.map((x) => {
  const reg = (x.payload as { intelligence?: { regime?: { vix: number | null; breadth: number | null } } } | null)?.intelligence?.regime;
  const vixCheck = ((x.payload as { riskChecks?: Array<{ check: string; detail: string }> } | null)?.riskChecks ?? []).find((c) => c.check === "India VIX not spiking")?.detail;
  const m = vixCheck?.match(/([+-]?\d+(?:\.\d+)?)% over 5 sessions/);
  return { r: x.evaluation!.netR!, vix: reg?.vix ?? null, vix5: m ? Number(m[1]) : null, breadth: reg?.breadth ?? null };
});

function bootP(a: number[], b: number[], sign: 1 | -1, iters = 4000): number {
  // One-sided p for sign * (mean(a) - mean(b)) <= 0; resampling blocks of 5 consecutive trades within each group.
  let seed = 99; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const draw = (xs: number[]) => { const out: number[] = []; while (out.length < xs.length) { const s = Math.floor(rnd() * Math.max(1, xs.length - 4)); out.push(...xs.slice(s, s + 5)); } out.length = xs.length; return out.reduce((p, q) => p + q, 0) / xs.length; };
  let bad = 0; for (let k = 0; k < iters; k++) if (sign * (draw(a) - draw(b)) <= 0) bad++;
  return bad / iters;
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const tests: Array<{ id: string; a: R[]; b: R[]; sign: 1 | -1; text: string }> = [
  { id: "H01", a: trades.filter((t) => t.vix !== null && t.vix >= 18), b: trades.filter((t) => t.vix !== null && t.vix < 18), sign: -1, text: "VIX >= 18 worse" },
  { id: "H02", a: trades.filter((t) => t.breadth !== null && t.breadth <= 0.4), b: trades.filter((t) => t.breadth !== null && t.breadth > 0.4), sign: -1, text: "breadth <= 40% worse" },
  { id: "H03", a: trades.filter((t) => t.vix !== null && t.vix < 15 && (t.vix5 ?? 0) <= 10 && t.breadth !== null && t.breadth >= 0.4 && t.breadth <= 0.7), b: trades.filter((t) => !(t.vix !== null && t.vix < 15 && (t.vix5 ?? 0) <= 10 && t.breadth !== null && t.breadth >= 0.4 && t.breadth <= 0.7)), sign: 1, text: "calm conditions better" },
];
const min = 30;
console.log(`Untouched data from ${from.toISOString()}: ${trades.length} finished Swing SELL paper trades`);
const ps = tests.map((t) => ({ ...t, p: t.a.length >= min && t.b.length >= min ? bootP(t.a.map((x) => x.r), t.b.map((x) => x.r), t.sign) : null }));
const ranked = ps.filter((t) => t.p !== null).sort((x, y) => x.p! - y.p!);
const holm = new Map(ranked.map((t, i) => [t.id, Math.min(1, t.p! * (ranked.length - i))]));
for (const t of ps) console.log(`${t.id} ${t.text}: n ${t.a.length} vs ${t.b.length}, mean R ${mean(t.a.map((x) => x.r)).toFixed(3)} vs ${mean(t.b.map((x) => x.r)).toFixed(3)}${t.p === null ? ` - INSUFFICIENT (needs ${min} per group)` : `, p ${t.p.toFixed(4)}, Holm ${holm.get(t.id)!.toFixed(4)} -> ${holm.get(t.id)! < 0.05 ? "CONFIRMED" : "NOT CONFIRMED"}`}`);
await prisma.$disconnect();

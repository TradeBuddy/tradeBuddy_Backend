/**
 * Direction research (research only): `npx tsx scripts/optionsDirectionResearch.ts`
 * Writes storage/options-research-v2/direction.json (+ walk-forward probabilities for the options backtest, F).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import { loadCompletedDailyBars, type DailyBar } from "../src/services/backtest.service.js";
import { auc, featureRows, FEATURES, fit, score, type Row } from "../src/modules/optionsRealBacktest/v2/directionResearch.js";

const INDICES = new Set(["NIFTY", "SENSEX", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "BANKEX"]);
const OUT = path.resolve("storage/options-research-v2");
const TEST_YEARS = Array.from({ length: 2026 - 2012 + 1 }, (_, i) => 2012 + i);
const CAP = 60_000;

function sample<T>(xs: T[], n: number): T[] { if (xs.length <= n) return xs; const step = xs.length / n; return Array.from({ length: n }, (_, i) => xs[Math.floor(i * step)]); }

async function main() {
  mkdirSync(OUT, { recursive: true });
  const symbols = (await prisma.instrument.findMany({ where: { instrumentType: "OPTION" }, distinct: ["underlyingSymbol"], select: { underlyingSymbol: true } })).map((r) => r.underlyingSymbol!).sort();
  const load = async (s: string) => (await loadCompletedDailyBars(s, new Date(Date.UTC(2000, 0, 1)), new Date())).bars;
  const nifty = await load("NIFTY");
  const vixBars = await load("INDIA VIX").catch(() => [] as DailyBar[]);
  const bench = new Map(nifty.map((b) => [b.date, b.close])), vix = new Map(vixBars.map((b) => [b.date, b.close]));
  const result: Record<string, unknown> = { generatedAt: new Date().toISOString(), features: FEATURES, testYears: TEST_YEARS };
  const probs: Record<string, [number, number]> = {};
  for (const h of [1, 3, 5]) {
    const rows: Row[] = [];
    for (const s of symbols) {
      const bars = await load(s).catch(() => null);
      if (!bars || bars.length < 300) continue;
      rows.push(...featureRows(s, INDICES.has(s) ? "INDEX" : "STOCK", bars, h, bench, nifty.map((b) => b.date), vix, vixBars.map((b) => b.date)));
    }
    console.log(`h=${h}: ${rows.length} rows`);
    for (const seg of ["INDEX", "STOCK"] as const) {
      const R = rows.filter((r) => r.segment === seg && Number.isFinite(r.hurdle));
      const key = `${seg}_h${h}`;
      // 1. The live engine's direction calls on unseen history (it has no fitted parameters).
      const calls = R.filter((r) => r.year >= 2012 && (r.engineDir === "UP" || r.engineDir === "DOWN"));
      const hit = calls.filter((r) => (r.engineDir === "UP" ? r.ret > 0 : r.ret < 0)).length;
      const bigHit = calls.filter((r) => (r.engineDir === "UP" ? r.ret > r.hurdle : r.ret < -r.hurdle)).length;
      const upShare = R.filter((r) => r.year >= 2012 && r.ret > 0).length / R.filter((r) => r.year >= 2012).length;
      const byDir = Object.fromEntries(["UP", "DOWN"].map((d) => { const c = calls.filter((r) => r.engineDir === d); return [d, { calls: c.length, accuracy: c.filter((r) => (d === "UP" ? r.ret > 0 : r.ret < 0)).length / (c.length || 1), moveBeyondHurdle: c.filter((r) => (d === "UP" ? r.ret > r.hurdle : r.ret < -r.hurdle)).length / (c.length || 1) }]; }));
      // 2. Walk-forward models: BULL (ret > +hurdle) and BEAR (ret < -hurdle).
      const labels = { BULL: (r: Row) => (r.ret > r.hurdle ? 1 : 0), BEAR: (r: Row) => (r.ret < -r.hurdle ? 1 : 0) } as const;
      const all = FEATURES.map((_, i) => i);
      const models: Record<string, unknown> = {};
      const wfScores: Record<"BULL" | "BEAR", Array<{ r: Row; p: number }>> = { BULL: [], BEAR: [] };
      for (const [lab, fn] of Object.entries(labels) as Array<["BULL" | "BEAR", (r: Row) => number]>) {
        const coefs: number[][] = [];
        for (const Y of TEST_YEARS) {
          const embargo = `${Y - 1}-12-20`;
          const train = sample(R.filter((r) => r.year < Y && r.date < embargo), CAP);
          const test = R.filter((r) => r.year === Y);
          if (train.length < 2000 || !test.length) continue;
          const m = fit(train, train.map(fn), all, 5);
          coefs.push(m.w.slice(1));
          score(m, test).forEach((p, i) => wfScores[lab].push({ r: test[i], p }));
        }
        const ys = wfScores[lab].map((x) => fn(x.r)), ps = wfScores[lab].map((x) => x.p);
        // Univariate walk-forward AUC per feature (same protocol, one input at a time).
        const uni = FEATURES.map((name, c) => {
          const sc: number[] = [], yy: number[] = [];
          for (const Y of TEST_YEARS) {
            const train = sample(R.filter((r) => r.year < Y && r.date < `${Y - 1}-12-20`), 30_000), test = R.filter((r) => r.year === Y);
            if (train.length < 2000 || !test.length || test.every((r) => r.x[c] === null)) continue;
            const m = fit(train, train.map(fn), [c], 1);
            score(m, test).forEach((p, i) => { sc.push(p); yy.push(fn(test[i])); });
          }
          return { feature: name, auc: sc.length ? round(auc(sc, yy) ?? 0.5, 4) : null };
        }).sort((a, b) => (b.auc ?? 0) - (a.auc ?? 0));
        const signStable = FEATURES.map((name, j) => { const s = coefs.map((w) => Math.sign(w[j])); const pos = s.filter((x) => x > 0).length; return { feature: name, positiveYears: pos, negativeYears: s.length - pos, meanCoef: round(coefs.reduce((a, w) => a + w[j], 0) / (coefs.length || 1), 3) }; });
        const deciles = Array.from({ length: 10 }, (_, d) => { const sorted = [...wfScores[lab]].sort((a, b) => a.p - b.p); const part = sorted.slice(Math.floor((d * sorted.length) / 10), Math.floor(((d + 1) * sorted.length) / 10)); return { decile: d + 1, meanP: round(part.reduce((a, x) => a + x.p, 0) / (part.length || 1), 3), actual: round(part.filter((x) => fn(x.r) === 1).length / (part.length || 1), 3) }; });
        const pre = wfScores[lab].filter((x) => x.r.year < 2024).map((x) => x.p).sort((a, b) => a - b);
        const theta = pre[Math.floor(pre.length * 0.7)] ?? 0.5;
        const precision = (from: number, to: number) => { const s = wfScores[lab].filter((x) => x.r.year >= from && x.r.year <= to && x.p >= theta); const base = wfScores[lab].filter((x) => x.r.year >= from && x.r.year <= to); return { selected: s.length, hitRate: round(s.filter((x) => fn(x.r) === 1).length / (s.length || 1), 3), baseRate: round(base.filter((x) => fn(x.r) === 1).length / (base.length || 1), 3) }; };
        models[lab] = { walkForwardAuc: round(auc(ps, ys) ?? 0.5, 4), univariate: uni, signStability: signStable, calibration: deciles, theta70: round(theta, 4), precisionPre2024: precision(2012, 2023), precision2024on: precision(2024, 2026) };
      }
      for (const x of wfScores.BULL) if (x.r.year >= 2024) probs[`${x.r.symbol}|${x.r.date}|${h}`] = [round(x.p, 4), 0];
      for (const x of wfScores.BEAR) if (x.r.year >= 2024) { const k = `${x.r.symbol}|${x.r.date}|${h}`; probs[k] = [probs[k]?.[0] ?? 0, round(x.p, 4)]; }
      result[key] = { rows: R.length, engine: { calls: calls.length, accuracy: round(hit / (calls.length || 1), 4), moveBeyondHurdle: round(bigHit / (calls.length || 1), 4), marketUpShare: round(upShare, 4), byDirection: byDir }, models };
      const mm = models as Record<string, { walkForwardAuc: number; theta70: number; precisionPre2024: unknown; precision2024on: unknown }>;
      console.log(`  ${key}: engine acc ${round(hit / (calls.length || 1), 3)} (up-share ${round(upShare, 3)}), BULL AUC ${mm.BULL.walkForwardAuc}, BEAR AUC ${mm.BEAR.walkForwardAuc}`);
    }
  }
  result.thresholds = Object.fromEntries(Object.entries(result).filter(([k]) => k.includes("_h")).map(([k, v]) => [k, { BULL: (v as any).models.BULL.theta70, BEAR: (v as any).models.BEAR.theta70 }]));
  writeFileSync(path.join(OUT, "direction.json"), JSON.stringify(result, null, 2));
  writeFileSync(path.join(OUT, "direction-probabilities.json"), JSON.stringify(probs));
  console.log(`Done - ${OUT}/direction.json`);
}
const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

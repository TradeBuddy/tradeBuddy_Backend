/**
 * Futures Radar V7 opportunity ranking (pure). Ranks ELIGIBLE opportunities (after the technical, evidence and risk
 * checks) using only what is known at the decision time. The weights are fixed in advance (V7 pre-registration) and are
 * not fitted to any outcome. Ranking never makes an ineligible opportunity eligible.
 *
 * composite = shrunk expectancy x confidence - expected cost + reward/risk bonus + regime + liquidity + technical - correlation
 *   shrunk expectancy  E x n / (n + 30)            (historical mean net R of the cohort, pulled to 0 when the sample is small)
 *   confidence         1 - 1 / sqrt(n + 1)
 *   expected cost      round-trip charges / planned risk (in R)
 *   reward/risk bonus  0.05 x min(R:R - 1, 2)       (only above 1:1)
 *   regime             +0.05 compatible, -0.15 incompatible, 0 unknown
 *   liquidity          0 GOOD, -0.05 UNKNOWN, -0.10 THIN
 *   technical          (score - 70) / 1000
 *   correlation        -0.10 per open position in the same sector and direction
 */

export interface RankInput {
  id: string;
  /** Historical mean net R of the opportunity's cohort, computed from trades completed BEFORE the decision time. */
  expectancyR: number | null;
  sample: number;
  stdR?: number | null;
  costR: number;
  rewardRisk: number | null;
  regimeCompatible: boolean | null;
  liquidity: "GOOD" | "THIN" | "UNKNOWN";
  technicalScore: number;
  sameSectorOpen: number;
  /** Planned risk per lot and margin per lot (for capital efficiency). */
  riskPerLot?: number;
  marginPerLot?: number;
  /** Decision timestamp (ms) - first-come-first-served order. */
  time: number;
}

export const RANK_WEIGHTS = Object.freeze({ shrinkK: 30, rrBonus: 0.05, regimeGood: 0.05, regimeBad: -0.15, liqUnknown: -0.05, liqThin: -0.1, techCenter: 70, techScale: 1000, corrPenalty: -0.1 });

export function compositeScore(x: RankInput): number {
  const n = Math.max(0, x.sample);
  const e = x.expectancyR ?? 0;
  const shrunk = (e * n) / (n + RANK_WEIGHTS.shrinkK);
  const confidence = 1 - 1 / Math.sqrt(n + 1);
  const rr = x.rewardRisk === null ? 0 : RANK_WEIGHTS.rrBonus * Math.min(Math.max(x.rewardRisk - 1, 0), 2);
  const regime = x.regimeCompatible === null ? 0 : x.regimeCompatible ? RANK_WEIGHTS.regimeGood : RANK_WEIGHTS.regimeBad;
  const liq = x.liquidity === "GOOD" ? 0 : x.liquidity === "THIN" ? RANK_WEIGHTS.liqThin : RANK_WEIGHTS.liqUnknown;
  const tech = (x.technicalScore - RANK_WEIGHTS.techCenter) / RANK_WEIGHTS.techScale;
  return shrunk * confidence - x.costR + rr + regime + liq + tech + RANK_WEIGHTS.corrPenalty * x.sameSectorOpen;
}

export type RankMethod = "FCFS" | "TECHNICAL" | "EXPECTED_R" | "CAPITAL_EFFICIENCY" | "RISK_ADJUSTED" | "COMPOSITE";

/** Higher first (FCFS: earlier first). Ties keep the input order. */
export function rankBy(method: RankMethod, xs: RankInput[]): RankInput[] {
  const key = (x: RankInput): number => {
    const n = Math.max(0, x.sample), e = x.expectancyR ?? 0, shrunk = (e * n) / (n + RANK_WEIGHTS.shrinkK);
    switch (method) {
      case "FCFS": return -x.time;
      case "TECHNICAL": return x.technicalScore;
      case "EXPECTED_R": return shrunk;
      case "CAPITAL_EFFICIENCY": return x.riskPerLot && x.marginPerLot ? (shrunk * x.riskPerLot) / x.marginPerLot : -Infinity;
      case "RISK_ADJUSTED": return x.stdR && x.stdR > 0 ? shrunk / x.stdR : shrunk;
      case "COMPOSITE": return compositeScore(x);
    }
  };
  return xs.map((x, i) => ({ x, i, k: key(x) })).sort((a, b) => b.k - a.k || a.i - b.i).map((y) => y.x);
}

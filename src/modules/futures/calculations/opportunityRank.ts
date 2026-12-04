import { permissionFor, type RadarConfig } from "../configurations/radar.config.js";
import type { SideExpectancy } from "./expectancy.js";

/**
 * Cross-contract opportunity ranking by CONSERVATIVE net expectancy per unit of risk (R), then return on margin.
 * Keeps three things apart:
 *   validated - the strongest trade the radar may actually recommend (validated, permitted, READY, conservative edge > 0)
 *   research  - the strongest paper-trading candidate (permitted for paper, not FAILED) - never a recommendation
 *   monitor   - the top five to watch (any visible, not-FAILED side with an estimate)
 * With no validated opportunity the decision is NO_TRADE. Quantity is what the user's capital allows - never forced.
 */

export interface RankInput {
  instrument: string; profile: string; contract: string; expiry: string; segment: "INDEX" | "STOCK"; lotSize: number; referencePrice: number;
  classStatus: string; classDirection: string; expectancy?: { BUY: SideExpectancy | null; SELL: SideExpectancy | null };
}

export interface RankedOpportunity extends SideExpectancy {
  instrument: string; profile: string; contract: string; expiry: string; segment: "INDEX" | "STOCK";
  role: "VALIDATED" | "RESEARCH" | "MONITOR";
  recommendationPermitted: boolean;
  /** Lots the user's risk budget AND margin allow (0 = doesn't fit); null without capital. */
  affordableLots: number | null;
  marginPerLot: number | null;
  /** Conservative net per lot / estimated margin per lot (%). */
  returnOnMarginPct: number | null;
}

export interface OpportunityRanking {
  decision: "TRADE" | "NO_TRADE";
  validated: RankedOpportunity | null;
  research: RankedOpportunity | null;
  monitor: RankedOpportunity[];
  considered: number;
  withHistory: number;
  note: string;
}

export function rankOpportunities(preds: RankInput[], opts: {
  cfg: Pick<RadarConfig, "strategyPermissions" | "defaultPermissions">;
  capital: number | null; riskPct: number;
  marginPercent: { INDEX: number; STOCK: number }; maxMarginUtilisationPct: number; maxLotsPerTrade: number;
}): OpportunityRanking {
  const rows: RankedOpportunity[] = [];
  let considered = 0;
  for (const p of preds) for (const side of ["BUY", "SELL"] as const) {
    const e = p.expectancy?.[side];
    if (!e) continue;
    const perm = permissionFor(opts.cfg, p.profile, e.strategyId, side);
    if (!perm.radarVisible) continue;
    considered++;
    const marginPerLot = Math.round((p.referencePrice * p.lotSize * opts.marginPercent[p.segment]) / 100);
    const cap = opts.capital && opts.capital > 0 ? opts.capital : null;
    const riskLots = cap && e.riskPerLot > 0 ? Math.floor((cap * opts.riskPct) / 100 / e.riskPerLot) : null;
    const marginLots = cap && marginPerLot > 0 ? Math.floor((cap * opts.maxMarginUtilisationPct) / 100 / marginPerLot) : null;
    const affordableLots = cap === null ? null : Math.max(0, Math.min(riskLots ?? 0, marginLots ?? 0, opts.maxLotsPerTrade));
    const validated = e.validated && perm.recommendationEnabled && !e.failed && (e.conservativeR ?? -1) > 0 && p.classStatus === "READY" && p.classDirection === side;
    rows.push({
      ...e, instrument: p.instrument, profile: p.profile, contract: p.contract, expiry: p.expiry, segment: p.segment,
      role: validated ? "VALIDATED" : perm.paperTradingEnabled && !e.failed ? "RESEARCH" : "MONITOR",
      recommendationPermitted: perm.recommendationEnabled, affordableLots, marginPerLot,
      returnOnMarginPct: e.conservativeNetPerLot !== null && marginPerLot > 0 ? Math.round((e.conservativeNetPerLot / marginPerLot) * 10_000) / 100 : null,
    });
  }
  const scored = rows.filter((r) => r.conservativeR !== null && !r.failed);
  const byEdge = (a: RankedOpportunity, b: RankedOpportunity) => b.conservativeR! - a.conservativeR! || (b.returnOnMarginPct ?? -1e9) - (a.returnOnMarginPct ?? -1e9) || (b.expectedR ?? -9) - (a.expectedR ?? -9);
  scored.sort(byEdge);
  const validated = scored.find((r) => r.role === "VALIDATED") ?? null;
  const research = scored.find((r) => r.role === "RESEARCH") ?? null;
  const seen = new Set<string>();
  const monitor: RankedOpportunity[] = [];
  for (const r of scored) { const k = `${r.instrument}:${r.profile}:${r.side}`; if (seen.has(k)) continue; seen.add(k); monitor.push(r); if (monitor.length === 5) break; }
  return {
    decision: validated ? "TRADE" : "NO_TRADE", validated, research, monitor, considered, withHistory: scored.length,
    note: validated
      ? "Ranked by conservative expected net return per unit of risk (95% lower bound of the historical win rate). Past results are not a guarantee."
      : "NO TRADE: no validated opportunity with a positive conservative edge. Research and monitoring candidates are for paper trading only.",
  };
}

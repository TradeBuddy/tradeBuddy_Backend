import { radarSnapshot } from "../services/futuresRadar.service.js";
import type { Profile } from "../strategies/types.js";
import { logger } from "../../../utils/logger.js";
import { prisma } from "../../../config/database.js";
import { sectorOf } from "../../../services/sector.service.js";
import { evidenceFor, loadRegistry, toV6 } from "../v6/radarV6.js";
import { regimesForToday } from "../v6/liveRegimes.js";
import { rankOpportunities, toV7 } from "../v7/radarV7.js";
import { BEST_RULES, evaluateBestRadar, type BestRadarRow, type BestStatus } from "./bestRadar.rules.js";

/**
 * Shadow Best Radar (admin-only research view). Reads the live radar's latest cycle and applies the frozen best rules,
 * then adds the V6 view (regimes, evidence, liquidity, the 7-condition READY gate). Nothing is written, issued or traded,
 * and the live radar's output is unchanged.
 */
/** A user's existing paper account (read-only - never creates one): equity, blocked margin and open positions. */
async function paperAccountOf(userId: string, now: number) {
  const exists = await prisma.futuresPaperAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!exists) return null;
  const { getAccount } = await import("../services/futuresPaper.service.js");
  const a = await getAccount(userId, now);
  return { equity: a.account.equity, blockedMargin: a.account.blockedMargin, positions: a.positions.map((p) => ({ underlying: p.underlying, direction: p.direction })) };
}

export async function getBestRadar(query: { profile?: Profile; capital?: number | null; accountUserId?: string | null } = {}, now = Date.now()) {
  const snap = radarSnapshot();
  // Capital: an explicit amount wins; otherwise the given user's real paper account (equity, blocked margin, open positions).
  const account = query.capital == null && query.accountUserId ? await paperAccountOf(query.accountUserId, now).catch(() => null) : null;
  const capital = query.capital ?? account?.equity ?? null;
  const regimes = await regimesForToday(now).catch((error) => {
    logger.warn({ error }, "Shadow radar: regimes unavailable");
    return new Map();
  });
  const registry = loadRegistry();
  const preds = snap.predictions.filter((p) => !query.profile || p.profile === query.profile);
  const rows: Array<BestRadarRow & { v6: ReturnType<typeof toV6>; v7: ReturnType<typeof toV7>; sameSectorOpen: number }> = preds.map((p) => {
    const row = evaluateBestRadar(p, { now, capital });
    const capitalCheck = row.checks.find((c) => c.id === "CAPITAL");
    const v6 = toV6(p, row, { regime: regimes.get(p.instrument) ?? null, evidence: evidenceFor(row, registry), portfolioOk: capitalCheck?.result === "PASS" ? true : capitalCheck?.result === "FAIL" ? false : null, now });
    const sameSector = account ? account.positions.filter((x) => sectorOf(x.underlying) && sectorOf(x.underlying) === sectorOf(p.instrument) && (x.direction === "LONG" || x.direction === "BUY" ? "BUY" : "SELL") === p.classification.direction).length : 0;
    return { ...row, v6, v7: toV7(p, row, v6, { capital, blockedMargin: account?.blockedMargin ?? 0 }), sameSectorOpen: sameSector };
  });
  rankOpportunities(rows.map((r, i) => ({ v6: r.v6, v7: r.v7, time: Date.parse(preds[i].predictionTimestamp) || now })));
  const order: Record<BestStatus, number> = { WATCH: 0, EMERGING: 1, "INSUFFICIENT CAPITAL": 2, AVOID: 3, "NO TRADE": 4, "DATA UNAVAILABLE": 5 };
  rows.sort((a, b) => Number(b.candidate) - Number(a.candidate) || order[a.bestStatus] - order[b.bestStatus] || b.setupScore - a.setupScore);
  const counts: Record<string, number> = {};
  const v6Counts: Record<string, number> = {};
  const v7Counts: Record<string, number> = {};
  for (const r of rows) {
    counts[r.bestStatus] = (counts[r.bestStatus] ?? 0) + 1;
    v6Counts[r.v6.v6Status] = (v6Counts[r.v6.v6Status] ?? 0) + 1;
    v7Counts[r.v7.v7Status] = (v7Counts[r.v7.v7Status] ?? 0) + 1;
  }
  return {
    shadow: true,
    liveRecommendations: "DISABLED" as const,
    ruleset: { id: BEST_RULES.rulesetId, frozenFrom: BEST_RULES.frozenFrom },
    note: "Research view: frozen best rules + V6 evidence on the live radar. READY needs all 7 V6 conditions incl. APPROVED evidence - none is approved, so nothing is READY.",
    radarCycleAt: snap.lastRunAt ? new Date(snap.lastRunAt).toISOString() : null,
    generatedAt: new Date(now).toISOString(),
    capitalSource: query.capital != null ? "capital parameter" : account ? "paper account" : "none (sizing not assessed)",
    account: account ? { equity: account.equity, blockedMargin: account.blockedMargin, openPositions: account.positions.length } : null,
    summary: { rows: rows.length, candidates: rows.filter((r) => r.candidate).length, byStatus: counts, byV6Status: v6Counts, byV7Status: v7Counts },
    rows,
  };
}

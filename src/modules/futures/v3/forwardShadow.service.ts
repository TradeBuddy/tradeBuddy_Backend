import { prisma } from "../../../config/database.js";
import type { Profile } from "../strategies/types.js";
import { V3_VALIDATION_STANDARDS } from "./types.js";

export interface ForwardShadowSummary {
  totalPredictions: number;
  completedOutcomes: number;
  openPending: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  avgNetR: number | null;
  meetsForwardMinimum: boolean;
  byStrategy: Array<{
    strategyId: string;
    profile: string;
    completed: number;
    open: number;
    wins: number;
    losses: number;
    winRatePct: number | null;
    avgR: number | null;
    meetsMinimum: boolean;
  }>;
}

/**
 * Prospective forward-testing shadow tracker (V3 §14).
 * Evaluates frozen strategy versions on live Upstox predictions without placing real market orders.
 */
export async function getForwardShadowSummary(profiles?: Profile[]): Promise<ForwardShadowSummary> {
  const preds = await prisma.futuresPrediction.findMany({
    where: profiles?.length ? { profile: { in: profiles } } : undefined,
    include: { outcome: true },
    orderBy: { predictedAt: "desc" },
  });

  let completed = 0;
  let open = 0;
  let wins = 0;
  let losses = 0;
  let rSum = 0;
  let rCount = 0;

  const grouped = new Map<string, { strategyId: string; profile: string; completed: number; open: number; wins: number; losses: number; rSum: number; rCount: number }>();

  for (const p of preds) {
    const key = `${p.strategyId}:${p.profile}`;
    if (!grouped.has(key)) {
      grouped.set(key, { strategyId: p.strategyId, profile: p.profile, completed: 0, open: 0, wins: 0, losses: 0, rSum: 0, rCount: 0 });
    }
    const g = grouped.get(key)!;
    const o = p.outcome;

    if (!o || o.result === "OPEN" || o.result === "UNRESOLVED") {
      open++;
      g.open++;
      continue;
    }

    completed++;
    g.completed++;
    const r = typeof o.realizedR === "number" ? o.realizedR : null;
    if (r !== null) {
      rSum += r;
      rCount++;
      g.rSum += r;
      g.rCount++;
    }
    if (o.result === "TARGET_HIT" || (r !== null && r > 0)) {
      wins++;
      g.wins++;
    } else if (o.result === "STOP_HIT" || (r !== null && r < 0)) {
      losses++;
      g.losses++;
    }
  }

  const byStrategy = [...grouped.values()].map((g) => ({
    strategyId: g.strategyId,
    profile: g.profile,
    completed: g.completed,
    open: g.open,
    wins: g.wins,
    losses: g.losses,
    winRatePct: g.completed > 0 ? Math.round((g.wins / g.completed) * 1000) / 10 : null,
    avgR: g.rCount > 0 ? Math.round((g.rSum / g.rCount) * 1000) / 1000 : null,
    meetsMinimum: g.completed >= V3_VALIDATION_STANDARDS.minForwardTrades,
  }));

  return {
    totalPredictions: preds.length,
    completedOutcomes: completed,
    openPending: open,
    wins,
    losses,
    winRatePct: completed > 0 ? Math.round((wins / completed) * 1000) / 10 : null,
    avgNetR: rCount > 0 ? Math.round((rSum / rCount) * 1000) / 1000 : null,
    meetsForwardMinimum: completed >= V3_VALIDATION_STANDARDS.minForwardTrades,
    byStrategy,
  };
}

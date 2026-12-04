import type { Features, Side } from "../strategies/types.js";
import type { FuturesPrediction } from "../types/radar.types.js";
import type { QualityFactors, RejectionCategory, V3TradeRecord } from "./types.js";

/**
 * Opportunity quality factor extraction & empirical predictive-value testing (V3 §6)
 * plus complete BUY vs SELL rejection attribution (V3 §7).
 */

export function extractQualityFactors(
  f: Features,
  side: Side,
  spreadPct: number | null,
  historicalExpR: number | null,
  estimatedCostPctOfRisk: number | null
): QualityFactors {
  const d = side === "BUY" ? 1 : -1;
  const trendScore =
    (f.trend.entry.direction === d ? 1 : f.trend.entry.direction === -d ? -1 : 0) +
    (f.trend.confirmation.direction === d ? 1 : f.trend.confirmation.direction === -d ? -1 : 0) +
    (f.trend.primary.direction === d ? 1 : f.trend.primary.direction === -d ? -1 : 0);

  const oiAlign =
    f.oi.daily === "UNAVAILABLE"
      ? null
      : (side === "BUY" && f.oi.daily === "LONG_BUILDUP") || (side === "SELL" && f.oi.daily === "SHORT_BUILDUP")
        ? 1
        : (side === "BUY" && f.oi.daily === "SHORT_BUILDUP") || (side === "SELL" && f.oi.daily === "LONG_BUILDUP")
          ? -1
          : 0;

  const entryQuality =
    f.entry.atr && f.entry.ema21
      ? Math.max(0, Math.min(100, 100 - (Math.abs(f.entry.close - f.entry.ema21) / f.entry.atr) * 25))
      : null;

  const volScore =
    f.volatilityRegime === "NORMAL" || f.volatilityRegime === "VOLATILITY_EXPANSION"
      ? 80
      : f.volatilityRegime === "HIGH_VOLATILITY"
        ? 50
        : 30;

  const liqScore = spreadPct === null ? null : Math.max(0, Math.min(100, (1 - spreadPct / 0.15) * 100));

  const sectorScore =
    !f.sector
      ? null
      : (side === "BUY" && f.sector.direction === "UP") || (side === "SELL" && f.sector.direction === "DOWN")
        ? 1
        : f.sector.direction === "FLAT"
          ? 0
          : -1;

  return {
    trendAlignment: Math.round((trendScore / 3) * 100) / 100,
    oiStrength: oiAlign,
    entryQuality: entryQuality !== null ? Math.round(entryQuality * 10) / 10 : null,
    marketStructure: f.zones.length > 0 ? Math.min(100, f.zones.length * 20) : 50,
    volatility: volScore,
    liquidity: liqScore !== null ? Math.round(liqScore * 10) / 10 : null,
    historicalExpectancy: historicalExpR,
    sectorAlignment: sectorScore,
    transactionCostImpact: estimatedCostPctOfRisk,
  };
}

export interface QualityFactorPredictiveReport {
  factor: keyof QualityFactors;
  sampleSize: number;
  correlationWithR: number | null;
  topTercileAvgR: number | null;
  bottomTercileAvgR: number | null;
  topTercileWinRatePct: number | null;
  bottomTercileWinRatePct: number | null;
  predictiveSpreadR: number | null;
  verdict: "PREDICTIVE" | "WEAK_OR_NOISE" | "INSUFFICIENT_DATA";
}

function pearson(xs: number[], ys: number[]): number | null {
  if (xs.length < 20) return null;
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : null;
}

/** Tests whether each quality factor has measurable predictive power on completed trades. */
export function evaluateQualityFactorPredictiveness(completedTrades: V3TradeRecord[]): QualityFactorPredictiveReport[] {
  const factors: Array<keyof QualityFactors> = [
    "trendAlignment",
    "oiStrength",
    "entryQuality",
    "marketStructure",
    "volatility",
    "liquidity",
    "historicalExpectancy",
    "sectorAlignment",
    "transactionCostImpact",
  ];

  return factors.map((factor) => {
    const pairs = completedTrades
      .map((t) => ({ v: t.quality[factor], r: t.rMultiple }))
      .filter((p): p is { v: number; r: number } => p.v !== null && Number.isFinite(p.v) && p.r !== null && Number.isFinite(p.r));

    if (pairs.length < 30) {
      return {
        factor,
        sampleSize: pairs.length,
        correlationWithR: null,
        topTercileAvgR: null,
        bottomTercileAvgR: null,
        topTercileWinRatePct: null,
        bottomTercileWinRatePct: null,
        predictiveSpreadR: null,
        verdict: "INSUFFICIENT_DATA",
      };
    }

    const corr = pearson(pairs.map((p) => p.v), pairs.map((p) => p.r));
    const sorted = [...pairs].sort((a, b) => a.v - b.v);
    const k = Math.max(10, Math.floor(sorted.length / 3));
    const bot = sorted.slice(0, k);
    const top = sorted.slice(-k);

    const avgR = (arr: typeof pairs) => arr.reduce((s, p) => s + p.r, 0) / arr.length;
    const wr = (arr: typeof pairs) => (arr.filter((p) => p.r > 0).length / arr.length) * 100;

    const topR = avgR(top);
    const botR = avgR(bot);
    const spread = topR - botR;
    const predictive = Math.abs(corr ?? 0) >= 0.05 && Math.abs(spread) >= 0.05;

    return {
      factor,
      sampleSize: pairs.length,
      correlationWithR: corr !== null ? Math.round(corr * 1000) / 1000 : null,
      topTercileAvgR: Math.round(topR * 1000) / 1000,
      bottomTercileAvgR: Math.round(botR * 1000) / 1000,
      topTercileWinRatePct: Math.round(wr(top) * 10) / 10,
      bottomTercileWinRatePct: Math.round(wr(bot) * 10) / 10,
      predictiveSpreadR: Math.round(spread * 1000) / 1000,
      verdict: predictive ? "PREDICTIVE" : "WEAK_OR_NOISE",
    };
  });
}

export interface ImbalanceTracker {
  counts: Record<RejectionCategory, { BUY: number; SELL: number }>;
  eligibleSignals: { BUY: number; SELL: number };
  totalEvaluatedScans: number;
}

export function createImbalanceTracker(): ImbalanceTracker {
  return {
    counts: {
      TREND_MISMATCH: { BUY: 0, SELL: 0 },
      INSUFFICIENT_OI: { BUY: 0, SELL: 0 },
      SCORE_BELOW_REQUIREMENT: { BUY: 0, SELL: 0 },
      MARKET_REGIME_MISMATCH: { BUY: 0, SELL: 0 },
      NIFTY_TREND_FILTER: { BUY: 0, SELL: 0 },
      RISK_REJECTION: { BUY: 0, SELL: 0 },
      MISSING_DATA: { BUY: 0, SELL: 0 },
      STRATEGY_CONDITIONS_FAILED: { BUY: 0, SELL: 0 },
    },
    eligibleSignals: { BUY: 0, SELL: 0 },
    totalEvaluatedScans: 0,
  };
}

/** Attributes BUY and SELL rejections on each evaluated scan (V3 §7). */
export function recordScanImbalance(tracker: ImbalanceTracker, f: Features, prediction: FuturesPrediction): void {
  tracker.totalEvaluatedScans++;
  if (prediction.signal === "BUY") tracker.eligibleSignals.BUY++;
  if (prediction.signal === "SELL") tracker.eligibleSignals.SELL++;

  const failedChecks = new Set(prediction.riskChecks.filter((c) => c.passed === false).map((c) => c.check));

  for (const side of ["BUY", "SELL"] as const) {
    if (prediction.signal === side) continue;
    const reasons = prediction.rejectionReasons.filter((r) => r.startsWith(`${side}:`) || !r.includes(": "));
    const joined = reasons.join(" | ").toLowerCase();

    if (failedChecks.has("Enough closed-bar history") || failedChecks.has("Fresh futures quote") || failedChecks.has("Spot/futures basis available") || failedChecks.has("ATR available")) {
      tracker.counts.MISSING_DATA[side]++;
      continue;
    }
    if (joined.includes("nifty") || joined.includes("market trend") || failedChecks.has("Market trend")) {
      tracker.counts.NIFTY_TREND_FILTER[side]++;
      continue;
    }
    if (failedChecks.size > 0 || joined.includes("reward-to-risk") || joined.includes("expiry") || joined.includes("event") || joined.includes("liquidity")) {
      tracker.counts.RISK_REJECTION[side]++;
      continue;
    }
    if (joined.includes("regime")) {
      tracker.counts.MARKET_REGIME_MISMATCH[side]++;
      continue;
    }
    if (joined.includes("score") && joined.includes("below")) {
      tracker.counts.SCORE_BELOW_REQUIREMENT[side]++;
      continue;
    }
    if (f.oi.daily === "UNAVAILABLE") {
      // Only attribute to OI if OI-dependent strategy failed due to OI
      const oiStrat = prediction.strategies.find((s) => s.side === side && (s.id === "FUT-02" || s.id === "FUT-16"));
      if (oiStrat && !oiStrat.eligible) tracker.counts.INSUFFICIENT_OI[side]++;
    }
    const d = side === "BUY" ? 1 : -1;
    if (f.trend.primary.direction !== d || f.trend.confirmation.direction !== d) {
      tracker.counts.TREND_MISMATCH[side]++;
      continue;
    }
    tracker.counts.STRATEGY_CONDITIONS_FAILED[side]++;
  }
}

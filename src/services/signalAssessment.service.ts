import type { MarketRegimeDto } from "../models/marketRegime.model.js";
import type { PredictionDto } from "../models/prediction.model.js";
import type { RejectedStrategyDto, ScoredOpportunityDto } from "../models/strategy.model.js";
import type { TechnicalContextDto } from "../models/technicalContext.model.js";
import type { SectorRead } from "./sector.service.js";
import type { NewsItem } from "./news.service.js";
import { isCandidate, type TrajectoryDto } from "./directionTracker.service.js";

/**
 * Signal assessment (audit §§17, 18, 26, 28, 46, 47): turns the separate
 * reads - prediction evidence, index, sector, timeframes, levels, OI,
 * direction trajectory - into explicit confirmations and conflicts with a
 * level, per-dimension quality scores, and the Radar's decision label.
 *
 * Conflicts can only HOLD BACK a setup (cap at WATCH); nothing here can
 * promote one. Unvalidated inputs (OI while its weight is 0) are listed as
 * informational and not counted.
 */
export type ConflictLevel = "LOW" | "MODERATE" | "HIGH";

export type RadarDecision =
  | "STRONG_SETUP"
  | "CONFIRMED_SETUP"
  | "CANDIDATE"
  | "WATCH"
  | "WEAKENING"
  | "DECAYING"
  | "REVALIDATING"
  | "NO_TRADE"
  | "HIGH_RISK"
  | "POOR_LIQUIDITY"
  | "INSUFFICIENT_DATA"
  | "INVALIDATED"
  | "EXPIRED"
  | "UNAVAILABLE_CONTRACT"
  | "UNCERTAIN";

export type RejectionCategory =
  | "CONFIG"
  | "PREFERENCE"
  | "SAFE_MODE"
  | "RISK"
  | "EVENT"
  | "DIRECTION_CONFLICT"
  | "LIQUIDITY"
  | "CONTRACT_UNAVAILABLE"
  | "EXPECTED_MOVE"
  | "COSTS"
  | "DATA"
  | "MARKET_STRUCTURE"
  | "VOLATILITY"
  | "EXPIRY"
  | "HISTORY";

export interface SignalAssessmentDto {
  direction: PredictionDto["direction"] | null;
  trajectory: TrajectoryDto | null;
  confirmations: string[];
  conflicts: string[];
  /** Listed for transparency but not counted - their inputs aren't validated. */
  informational: string[];
  conflictLevel: ConflictLevel;
  multiTimeframe: { short: string | null; larger: string | null; label: string };
  sector: SectorRead | null;
  /** 0-100 per dimension; null = not measurable right now (Part 17). */
  quality: {
    data: number | null;
    direction: number | null;
    oi: number | null;
    momentum: number | null;
    volume: number | null;
    volatility: number | null;
    marketConfirmation: number | null;
    sectorConfirmation: number | null;
  };
  /** What OI is saying - states, migration - and whether it counts. */
  oi: { dominantState: string | null; read: number | null; migration: string[]; counts: boolean; note: string };
  /** A high-impact event in progress: the setup is paused and revalidating. */
  paused: { active: boolean; event: string | null };
  /** Why price is moving fast, if it is: a known event or matched news item, or UNKNOWN (never invented). */
  moveReason: string | null;
  /** Recent announcements matched to this symbol (newest first). */
  news?: NewsItem[];
}

export interface AssessmentInput {
  prediction: PredictionDto | null;
  regime: MarketRegimeDto;
  technicalContext: TechnicalContextDto | null;
  sector: SectorRead | null;
  trajectory: TrajectoryDto | null;
  activeEvent: { name: string; riskLevel: string } | null;
  oiWeight: number;
}

const pct100 = (value: number) => Math.round(Math.max(0, Math.min(100, value)));

export function assessSignals(input: AssessmentInput): SignalAssessmentDto {
  const { prediction, regime, technicalContext, sector, trajectory, activeEvent, oiWeight } = input;
  const direction = prediction?.direction ?? null;
  const sign = direction === "UP" ? 1 : direction === "DOWN" ? -1 : 0;
  const confirmations: string[] = [];
  const conflicts: string[] = [];
  const informational: string[] = [];
  const evidence = prediction?.evidence ?? [];
  const group = (name: string) => evidence.find((item) => item.group === name);
  const intraday = regime.indicators.intraday ?? null;
  const spot = regime.indicators.ltp;

  if (sign !== 0) {
    for (const item of evidence) {
      if (item.weight === 0) continue;
      if (item.score * sign >= 0.25) confirmations.push(`${item.group.toLowerCase()} agrees (${item.detail})`);
      else if (item.score * sign <= -0.25) conflicts.push(`${item.group.toLowerCase()} disagrees (${item.detail})`);
    }
    if (sector?.direction === (sign > 0 ? "UP" : "DOWN")) confirmations.push(`${sector.sector} sector confirms (median ${sector.medianChangePercent}%, ${Math.round(sector.breadth * 100)}% up)`);
    if (sector?.direction === (sign > 0 ? "DOWN" : "UP")) conflicts.push(`${sector.sector} sector moving against (median ${sector.medianChangePercent}%)`);

    const nearLevel = sign > 0 ? technicalContext?.nearestResistance : technicalContext?.nearestSupport;
    if (nearLevel && Math.abs(nearLevel - spot) / spot <= 0.005) {
      conflicts.push(`${sign > 0 ? "Resistance" : "Support"} ${nearLevel} within 0.5% - little room before a known level`);
    }
    if (trajectory && isCandidate(trajectory.state)) conflicts.push(`Direction change not yet confirmed (${trajectory.state})`);
    if (intraday?.volumeSurge !== null && intraday?.volumeSurge !== undefined && intraday.volumeSurge >= 1.5) confirmations.push(`volume surging (${intraday.volumeSurge}x the recent average)`);
  } else if (direction === "NEUTRAL") {
    if (intraday?.boxBreak) conflicts.push(`Price breaking ${intraday.boxBreak === "UP" ? "above" : "below"} its recent range`);
    const market = group("MARKET");
    if (market && Math.abs(market.score) >= 0.5) conflicts.push(`Index moving strongly (${market.detail}) against a range view`);
    if (intraday?.consolidating) confirmations.push(`Consolidating for ${intraday.box?.minutes ?? 0} minutes inside ${intraday.box?.rangePercent ?? "?"}%`);
  } else if (direction === "UNCERTAIN") {
    conflicts.push("Independent evidence conflicts - no reliable direction");
  }

  // Multi-timeframe (§28): a short-term move inside a larger-timeframe conflict is not a clean trend.
  const tf = intraday?.timeframes;
  const short = tf ? (tf["5m"] === tf["15m"] ? tf["15m"] : "MIXED") : null;
  const daily = technicalContext?.mediumTermChangePercent;
  const dailyDir = daily === null || daily === undefined ? null : daily > 1 ? "UP" : daily < -1 ? "DOWN" : "FLAT";
  const larger = tf?.["60m"] && dailyDir ? (tf["60m"] === dailyDir ? dailyDir : "MIXED") : tf?.["60m"] ?? dailyDir;
  let label = "INSUFFICIENT_BARS";
  if (short && larger) {
    if ((short === "UP" || short === "DOWN") && (larger === "UP" || larger === "DOWN") && short !== larger) {
      label = `SHORT_TERM_${short === "UP" ? "BULLISH" : "BEARISH"}_INSIDE_LARGER_${larger === "UP" ? "BULLISH" : "BEARISH"}_CONFLICT`;
      if (sign !== 0) conflicts.push(`Short-term ${short.toLowerCase()} move inside a larger-timeframe ${larger.toLowerCase()} trend`);
    } else if (short === larger && short !== "FLAT" && short !== "MIXED") {
      label = `ALIGNED_${short}`;
      if (sign !== 0 && (short === "UP") === sign > 0) confirmations.push("short and larger timeframes aligned");
    } else {
      label = `SHORT_${short}_LARGER_${larger}`;
    }
  }

  // OI - what it says, and whether it's allowed to count.
  const oiAnalysis = regime.oiAnalysis ?? null;
  const read = oiAnalysis?.directionalRead ?? null;
  const oiCounts = oiWeight > 0;
  if (read && sign !== 0 && Math.abs(read.score) >= 0.25) {
    const line = `OI read ${read.score > 0 ? "up" : "down"} (${read.detail})`;
    const against = read.score * sign < 0;
    if (oiCounts) (against ? conflicts : confirmations).push(line);
    else informational.push(`${line}${against ? " - against the direction" : ""} [unvalidated, not counted]`);
  }
  for (const note of oiAnalysis?.conflicts ?? []) informational.push(`OI: ${note}`);

  const bothAgainst = conflicts.some((line) => line.includes("sector moving against")) && conflicts.some((line) => line.startsWith("market disagrees"));
  const conflictLevel: ConflictLevel = conflicts.length >= 3 || bothAgainst ? "HIGH" : conflicts.length >= 1 ? "MODERATE" : "LOW";

  const momentum = group("MOMENTUM");
  const market = group("MARKET");
  const participation = regime.indicators.relativeVolume ?? intraday?.volumeSurge ?? regime.indicators.relativeRange ?? null;
  const fastMove = intraday?.ret5m !== null && intraday?.ret5m !== undefined && Math.abs(intraday.ret5m) >= 0.5;

  return {
    direction,
    trajectory,
    confirmations,
    conflicts,
    informational,
    conflictLevel,
    multiTimeframe: { short, larger, label },
    sector,
    quality: {
      data: regime.dataQuality ? pct100(regime.dataQuality.score * 100) : null,
      direction: prediction ? prediction.directionConfidence : null,
      oi: read ? pct100(read.confidence * 100) : null,
      momentum: momentum ? pct100(Math.abs(momentum.score) * 100) : null,
      volume: participation !== null ? pct100(participation * 50) : null,
      volatility: prediction ? prediction.magnitudeConfidence : null,
      marketConfirmation: market && sign !== 0 ? pct100((market.score * sign + 1) * 50) : null,
      sectorConfirmation: sector && sign !== 0 ? (sector.direction === "FLAT" ? 50 : (sector.direction === "UP") === sign > 0 ? 100 : 0) : null,
    },
    oi: {
      dominantState: oiAnalysis?.dominantState ?? null,
      read: read?.score ?? null,
      migration: (oiAnalysis?.migration ?? []).map((item) => `${item.label}: ${item.evidence}`),
      counts: oiCounts,
      note: oiCounts ? "OI counts at its validated weight" : "OI is shown for information only until out-of-sample validation returns KEEP",
    },
    paused: { active: activeEvent !== null, event: activeEvent?.name ?? null },
    moveReason: fastMove ? activeEvent?.name ?? "UNKNOWN" : null,
  };
}

/** Per-opportunity quality: strike fit, risk, history (0-100, null = not measurable). */
export function opportunityQuality(opp: Pick<ScoredOpportunityDto, "payoff" | "riskCheck" | "similarCases">, spot: number): { strike: number | null; risk: number | null; historical: number | null } {
  const em = opp.payoff.expectedMove;
  let strike: number | null = null;
  if (em && opp.payoff.breakevens.length) {
    // How comfortably the breakevens sit relative to the expected range.
    const half = (em.upperBound - em.lowerBound) / 2;
    const nearest = Math.min(...opp.payoff.breakevens.map((breakeven) => Math.abs(breakeven - spot)));
    strike = pct100(opp.payoff.breakevens.length >= 2 ? (nearest / half) * 100 : (1 - nearest / half) * 100);
  }
  const risk = opp.riskCheck ? (opp.riskCheck.status === "PASSED" ? 100 : opp.riskCheck.status === "UNAVAILABLE" ? 50 : 0) : null;
  const cases = opp.similarCases;
  const historical = !cases || cases.reliability === "INSUFFICIENT" || cases.winRate === null ? null : pct100(cases.reliability === "LOW" ? 25 + cases.winRate * 50 : cases.winRate * 100);
  return { strike, risk, historical };
}

/** The Radar's decision for one underlying (Part 47) - never a forced BUY/SELL. */
export function radarDecision(input: {
  opportunities: ScoredOpportunityDto[];
  rejected: RejectedStrategyDto[];
  dataUsable: boolean;
  assessment: SignalAssessmentDto | null;
  regimeCondition: string;
  readyCutoff: number;
  /** Why nothing may be READY right now (e.g. safe mode) - named instead of a generic "not strong enough". */
  readyBlockedBy?: string | null;
}): { decision: RadarDecision; reason: string } {
  const { opportunities, rejected, dataUsable, assessment } = input;
  if (!dataUsable) return { decision: "INSUFFICIENT_DATA", reason: "Market data not live or too incomplete to trade" };
  if (assessment?.paused.active) return { decision: "REVALIDATING", reason: `High-impact event in progress (${assessment.paused.event}) - paused while it revalidates` };

  const top = opportunities[0];
  if (top) {
    const candidate = assessment?.trajectory ? isCandidate(assessment.trajectory.state) : false;
    if (top.status === "READY") {
      return assessment?.conflictLevel === "LOW" && !candidate && top.score >= input.readyCutoff + 10
        ? { decision: "STRONG_SETUP", reason: "READY with strong score, no conflicts and a confirmed direction" }
        : { decision: "CONFIRMED_SETUP", reason: "READY - every gate passed" };
    }
    if (top.status === "WATCH") {
      if (candidate) return { decision: "CANDIDATE", reason: "Direction change not yet confirmed" };
      if (input.readyBlockedBy && top.score >= input.readyCutoff) return { decision: "WATCH", reason: input.readyBlockedBy };
      return { decision: "WATCH", reason: "Passes the gates but not strong or clean enough to act on" };
    }
    return { decision: "CANDIDATE", reason: "Setup only emerging" };
  }

  const counts = new Map<string, number>();
  for (const item of rejected) if (item.category) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (input.regimeCondition === "UNCERTAIN" || assessment?.direction === "UNCERTAIN") return { decision: "UNCERTAIN", reason: "No reliable read of the market" };
  if (dominant === "RISK") return { decision: "HIGH_RISK", reason: "Candidates blocked by risk limits" };
  if (dominant === "LIQUIDITY") return { decision: "POOR_LIQUIDITY", reason: "No liquid, fresh, two-sided strikes" };
  if (dominant === "CONTRACT_UNAVAILABLE") return { decision: "UNAVAILABLE_CONTRACT", reason: "Required contracts / expiries not available" };
  return { decision: "NO_TRADE", reason: "No strategy passed every check" };
}

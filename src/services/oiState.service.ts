import type { OptionChainResponseDto } from "../models/optionChain.model.js";
import type {
  ContractOiStateDto,
  OiAnalysisDto,
  OiConcentrationDto,
  OiMigrationDto,
  OiStateLabel,
} from "../models/oiState.model.js";

/**
 * OI state engine (audit §§5-9, 11). A rolling per-contract history of
 * (OI, premium, cumulative volume) sampled at most once per SAMPLE_MS, from
 * which it derives, per contract:
 *   OI velocity (change / minute) and acceleration (change in velocity / minute),
 *   and a state - LONG_BUILDUP / SHORT_BUILDUP / SHORT_COVERING /
 *   LONG_UNWINDING / NEUTRAL_OI / OI_CONFLICT / OI_ABNORMAL / UNKNOWN - from the
 *   option's OWN premium, OI and volume together, with the evidence and
 *   conflicts that produced it;
 * and per chain: strike-to-strike OI migration, concentration near the
 * expected move, and an aggregate directional *interpretation*.
 *
 * Nothing here is treated as a prediction. The aggregate read is gated by
 * featureWeights (weight 0 until out-of-sample validation says KEEP).
 *
 * `OiStateStore` is a plain class so the live system (one shared store fed by
 * ticks) and the historical validator (a fresh store fed in time order,
 * oiValidation.service) run exactly the same logic with no look-ahead.
 */

export interface OiSample {
  t: number;
  oi: number;
  ltp: number;
  volume: number | null;
}

const SAMPLE_MS = 15_000;
const HISTORY_MS = 75 * 60_000;
export const WINDOW_MIN = 5;
/** OI change under this fraction of OI over the window is noise. */
const OI_SIGNIFICANT = 0.005;
/** Premium change under this % over the window is "flat". */
const PREMIUM_SIGNIFICANT_PCT = 1;
/** An OI jump of this fraction inside one window is abnormal (block trade, data glitch, roll). */
const OI_ABNORMAL = 0.2;
const MIGRATION_LOOKBACK_MIN = 15;

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

export class OiStateStore {
  private readonly series = new Map<string, OiSample[]>();

  record(instrumentKey: string, sample: OiSample): void {
    if (!(sample.oi > 0) || !(sample.ltp > 0)) return;
    const list = this.series.get(instrumentKey) ?? [];
    const last = list[list.length - 1];
    if (last && sample.t < last.t) return; // never rewrite history out of order
    if (last && sample.t - last.t < SAMPLE_MS) {
      list[list.length - 1] = sample; // keep the latest inside a sampling slot
    } else {
      list.push(sample);
    }
    while (list.length > 0 && sample.t - list[0].t > HISTORY_MS) list.shift();
    this.series.set(instrumentKey, list);
  }

  has(instrumentKey: string): boolean {
    return (this.series.get(instrumentKey)?.length ?? 0) > 0;
  }

  /** The latest sample at or before `t` (never after - no look-ahead). */
  at(instrumentKey: string, t: number): OiSample | null {
    const list = this.series.get(instrumentKey);
    if (!list) return null;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].t <= t) return list[i];
    return null;
  }

  contractState(instrumentKey: string, now: number): ContractOiStateDto {
    const nowSample = this.at(instrumentKey, now);
    const w = WINDOW_MIN * 60_000;
    const prev = this.at(instrumentKey, now - w);
    const prev2 = this.at(instrumentKey, now - 2 * w);

    if (!nowSample || !prev || nowSample.t - prev.t < 2 * 60_000) {
      return unknown(instrumentKey, "Not enough OI history yet (needs at least 2 minutes of samples)");
    }

    const minutes = (nowSample.t - prev.t) / 60_000;
    const oiChange = nowSample.oi - prev.oi;
    const velocity = oiChange / minutes;
    const velocityPrev = prev2 && prev.t - prev2.t >= 60_000 ? (prev.oi - prev2.oi) / ((prev.t - prev2.t) / 60_000) : null;
    const acceleration = velocityPrev !== null ? (velocity - velocityPrev) / minutes : null;
    const premiumChangePct = ((nowSample.ltp - prev.ltp) / prev.ltp) * 100;
    const volumeDelta = nowSample.volume !== null && prev.volume !== null ? nowSample.volume - prev.volume : null;
    const volumeDeltaPrev = prev2 && prev.volume !== null && prev2.volume !== null ? prev.volume - prev2.volume : null;
    const volumeExpanding = volumeDelta !== null && volumeDeltaPrev !== null ? volumeDelta > volumeDeltaPrev * 1.2 : null;

    const oiRel = oiChange / prev.oi;
    const evidence: string[] = [];
    const conflicts: string[] = [];
    let state: OiStateLabel;
    let confidence = 0.5;

    if (Math.abs(oiRel) >= OI_ABNORMAL) {
      state = "OI_ABNORMAL";
      evidence.push(`OI changed ${round(oiRel * 100)}% in ${round(minutes, 1)} min - outside normal flow (block, roll or data glitch)`);
      confidence = 0.2;
    } else if (Math.abs(oiRel) < OI_SIGNIFICANT) {
      state = "NEUTRAL_OI";
      evidence.push(`OI change ${round(oiRel * 100, 3)}% is within noise`);
    } else if (Math.abs(premiumChangePct) < PREMIUM_SIGNIFICANT_PCT) {
      state = "OI_CONFLICT";
      conflicts.push(`OI ${oiChange > 0 ? "rose" : "fell"} ${round(oiRel * 100)}% but the premium was flat (${round(premiumChangePct)}%) - new positions without a price signal`);
      confidence = 0.3;
    } else {
      const premiumUp = premiumChangePct > 0;
      const oiUp = oiChange > 0;
      state = premiumUp && oiUp ? "LONG_BUILDUP" : !premiumUp && oiUp ? "SHORT_BUILDUP" : premiumUp && !oiUp ? "SHORT_COVERING" : "LONG_UNWINDING";
      evidence.push(`premium ${premiumUp ? "+" : ""}${round(premiumChangePct)}% with OI ${oiUp ? "+" : ""}${round(oiRel * 100)}% over ${round(minutes, 1)} min`);
      confidence = Math.min(1, 0.4 + Math.abs(oiRel) * 20 + Math.abs(premiumChangePct) / 20);
    }

    if (volumeExpanding === true) {
      evidence.push("volume expanding vs the previous window");
      confidence = Math.min(1, confidence + 0.15);
    } else if (volumeExpanding === false && state !== "NEUTRAL_OI") {
      conflicts.push("volume not expanding - weak confirmation");
      confidence *= 0.7;
    }
    if (acceleration !== null && velocityPrev !== null && Math.abs(velocity) > 3 * Math.max(1, Math.abs(velocityPrev)) && Math.abs(oiRel) >= OI_SIGNIFICANT) {
      evidence.push(`OI velocity jumped from ${round(velocityPrev)} to ${round(velocity)} per min (acceleration)`);
    }

    return {
      instrumentKey,
      state,
      oi: nowSample.oi,
      oiChange: round(oiChange),
      velocityPerMin: round(velocity),
      accelerationPerMin2: acceleration === null ? null : round(acceleration, 3),
      velocityPctPerMin: round((velocity / prev.oi) * 100, 4),
      premiumChangePct: round(premiumChangePct),
      volumeDelta,
      volumeExpanding,
      confidence: round(confidence, 2),
      evidence,
      conflicts,
      asOf: new Date(nowSample.t).toISOString(),
    };
  }

  /**
   * Chain-level analysis over a DYNAMIC strike window: ATM ± enough strikes
   * to cover the expected move (at least 3), keeping only strikes with real
   * OI - it widens automatically when the expected move is large.
   */
  analyzeChain(chain: OptionChainResponseDto, spot: number, expectedMoveHalfWidth: number | null, daysToExpiry: number | null, now: number): OiAnalysisDto {
    const rows = chain.rows;
    if (rows.length === 0 || !(spot > 0)) return emptyAnalysis(now, "No chain");

    const atmIndex = rows.reduce((best, row, i) => (Math.abs(row.strike - spot) < Math.abs(rows[best].strike - spot) ? i : best), 0);
    const step = rows.length > 1 ? Math.abs(rows[Math.min(rows.length - 1, atmIndex + 1)].strike - rows[Math.max(0, atmIndex - 1)].strike) / (atmIndex > 0 && atmIndex < rows.length - 1 ? 2 : 1) : 0;
    const span = step > 0 && expectedMoveHalfWidth ? Math.max(3, Math.ceil(expectedMoveHalfWidth / step)) : 3;
    const windowRows = rows.slice(Math.max(0, atmIndex - span), atmIndex + span + 1).filter((row) => (row.call?.oi ?? 0) > 0 || (row.put?.oi ?? 0) > 0);
    const expiryDay = daysToExpiry !== null && daysToExpiry < 1;

    const contracts: Array<ContractOiStateDto & { strike: number; optionType: "CE" | "PE" }> = [];
    for (const row of windowRows) {
      for (const [optionType, leg] of [["CE", row.call], ["PE", row.put]] as const) {
        if (!leg || !this.has(leg.instrumentKey)) continue;
        contracts.push({ ...this.contractState(leg.instrumentKey, now), strike: row.strike, optionType });
      }
    }

    // Directional INTERPRETATION of each contract's state (conventional, not
    // proven): call longs building / call shorts covering lean up; put longs
    // building / put shorts covering lean down; the reverse for writing and
    // unwinding. Weighted by the size of the OI move and the state's confidence.
    const lean: Record<string, number> = { CE_LONG_BUILDUP: 1, CE_SHORT_COVERING: 1, CE_SHORT_BUILDUP: -1, CE_LONG_UNWINDING: -1, PE_LONG_BUILDUP: -1, PE_SHORT_COVERING: -1, PE_SHORT_BUILDUP: 1, PE_LONG_UNWINDING: 1 };
    let weighted = 0;
    let total = 0;
    const byType = { CE: 0, PE: 0 };
    for (const contract of contracts) {
      const direction = lean[`${contract.optionType}_${contract.state}`];
      if (direction === undefined) continue;
      const weight = Math.abs(contract.oiChange) * contract.confidence;
      weighted += direction * weight;
      total += weight;
      byType[contract.optionType] += direction * weight;
    }
    const readScore = total > 0 ? weighted / total : null;
    const conflicts: string[] = [];
    if (byType.CE !== 0 && byType.PE !== 0 && Math.sign(byType.CE) !== Math.sign(byType.PE)) {
      conflicts.push(`Call-side OI reads ${byType.CE > 0 ? "up" : "down"} but put-side reads ${byType.PE > 0 ? "up" : "down"}`);
    }
    const abnormal = contracts.filter((contract) => contract.state === "OI_ABNORMAL");
    if (abnormal.length) conflicts.push(`${abnormal.length} contract(s) with abnormal OI jumps excluded from the read`);
    // Only real signal disagreement lowers confidence here; the expiry-day
    // adjustment is applied once, separately.
    const signalConflict = conflicts.length > 0;
    if (expiryDay) conflicts.push("Expiry day: OI is dominated by square-offs and rolls - interpretation confidence halved");

    const known = contracts.filter((contract) => contract.state !== "UNKNOWN");
    const counts = known.reduce<Record<string, number>>((acc, contract) => ({ ...acc, [`${contract.optionType}_${contract.state}`]: (acc[`${contract.optionType}_${contract.state}`] ?? 0) + 1 }), {});
    const dominant = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

    const confidence = total > 0 ? Math.min(1, (known.length / Math.max(1, contracts.length)) * (signalConflict ? 0.6 : 1) * (expiryDay ? 0.5 : 1)) : 0;
    const velocity = { CE: 0, PE: 0 };
    const accelerating: string[] = [];
    for (const contract of known) {
      velocity[contract.optionType] += contract.velocityPerMin;
      if (contract.evidence.some((line) => line.includes("acceleration"))) accelerating.push(`${contract.strike} ${contract.optionType}`);
    }

    return {
      asOf: new Date(now).toISOString(),
      strikeWindow: windowRows.length ? { from: windowRows[0].strike, to: windowRows[windowRows.length - 1].strike, strikesEachSide: span } : null,
      contractsTracked: contracts.length,
      contractsWithHistory: known.length,
      contracts,
      dominantState: dominant,
      velocity: { callOiPerMin: round(velocity.CE), putOiPerMin: round(velocity.PE), accelerating },
      concentration: this.concentration(windowRows, spot, expectedMoveHalfWidth, now),
      migration: this.migration(windowRows, now),
      directionalRead:
        readScore === null
          ? null
          : {
              score: round(readScore, 3),
              confidence: round(confidence, 2),
              detail: `OI states in ${windowRows.length} strikes around ATM: ${Object.entries(counts).map(([key, count]) => `${count}x ${key.replace("_", " ").toLowerCase()}`).join(", ")}`,
            },
      expiryDay,
      conflicts,
    };
  }

  private concentration(rows: OptionChainResponseDto["rows"], spot: number, halfWidth: number | null, now: number): OiConcentrationDto {
    const top = (type: "CE" | "PE", t: number) =>
      rows
        .map((row) => {
          const leg = type === "CE" ? row.call : row.put;
          const oi = leg ? (t === now ? leg.oi ?? this.at(leg.instrumentKey, t)?.oi : this.at(leg.instrumentKey, t)?.oi) ?? null : null;
          return { strike: row.strike, oi };
        })
        .filter((item): item is { strike: number; oi: number } => item.oi !== null && item.oi > 0)
        .sort((a, b) => b.oi - a.oi);

    const describe = (type: "CE" | "PE") => {
      const current = top(type, now);
      const total = current.reduce((sum, item) => sum + item.oi, 0);
      const earlier = top(type, now - MIGRATION_LOOKBACK_MIN * 60_000);
      return {
        strikes: current.slice(0, 3).map((item) => ({
          strike: item.strike,
          oi: item.oi,
          share: total > 0 ? round(item.oi / total, 3) : 0,
          distancePct: round(((item.strike - spot) / spot) * 100),
          withinExpectedMove: halfWidth !== null ? Math.abs(item.strike - spot) <= halfWidth : null,
        })),
        maxStrikeNow: current[0]?.strike ?? null,
        maxStrike15MinAgo: earlier[0]?.strike ?? null,
      };
    };
    return { calls: describe("CE"), puts: describe("PE") };
  }

  /**
   * Migration (§7): has OI moved between strikes, not just changed in place?
   * Compares the OI-weighted centre of each side's three largest strikes
   * now vs MIGRATION_LOOKBACK_MIN ago, requiring the old heaviest strike to
   * have lost OI while strikes on the new side gained. Labels only - whether
   * a migration precedes a move is for validation to show.
   */
  private migration(rows: OptionChainResponseDto["rows"], now: number): OiMigrationDto[] {
    const then = now - MIGRATION_LOOKBACK_MIN * 60_000;
    const result: OiMigrationDto[] = [];
    for (const type of ["CE", "PE"] as const) {
      const points = rows
        .map((row) => {
          const leg = type === "CE" ? row.call : row.put;
          if (!leg) return null;
          const a = this.at(leg.instrumentKey, then);
          const b = this.at(leg.instrumentKey, now);
          return a && b && b.t > a.t ? { strike: row.strike, before: a.oi, after: b.oi } : null;
        })
        .filter((point): point is { strike: number; before: number; after: number } => point !== null);
      if (points.length < 3) continue;

      const centre = (key: "before" | "after") => {
        const heaviest = [...points].sort((x, y) => y[key] - x[key]).slice(0, 3);
        const weight = heaviest.reduce((sum, point) => sum + point[key], 0);
        return weight > 0 ? heaviest.reduce((sum, point) => sum + point.strike * point[key], 0) / weight : null;
      };
      const before = centre("before");
      const after = centre("after");
      if (before === null || after === null) continue;
      const oldMax = [...points].sort((x, y) => y.before - x.before)[0];
      const shift = after - before;
      const gainedBeyond = points.filter((point) => (shift > 0 ? point.strike > oldMax.strike : point.strike < oldMax.strike) && point.after > point.before);
      const stepSize = Math.min(...points.slice(1).map((point, i) => Math.abs(point.strike - points[i].strike)).filter((gap) => gap > 0));

      if (Math.abs(shift) >= stepSize * 0.5 && oldMax.after < oldMax.before && gainedBeyond.length > 0) {
        result.push({
          side: type,
          label: type === "CE" ? (shift > 0 ? "RESISTANCE_MIGRATION_UP" : "RESISTANCE_MIGRATION_DOWN") : shift > 0 ? "SUPPORT_MIGRATION_UP" : "SUPPORT_MIGRATION_DOWN",
          fromCentre: round(before),
          toCentre: round(after),
          lookbackMinutes: MIGRATION_LOOKBACK_MIN,
          evidence: `${oldMax.strike} ${type} OI ${round(oldMax.before)} -> ${round(oldMax.after)}; gains at ${gainedBeyond.map((point) => point.strike).join(", ")}`,
        });
      }
    }
    return result;
  }
}

function unknown(instrumentKey: string, reason: string): ContractOiStateDto {
  return {
    instrumentKey,
    state: "UNKNOWN",
    oi: null,
    oiChange: 0,
    velocityPerMin: 0,
    accelerationPerMin2: null,
    velocityPctPerMin: 0,
    premiumChangePct: 0,
    volumeDelta: null,
    volumeExpanding: null,
    confidence: 0,
    evidence: [],
    conflicts: [reason],
    asOf: null,
  };
}

function emptyAnalysis(now: number, reason: string): OiAnalysisDto {
  return {
    asOf: new Date(now).toISOString(),
    strikeWindow: null,
    contractsTracked: 0,
    contractsWithHistory: 0,
    contracts: [],
    dominantState: null,
    velocity: { callOiPerMin: 0, putOiPerMin: 0, accelerating: [] },
    concentration: { calls: { strikes: [], maxStrikeNow: null, maxStrike15MinAgo: null }, puts: { strikes: [], maxStrikeNow: null, maxStrike15MinAgo: null } },
    migration: [],
    directionalRead: null,
    expiryDay: false,
    conflicts: [reason],
  };
}

/** The live, tick-fed store. */
export const liveOiStore = new OiStateStore();

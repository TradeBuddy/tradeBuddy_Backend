import { isNum } from "../calculations/core.js";
import { roundTripCharges } from "../calculations/charges.js";
import { nearestAbove, nearestBelow, type Zone } from "../calculations/structure.js";
import type { RadarConfig } from "../configurations/radar.config.js";
import type { Profile, Side } from "./types.js";

/**
 * Entry / stop / targets / costs for one lot (spec §21-§24, §26, §28-§29). Pure.
 *
 * Levels from the spot chart (structural stop, zones) are moved into futures prices by adding the live basis
 * (futures - spot). The stop is the structural one when its distance is within structuralStopAtrRange x ATR, otherwise
 * the ATR stop - a stop is never tightened to fit a budget. Stop-loss risk is PLANNED risk, not a guaranteed maximum.
 */

export interface TradePlan {
  referencePrice: number;
  entryRange: { minimum: number; maximum: number };
  stopLoss: number;
  stopSource: "STRUCTURE" | "ATR";
  /** Distance to the stop in price points (R). */
  r: number;
  targets: Array<{ level: number; multiple: number; note: string | null }>;
  trailing: { activationAtR: number; breakEvenAtR: number; atrMultiplier: number; allowStopWidening: false };
  perLot: {
    quantity: number;
    plannedRisk: number;
    stressedLoss: number;
    chargesAtStop: number;
    chargesAtTarget2: number;
    netProfitAtTarget1: number;
    netProfitAtTarget2: number;
    netProfitAtTarget3: number;
    netLossAtStop: number;
  };
  /** Net profit at target 2 / planned risk (both per lot, after charges). Kept for the existing R:R check. */
  netRewardRisk: number;
  /** Net reward-to-risk after charges at T1, T2 and T3 separately (net profit at target / net loss at stop, per lot). */
  rewardRiskByTarget: [number, number, number];
  notes: string[];
}

const roundToTick = (price: number, tick: number, mode: "nearest" | "down" | "up" = "nearest") => {
  if (!(tick > 0)) return Math.round(price * 100) / 100;
  const n = price / tick;
  const k = mode === "down" ? Math.floor(n + 1e-9) : mode === "up" ? Math.ceil(n - 1e-9) : Math.round(n);
  return Math.round(k * tick * 100) / 100;
};

export function buildTradePlan(input: {
  side: Side;
  profile: Profile;
  referencePrice: number;
  /** futures - spot; null = can't translate spot levels (the caller rejects). */
  basisOffset: number;
  atr: number;
  structuralStopSpot: number | null;
  zonesSpot: Zone[];
  lotSize: number;
  tickSize: number;
  cfg: RadarConfig;
}): TradePlan {
  const { side, referencePrice: entry, basisOffset, atr, lotSize, tickSize, cfg } = input;
  if (!Number.isFinite(basisOffset) || !(tickSize > 0) || !Number.isFinite(entry) || !(atr > 0)) {
    throw new Error("Trade plan requires finite prices, ATR, basis offset, and a positive tick size");
  }
  const d = side === "BUY" ? 1 : -1;
  const direction = side === "BUY" ? "LONG" : "SHORT";
  const notes: string[] = [];

  const atrStop = entry - d * cfg.atrStopMultiplier[input.profile] * atr;
  let stop = atrStop;
  let stopSource: TradePlan["stopSource"] = "ATR";
  if (isNum(input.structuralStopSpot)) {
    const structural = input.structuralStopSpot + basisOffset;
    const distanceAtr = (d * (entry - structural)) / atr;
    const [lo, hi] = cfg.structuralStopAtrRange;
    if (distanceAtr >= lo && distanceAtr <= hi) {
      stop = structural;
      stopSource = "STRUCTURE";
    } else {
      notes.push(`Structural stop ${structural.toFixed(2)} is ${distanceAtr.toFixed(2)} ATR away (outside ${lo}-${hi} ATR) - ATR stop used`);
    }
  }
  // Round the stop AWAY from entry so rounding never shrinks planned risk.
  stop = roundToTick(stop, tickSize, side === "BUY" ? "down" : "up");
  const r = Math.abs(entry - stop);

  const zonesFut = input.zonesSpot.map((z) => ({ ...z, price: z.price + basisOffset }));
  const opposing = side === "BUY" ? nearestAbove(zonesFut, entry) : nearestBelow(zonesFut, entry);
  const targets = [1, 2, 3].map((multiple) => {
    const level = roundToTick(entry + d * multiple * r, tickSize);
    const beyond = opposing && d * (level - opposing.price) > 0;
    return { level, multiple, note: beyond ? `Beyond ${side === "BUY" ? "resistance" : "support"} at ${opposing!.price.toFixed(2)}` : null };
  });

  const chargesAtStop = roundTripCharges(direction, entry, stop, lotSize, cfg.charges);
  const chargesAtTarget2 = roundTripCharges(direction, entry, targets[1].level, lotSize, cfg.charges);
  const chargesAtTarget1 = roundTripCharges(direction, entry, targets[0].level, lotSize, cfg.charges);
  const grossRisk = r * lotSize;
  const plannedRisk = grossRisk + chargesAtStop;
  const netProfitAtTarget2 = Math.abs(targets[1].level - entry) * lotSize - chargesAtTarget2;
  const netProfitAtTarget1 = Math.abs(targets[0].level - entry) * lotSize - chargesAtTarget1;
  const netProfitAtTarget3 = Math.abs(targets[2].level - entry) * lotSize - roundTripCharges(direction, entry, targets[2].level, lotSize, cfg.charges);
  const stressMove = cfg.risk.stressAtrMultiple * atr;
  const stressedLoss = stressMove * lotSize + roundTripCharges(direction, entry, entry - d * stressMove, lotSize, cfg.charges);

  const half = cfg.entryRangeAtr * atr;
  const round2 = (x: number) => Math.round(x * 100) / 100;
  return {
    referencePrice: entry,
    entryRange: { minimum: roundToTick(entry - half, tickSize), maximum: roundToTick(entry + half, tickSize) },
    stopLoss: stop,
    stopSource,
    r: round2(r),
    targets,
    trailing: { activationAtR: 1, breakEvenAtR: 1, atrMultiplier: 1.5, allowStopWidening: false },
    perLot: {
      quantity: lotSize,
      plannedRisk: round2(plannedRisk),
      stressedLoss: round2(stressedLoss),
      chargesAtStop,
      chargesAtTarget2,
      netProfitAtTarget1: round2(netProfitAtTarget1),
      netProfitAtTarget2: round2(netProfitAtTarget2),
      netProfitAtTarget3: round2(netProfitAtTarget3),
      netLossAtStop: round2(plannedRisk),
    },
    netRewardRisk: plannedRisk > 0 ? netProfitAtTarget2 / plannedRisk : 0,
    rewardRiskByTarget: plannedRisk > 0 ? [netProfitAtTarget1, netProfitAtTarget2, netProfitAtTarget3].map((x) => Math.round((x / plannedRisk) * 100) / 100) as [number, number, number] : [0, 0, 0],
    notes,
  };
}

/**
 * Reward-to-risk measured where the profile's exit policy actually exits (Rulebook V2 audit, 2026-12-09). The live
 * gate (engine.ts "Net reward-to-risk after charges") uses netRewardRisk = T2 for every profile, but the adopted exit
 * rules are: Positional takes profit at T1 (EXIT-02), Intraday trails 1.5 ATR (EXIT-04, no fixed target) and Swing
 * exits on time after 7 market hours (EXIT-06, no fixed target). A T2 figure overstates the reward of a trade that
 * exits at T1, and is not a reward at all for a trailing / time exit, whose realised R can only come from evidence
 * (the strategy's historical expectancy in R). Pure; NOT wired into the live gate - PROPOSED, pending approval.
 */
export function rewardRiskAtExitPolicy(plan: Pick<TradePlan, "rewardRiskByTarget">, profile: Profile, positionalBasis: "T1" | "T2" = "T1"): { value: number | null; basis: "T1" | "T2" | "EVIDENCE_REQUIRED"; note: string } {
  if (profile === "POSITIONAL" && positionalBasis === "T2") return { value: plan.rewardRiskByTarget[1], basis: "T2", note: "Positional measured at T2 (research switch positionalRewardRiskBasis=T2)" };
  if (profile === "POSITIONAL") return { value: plan.rewardRiskByTarget[0], basis: "T1", note: "Positional exits at T1 (EXIT-02) - reward measured at T1" };
  return {
    value: null,
    basis: "EVIDENCE_REQUIRED",
    note: profile === "INTRADAY" ? "Intraday trails 1.5 ATR (EXIT-04) - no fixed target; use the strategy's historical average R" : "Swing exits on time after 7 market hours (EXIT-06) - no fixed target; use the strategy's historical average R",
  };
}

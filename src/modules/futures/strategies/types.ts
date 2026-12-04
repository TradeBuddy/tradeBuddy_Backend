import type { Bar, OIClassification } from "../types/futures.types.js";
import type { Timeframe } from "../calculations/candles.js";
import type { DirectionalRegime, TrendRead, VolatilityRegime } from "../calculations/regime.js";
import type { Consolidation, Zone } from "../calculations/structure.js";

export type Profile = "INTRADAY" | "SWING" | "POSITIONAL";
export type Side = "BUY" | "SELL";

/** Spec §14 timeframes. Intraday's 4H and swing's 4H are session-aligned aggregates of 1H bars. */
export const PROFILE_TIMEFRAMES: Record<Profile, { entry: Timeframe; confirmation: Timeframe; primary: Timeframe }> = {
  INTRADAY: { entry: "15minute", confirmation: "1hour", primary: "4hour" },
  SWING: { entry: "1hour", confirmation: "4hour", primary: "day" },
  POSITIONAL: { entry: "4hour", confirmation: "day", primary: "week" },
};

/** Everything a strategy may read - computed once per underlying and profile from CLOSED bars and the live quote. */
export interface Features {
  underlying: string;
  segment: "INDEX" | "STOCK";
  profile: Profile;
  entryBars: Bar[];
  /** Entry-timeframe values at the last closed bar (null = not computable). */
  entry: {
    close: number;
    prevHigh: number | null;
    prevLow: number | null;
    atr: number | null;
    rsi: number | null;
    macdHistogram: number | null;
    roc: number | null;
    /** Null where the instrument has no volume data (index spot). */
    rvol: number | null;
    recentVolumeRatio: number | null;
    vwap: number | null;
    vwapSlope: number | null;
    ema21: number | null;
    ema50: number | null;
    lastSwingLow: number | null;
    lastSwingHigh: number | null;
  };
  trend: { entry: TrendRead; confirmation: TrendRead; primary: TrendRead };
  directionalRegime: DirectionalRegime;
  volatilityRegime: VolatilityRegime;
  /** 20-day realised volatility of the underlying, annualised fraction (0.18 = 18%). Null without enough daily bars. */
  realisedVol20: number | null;
  zones: Zone[];
  consolidation: Consolidation | null;
  oi: {
    daily: OIClassification;
    intraday: OIClassification;
    intradayConfirmed: boolean;
    futuresChangePct: number | null;
    oiChangePct: number | null;
  };
  quote: {
    futuresRef: number;
    spot: number | null;
    /** futures reference price - spot: added to spot-chart levels to express them in futures prices. */
    basisOffset: number | null;
    fairValueDeviationPct: number | null;
    spreadPct: number | null;
    fresh: boolean;
    lotSize: number;
    tickSize: number;
    expiry: string;
    instrumentKey: string;
    tradingSymbol: string;
  };
  event: { available: boolean; blockingEvent: string | null };
  /** Peer-group read from the shared sector service (median move today, breadth). Null = no read. */
  sector: { name: string; direction: "UP" | "DOWN" | "FLAT"; medianChangePercent: number; breadth: number } | null;
}

export interface Condition {
  name: string;
  /** null = the data for it doesn't exist. */
  passed: boolean | null;
  required: boolean;
  /** A required condition whose data doesn't exist for this instrument (e.g. volume on an index) doesn't block. */
  allowedWhenUnavailable?: boolean;
  detail: string;
}

export type StrategyFamily = "TREND" | "OI" | "PULLBACK" | "BREAKOUT" | "VWAP" | "REVERSAL" | "MOMENTUM" | "MEAN_REVERSION" | "RELATIVE_STRENGTH" | "BASIS";

export interface StrategyEvaluation {
  id: string;
  version: number;
  name: string;
  family: StrategyFamily;
  side: Side;
  conditions: Condition[];
  eligible: boolean;
  /** Structural invalidation level in SPOT terms (converted to futures prices by the trade builder). */
  structuralStop: number | null;
  holdingPeriod: string;
}

/** Spec §6 metadata - what a strategy needs, accepts and rejects. Stored with the strategy, shown in the catalogue. */
export interface StrategyMeta {
  /** RESEARCH = disabled candidate until validated; never enabled automatically. */
  stage: "PRODUCTION" | "RESEARCH";
  requiredIndicators: string[];
  mandatoryConditions: string[];
  optionalConfirmations: string[];
  rejectionConditions: string[];
  compatibleRegimes: string[];
  incompatibleRegimes: string[];
  entryRule: string;
  exitRule: string;
  /** Live-only inputs the strategy can't run without (e.g. OI, sector, basis) - it can't be replayed on history. */
  liveOnlyInputs?: string[];
}

export interface StrategyPlugin {
  id: string;
  version: number;
  name: string;
  family: StrategyFamily;
  priority: "P0" | "P1" | "P2" | "P3";
  meta?: StrategyMeta;
  profiles: Profile[];
  sides: Side[];
  holdingPeriod: Record<Profile, string>;
  evaluate(f: Features, side: Side): Pick<StrategyEvaluation, "conditions" | "structuralStop"> | null;
}

export function isEligible(conditions: Condition[]): boolean {
  return conditions.every((c) => !c.required || c.passed === true || (c.passed === null && c.allowedWhenUnavailable === true));
}

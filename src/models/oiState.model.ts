/** Per-contract OI state from the option's own premium, OI and volume (oiState.service). */
export type OiStateLabel =
  | "LONG_BUILDUP"
  | "SHORT_BUILDUP"
  | "SHORT_COVERING"
  | "LONG_UNWINDING"
  | "NEUTRAL_OI"
  | "OI_CONFLICT"
  | "OI_ABNORMAL"
  | "UNKNOWN";

export interface ContractOiStateDto {
  instrumentKey: string;
  state: OiStateLabel;
  oi: number | null;
  oiChange: number;
  /** OI change per minute over the window. */
  velocityPerMin: number;
  /** Change in velocity per minute (null without two full windows of history). */
  accelerationPerMin2: number | null;
  velocityPctPerMin: number;
  premiumChangePct: number;
  volumeDelta: number | null;
  volumeExpanding: boolean | null;
  /** 0-1: how clearly the evidence supports the label. */
  confidence: number;
  evidence: string[];
  conflicts: string[];
  asOf: string | null;
}

export interface OiConcentrationSide {
  strikes: Array<{ strike: number; oi: number; share: number; distancePct: number; withinExpectedMove: boolean | null }>;
  maxStrikeNow: number | null;
  maxStrike15MinAgo: number | null;
}

export interface OiConcentrationDto {
  calls: OiConcentrationSide;
  puts: OiConcentrationSide;
}

export interface OiMigrationDto {
  side: "CE" | "PE";
  label: "RESISTANCE_MIGRATION_UP" | "RESISTANCE_MIGRATION_DOWN" | "SUPPORT_MIGRATION_UP" | "SUPPORT_MIGRATION_DOWN";
  fromCentre: number;
  toCentre: number;
  lookbackMinutes: number;
  evidence: string;
}

export interface OiAnalysisDto {
  asOf: string;
  /** ATM ± strikesEachSide (dynamic: covers the expected move, at least 3). */
  strikeWindow: { from: number; to: number; strikesEachSide: number } | null;
  contractsTracked: number;
  contractsWithHistory: number;
  contracts: Array<ContractOiStateDto & { strike: number; optionType: "CE" | "PE" }>;
  dominantState: string | null;
  velocity: { callOiPerMin: number; putOiPerMin: number; accelerating: string[] };
  concentration: OiConcentrationDto;
  migration: OiMigrationDto[];
  /** Conventional directional INTERPRETATION (-1..1). Gated - weight 0 until validated. */
  directionalRead: { score: number; confidence: number; detail: string } | null;
  expiryDay: boolean;
  conflicts: string[];
}

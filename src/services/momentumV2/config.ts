/**
 * Auto-Pilot Momentum Strategy V2 - every threshold in one versioned, frozen config.
 *
 * The values are the ones fixed BEFORE any V2 backtest was run
 * (research/options/momentum-v2-preregistration-2026-12-09.json). Change a value only by publishing a new version:
 * a trade records `version` and `configHash`, so results stay tied to the exact rules that produced them.
 *
 * Mode: OFF | RESEARCH (signals and hypothetical research trades only, kept apart from executed trades) | PAPER |
 * LIVE. Nothing here places a broker order. `modeAllowed` refuses PAPER until the out-of-sample validation gates
 * pass, and LIVE until the forward-paper gates also pass AND an admin has approved this exact config hash.
 */
import { createHash } from "node:crypto";

export const MOMENTUM_V2_VERSION = "momentum-v2.0.0";

export type MomentumV2Mode = "OFF" | "RESEARCH" | "PAPER" | "LIVE";

/** Rules that can be switched on or off one by one, so each can be tested alone and in combination. */
export interface MomentumV2Rules {
  /** Entry filters. */
  regime: boolean;
  mtf: boolean;
  breakout: boolean;
  contractFilters: boolean;
  /** Mandatory safety rules (kept ON in every executable version; switchable only for research comparisons). */
  oneTradePerDay: boolean;
  premiumStop: boolean;
  capitalRiskStop: boolean;
  lossLimits: boolean;
  suspension: boolean;
  /** Exit improvements. */
  trailing: boolean;
  breakEven: boolean;
  momentumFailureExit: boolean;
  staleTimeStop: boolean;
}

export interface MomentumV2Config {
  version: string;
  mode: MomentumV2Mode;
  symbols: string[];
  rules: MomentumV2Rules;
  /** V1's own signal and exits, unchanged (the base every V2 rule is added to). */
  base: { checkpoints: number[]; entryDelay: number; entryWindow: number; minMove: number; lookbackBars: number; indexStopGiveback: number; minStopPct: number; bookGain: number; timeExit: number };
  regime: { vixMax: number; vixSpikeRatio: number; vixJump: number; rangeSpikeRatio: number; choppyEfficiencyMax: number; choppyCrossBars: number; choppyCrossesMin: number };
  mtf: { emaFast: number; emaSlow: number; ema15: number; rsiPeriod: number; rsiCallMin: number; rsiCallMax: number; rsiPutMin: number; rsiPutMax: number; dailyEma: number };
  breakout: { recentBars: number; confirmCloses: number; bufferPct: number; maxExtensionPct: number; wickRejectRatio: number };
  contract: { strikesEachSide: number; deltaMin: number; deltaMax: number; maxSpreadPct: number; minOiLots: number; minVolumeLots: number; ivMaxVsAtm: number; premiumMinPctOfSpot: number; premiumMaxPctOfSpot: number; quoteMaxAgeMs: number };
  exits: {
    premiumStop: number; trail: Array<{ arm: number; giveback: number }>; breakEvenArm: number; momentumFailureBars: number; staleAfterMin: number; staleMinGain: number;
    /**
     * Trailing formula (Rulebook V2 AP-03). Absent = PREMIUM_GIVEBACK, the pre-registered V2 rule (floor = peak x (1 -
     * giveback)); left absent in the defaults so the frozen V2 config hash is unchanged. PROFIT_RETENTION = floor =
     * break-even + (peak - break-even) x retention, armed at `retentionArm` (see services/profitProtection).
     */
    trailMode?: "PREMIUM_GIVEBACK" | "PROFIT_RETENTION"; retention?: number; retentionArm?: number;
  };
  risk: { capital: number; riskPerTradePct: number; capitalRiskStopPct: number; maxLotsPerTrade: number; maxTradesPerDay: number; dailyLossPct: number; weeklyLossPct: number; monthlyLossPct: number; reentryPolicy?: "NO_REENTRY_AFTER_LOSS" };
  suspension: { consecutiveLosses: number; rollingTrades: number; rollingMinProfitFactor: number; resumeAfterResearchTrades: number; resumeMinResearchNet: number };
  validation: { minOosTrades: number; minOosProfitFactor: number; maxOosDrawdownPct: number; minWalkForwardPositiveShare: number; minForwardPaperSessions: number; minForwardPaperTrades: number; minForwardPaperProfitFactor: number };
  execution: { exitRetryDelaysMs: number[]; reconcileEveryMs: number };
}

const minutes = (h: number, m: number) => h * 60 + m;

export const ALL_RULES_ON: Readonly<MomentumV2Rules> = Object.freeze({
  regime: true, mtf: true, breakout: true, contractFilters: true,
  oneTradePerDay: true, premiumStop: true, capitalRiskStop: true, lossLimits: true, suspension: true,
  trailing: true, breakEven: true, momentumFailureExit: true, staleTimeStop: true,
});

export const NO_RULES: Readonly<MomentumV2Rules> = Object.freeze(Object.fromEntries(Object.keys(ALL_RULES_ON).map((k) => [k, false])) as unknown as MomentumV2Rules);

/** The safety rules every executable (PAPER / LIVE) V2 config must keep on. */
export const MANDATORY_RULES: ReadonlyArray<keyof MomentumV2Rules> = ["oneTradePerDay", "premiumStop", "capitalRiskStop", "lossLimits", "suspension"];

export const MOMENTUM_V2_DEFAULTS: Readonly<MomentumV2Config> = deepFreeze({
  version: MOMENTUM_V2_VERSION,
  mode: "RESEARCH",
  symbols: ["NIFTY", "SENSEX"],
  rules: { ...ALL_RULES_ON },
  base: {
    checkpoints: [minutes(11, 30), minutes(12, 0), minutes(12, 30), minutes(13, 0), minutes(13, 30), minutes(14, 0)],
    entryDelay: 5, entryWindow: 15, minMove: 0.003, lookbackBars: 6, indexStopGiveback: 0.5, minStopPct: 0.002, bookGain: 0.5, timeExit: minutes(15, 15),
  },
  regime: {
    vixMax: 24, // India VIX above this = abnormal volatility
    vixSpikeRatio: 1.3, // VIX vs its 20-day average
    vixJump: 0.12, // VIX one-day change
    rangeSpikeRatio: 2.0, // today's range so far vs the 20-day median daily range
    choppyEfficiencyMax: 0.3, // |price - open| / path length of today's 5-minute closes
    choppyCrossBars: 24, // the last two hours ...
    choppyCrossesMin: 5, // ... crossed the session average this many times
  },
  mtf: { emaFast: 9, emaSlow: 21, ema15: 20, rsiPeriod: 14, rsiCallMin: 55, rsiCallMax: 78, rsiPutMin: 22, rsiPutMax: 45, dailyEma: 20 },
  breakout: {
    recentBars: 6, // the level = today's extreme before the last 30 minutes
    confirmCloses: 2, // closed bars beyond the level
    bufferPct: 0.0003,
    maxExtensionPct: 0.006, // more than this beyond the level = chasing
    wickRejectRatio: 0.6, // the last bar's wick against the move, as a share of its range
  },
  contract: {
    strikesEachSide: 3, deltaMin: 0.4, deltaMax: 0.62, maxSpreadPct: 0.012, minOiLots: 200, minVolumeLots: 500, ivMaxVsAtm: 1.15,
    premiumMinPctOfSpot: 0.0015, premiumMaxPctOfSpot: 0.012, quoteMaxAgeMs: 90_000, // expiry: the first after today, as V1
  },
  exits: {
    premiumStop: 0.3,
    trail: [{ arm: 0.15, giveback: 0.3 }, { arm: 0.3, giveback: 0.22 }, { arm: 0.45, giveback: 0.15 }],
    breakEvenArm: 0.12,
    momentumFailureBars: 2,
    staleAfterMin: 60,
    staleMinGain: 0.05,
  },
  risk: { capital: 500_000, riskPerTradePct: 0.015, capitalRiskStopPct: 0.015, maxLotsPerTrade: 1, maxTradesPerDay: 1, dailyLossPct: 0.015, weeklyLossPct: 0.03, monthlyLossPct: 0.06 },
  suspension: { consecutiveLosses: 3, rollingTrades: 15, rollingMinProfitFactor: 0.8, resumeAfterResearchTrades: 5, resumeMinResearchNet: 0 },
  validation: { minOosTrades: 30, minOosProfitFactor: 1.2, maxOosDrawdownPct: 0.1, minWalkForwardPositiveShare: 0.6, minForwardPaperSessions: 20, minForwardPaperTrades: 10, minForwardPaperProfitFactor: 1.1 },
  execution: { exitRetryDelaysMs: [2_000, 5_000, 15_000, 30_000, 60_000], reconcileEveryMs: 60_000 },
});

/** A V2 config with some values overridden (research variants); the version string marks it as a variant. */
export function momentumV2Config(overrides: { rules?: Partial<MomentumV2Rules>; label?: string } & Partial<Omit<MomentumV2Config, "rules">> = {}): MomentumV2Config {
  const { rules, label, ...rest } = overrides;
  const cfg = structuredClone(MOMENTUM_V2_DEFAULTS) as MomentumV2Config;
  Object.assign(cfg, structuredClone(rest));
  cfg.rules = { ...cfg.rules, ...(rules ?? {}) };
  if (label) cfg.version = `${MOMENTUM_V2_VERSION}+${label}`;
  return cfg;
}

/** Stable hash of every threshold - what a trade, a validation run and an admin approval are tied to. */
export function configHash(cfg: MomentumV2Config): string {
  const stable = (v: unknown): unknown => (Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])])) : v);
  const { mode: _mode, ...rest } = cfg;
  return createHash("sha256").update(JSON.stringify(stable(rest))).digest("hex").slice(0, 16);
}

export interface ValidationEvidence {
  configHash: string;
  oos: { trades: number; profitFactor: number | null; net: number; maxDrawdown: number };
  walkForward: { folds: number; positive: number };
  forwardPaper: { sessions: number; trades: number; profitFactor: number | null; net: number } | null;
}
export interface AdminApproval { approvedBy: string; approvedAt: string; configHash: string }

/** Why `mode` may not run with this config yet, or [] when it may. Pure. */
export function modeBlockers(cfg: MomentumV2Config, mode: MomentumV2Mode, evidence: ValidationEvidence | null, approval: AdminApproval | null): string[] {
  if (mode === "OFF" || mode === "RESEARCH") return [];
  const out: string[] = [];
  const hash = configHash(cfg);
  for (const rule of MANDATORY_RULES) if (!cfg.rules[rule]) out.push(`mandatory safety rule "${rule}" is off`);
  const v = cfg.validation;
  if (!evidence) out.push("no validation evidence for this config");
  else {
    if (evidence.configHash !== hash) out.push(`validation evidence is for config ${evidence.configHash}, this config is ${hash}`);
    if (evidence.oos.trades < v.minOosTrades) out.push(`out-of-sample trades ${evidence.oos.trades} < ${v.minOosTrades}`);
    if (!(evidence.oos.net > 0)) out.push(`out-of-sample net ${Math.round(evidence.oos.net)} is not positive`);
    if ((evidence.oos.profitFactor ?? 0) < v.minOosProfitFactor) out.push(`out-of-sample profit factor ${evidence.oos.profitFactor ?? "n/a"} < ${v.minOosProfitFactor}`);
    if (evidence.oos.maxDrawdown > v.maxOosDrawdownPct * cfg.risk.capital) out.push(`out-of-sample max drawdown ${Math.round(evidence.oos.maxDrawdown)} > ${v.maxOosDrawdownPct * 100}% of capital`);
    if (evidence.walkForward.folds === 0 || evidence.walkForward.positive / evidence.walkForward.folds < v.minWalkForwardPositiveShare) out.push(`walk-forward: ${evidence.walkForward.positive}/${evidence.walkForward.folds} folds positive (< ${v.minWalkForwardPositiveShare * 100}%)`);
  }
  if (mode === "LIVE") {
    const f = evidence?.forwardPaper ?? null;
    if (!f) out.push("no forward paper results");
    else {
      if (f.sessions < v.minForwardPaperSessions) out.push(`forward paper sessions ${f.sessions} < ${v.minForwardPaperSessions}`);
      if (f.trades < v.minForwardPaperTrades) out.push(`forward paper trades ${f.trades} < ${v.minForwardPaperTrades}`);
      if (!(f.net > 0) || (f.profitFactor ?? 0) < v.minForwardPaperProfitFactor) out.push(`forward paper not good enough (net ${Math.round(f.net)}, PF ${f.profitFactor ?? "n/a"})`);
    }
    if (!approval) out.push("no admin approval");
    else if (approval.configHash !== hash) out.push(`admin approval is for config ${approval.configHash}, this config is ${hash}`);
  }
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value as object)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

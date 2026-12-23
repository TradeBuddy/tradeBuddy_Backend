import { z } from "zod";
import { registerEngineConfig } from "../../../models/engineConfig.model.js";
import { VALIDATION_THRESHOLDS } from "../../../services/validationLifecycle.js";

/**
 * Versioned Futures Radar settings. Every number is the spec's INITIAL RESEARCH value (§14, §17, §18, §22-23, §27,
 * §31) - a hypothesis to validate, not a tuned parameter. Charge rates must be checked against the broker's current
 * schedule by an admin.
 */
export const RADAR_CONFIG_KEY = "futures.radar";

const weights = z.object({
  trend: z.number().min(0), oiBuildup: z.number().min(0), momentum: z.number().min(0), volume: z.number().min(0),
  structure: z.number().min(0), regime: z.number().min(0), basis: z.number().min(0), liquidity: z.number().min(0),
  sector: z.number().min(0), event: z.number().min(0),
}).refine((w) => Math.abs(Object.values(w).reduce((s, v) => s + v, 0) - 100) < 1e-9, "scoring weights must total 100");

const permissionFlags = z.object({
  backtestEnabled: z.boolean().default(true),
  paperTradingEnabled: z.boolean().default(true),
  radarVisible: z.boolean().default(true),
  recommendationEnabled: z.boolean().default(true),
});
const permissionRule = permissionFlags.extend({
  match: z.string().regex(/^(\*|INTRADAY|SWING|POSITIONAL):(\*|FUT-\d{2}):(\*|BUY|SELL)$/),
  note: z.string().optional(),
});
export type StrategyPermission = z.infer<typeof permissionFlags>;

/** The permission for one style / strategy / side: first matching rule, else the defaults. Pure. */
export function permissionFor(cfg: Pick<RadarConfig, "strategyPermissions" | "defaultPermissions">, profile: string, strategyId: string, side: string): StrategyPermission {
  const hit = (cfg.strategyPermissions ?? []).find((r) => {
    const [p, s, d] = r.match.split(":");
    return (p === "*" || p === profile) && (s === "*" || s === strategyId) && (d === "*" || d === side);
  });
  const flags = hit ?? cfg.defaultPermissions ?? { backtestEnabled: true, paperTradingEnabled: false, radarVisible: true, recommendationEnabled: true };
  return { backtestEnabled: flags.backtestEnabled, paperTradingEnabled: flags.paperTradingEnabled, radarVisible: flags.radarVisible, recommendationEnabled: flags.recommendationEnabled };
}

export const radarConfigSchema = z.object({
  evaluationSeconds: z.number().int().min(15).max(900).default(60),
  /** Profiles evaluated each cycle. SCALPING needs 1m/3m history that isn't collected yet. */
  profiles: z.array(z.enum(["INTRADAY", "SWING", "POSITIONAL"])).min(1).default(["INTRADAY", "SWING", "POSITIONAL"]),
  /**
   * FUT-07 ... FUT-16 are research candidates. FUT-09 (previous-day breakout), FUT-10 (momentum continuation) and FUT-11
   * (consolidation breakout) are on so the live radar forward paper trades them: the Jan-Nov 2026 replay rated their
   * Swing BUY sides closest to validation (PF 1.32 / 1.11 / 1.16). The evidence gate still decides - FAILED is AVOID,
   * unproven is Research (paper only), never READY until validated.
   */
  enabledStrategies: z.array(z.enum(["FUT-01", "FUT-02", "FUT-03", "FUT-04", "FUT-05", "FUT-06", "FUT-07", "FUT-08", "FUT-09", "FUT-10", "FUT-11", "FUT-12", "FUT-13", "FUT-14", "FUT-15", "FUT-16"])).default([
    // Production validated (§6)
    "FUT-01", "FUT-02", "FUT-03", "FUT-04", "FUT-05", "FUT-06",
    // Priority research §19: FUT-09 (PF 1.32), FUT-11 (PF 1.16), FUT-10 (PF 1.11)
    "FUT-09", "FUT-11", "FUT-10",
    // Research candidates §6 (paper only until validated)
    "FUT-07", "FUT-08", "FUT-12", "FUT-13", "FUT-14",
  ]),
  weights: weights.default({ trend: 20, oiBuildup: 20, momentum: 10, volume: 10, structure: 10, regime: 10, basis: 5, liquidity: 5, sector: 5, event: 5 }),
  timeframeWeights: z.object({ primary: z.number(), confirmation: z.number(), entry: z.number() })
    .refine((w) => Math.abs(w.primary + w.confirmation + w.entry - 1) < 1e-9, "timeframe weights must total 1")
    .default({ primary: 0.4, confirmation: 0.35, entry: 0.25 }),
  readyScore: z.number().min(0).max(100).default(75),
  /**
   * IST "HH:MM" per profile (null = none): a setup scanned at or after this can't be READY that day. Swing 14:00 - a
   * signal on the last hourly bars fills at the close or next morning's open and takes the overnight gap before the
   * setup can work; in the Jan-Nov 2026 replay those entries lost in both halves of the year (research, 30 Nov 2026).
   * Intraday 14:00 (2026-12-23) - in the long-history replay later entries did worst in both periods (PF 0.19-0.71 against
   * 0.64-0.81 for the whole day); it also has its own issue cutoff in the signals config.
   */
  entryCutoffIst: z.object({ INTRADAY: z.string().regex(/^\d{2}:\d{2}$/).nullable(), SWING: z.string().regex(/^\d{2}:\d{2}$/).nullable(), POSITIONAL: z.string().regex(/^\d{2}:\d{2}$/).nullable() })
    .default({ INTRADAY: "14:00", SWING: "14:00", POSITIONAL: null }),
  watchScore: z.number().min(0).max(100).default(65),
  /**
   * No setup against the broad market's daily trend (benchmark close + EMA21 vs EMA50): a BUY while the market trend is
   * DOWN, or a SELL while it is UP, is AVOID. Jan-Nov 2026 replay: those trades lost in every profile (PF 0.50-0.66).
   */
  marketTrendFilter: z.object({
    enabled: z.boolean().default(true),
    benchmark: z.string().min(1).default("NIFTY"),
    /** Reversal-type strategies trade against the trend by design: exempt until an exception is validated on its own. */
    exemptFamilies: z.array(z.string()).default(["REVERSAL", "MEAN_REVERSION"]),
  }).default({}),
  /**
   * Per strategy / side / style permissions (V6 §2). Rules are "STYLE:FUT-xx:SIDE" with "*" wildcards; the FIRST
   * matching rule wins, then `defaultPermissions`. backtestEnabled = included in replays; paperTradingEnabled = an
   * unvalidated (not FAILED) setup is paper tracked automatically as Research; radarVisible = the live radar may use it
   * as a candidate; recommendationEnabled = may ever become READY (the evidence gate still decides). Failed / paused
   * strategies keep backtesting for investigation but never reach a recommendation.
   */
  strategyPermissions: z.array(permissionRule).default([
    { match: "SWING:FUT-01:SELL", note: "Priority research" },
    { match: "SWING:FUT-05:SELL", note: "Priority research" },
    { match: "SWING:FUT-11:BUY", note: "Research" },
    { match: "SWING:FUT-09:BUY", note: "Research" },
    { match: "SWING:FUT-09:SELL", note: "Research" },
    { match: "SWING:FUT-02:*", note: "OI research - no OI history, judged forward only" },
    { match: "*:FUT-13:*", paperTradingEnabled: false, radarVisible: false, recommendationEnabled: false, note: "Redesign - failed validation in every style" },
    { match: "POSITIONAL:FUT-10:SELL", paperTradingEnabled: false, recommendationEnabled: false, note: "Paused - PF 0.36, -₹18.7L in the Jan-Nov 2026 replay" },
    { match: "INTRADAY:*:*", paperTradingEnabled: false, recommendationEnabled: false, note: "Intraday recommendations paused" },
  ]),
  defaultPermissions: permissionFlags.default({ backtestEnabled: true, paperTradingEnabled: false, radarVisible: true, recommendationEnabled: true }),
  /** Deprecated (V5): extra "STYLE:FUT-xx:SIDE" combinations to paper track; permissions now decide. Kept for stored configs. */
  researchFocus: z.array(z.string().regex(/^(INTRADAY|SWING|POSITIONAL):FUT-\d{2}:(BUY|SELL)$/)).default([]),
  /**
   * Trading styles whose suggestions are paused: setups are still analysed and paper tracked (Research), never READY.
   * INTRADAY lost in 0 of 6 walk-forward windows in every Jan-Nov 2026 replay variant (PF 0.73-0.77 after costs).
   */
  /**
   * Context filters per "STYLE:SIDE" (Rulebook V4 §7 / B-series): a setup with a high / medium-impact economic event
   * inside `noEventWithinHours`, or with India VIX up more than `maxVixRise5dPct` % over 5 sessions, is AVOID.
   * Default: Swing SELL only - the one place the pair was chosen on discovery data AND held on the untouched holdout
   * (Jan-Nov 2026 replay: 295 trades, PF 1.35, +0.21R, 5/6 windows; holdout PF 1.59). Null = that filter is off.
   */
  contextFilters: z.record(z.string().regex(/^(INTRADAY|SWING|POSITIONAL):(BUY|SELL)$/), z.object({
    noEventWithinHours: z.number().positive().nullable().default(null),
    maxVixRise5dPct: z.number().positive().nullable().default(null),
  })).default({ "SWING:SELL": { noEventWithinHours: 24, maxVixRise5dPct: 10 } }),
  pausedProfiles: z.array(z.enum(["INTRADAY", "SWING", "POSITIONAL"])).default(["INTRADAY"]),
  /** Below the watch score but at or above this = EMERGING (early signs); below it = NO_TRADE. */
  emergingScore: z.number().min(0).max(100).default(50),
  /**
   * Versioned scoring policy for factors whose inputs don't exist (OI with no history, volume on an index, no sector
   * read). RENORMALIZE: score = awarded / achievable x 100, so missing data neither inflates nor sinks a setup; ZERO:
   * missing factors score 0 (v1 behaviour). Below `minimumCoverage` achievable points the instrument is
   * DATA_UNAVAILABLE - too little evidence to judge.
   */
  scoringPolicy: z.object({
    version: z.string().default("v2-renormalize"),
    missingComponents: z.enum(["RENORMALIZE", "ZERO"]).default("RENORMALIZE"),
    minimumCoverage: z.number().min(0).max(100).default(55),
  }).default({}),
  minimumDirectionScoreGap: z.number().min(0).max(100).default(12),
  atrStopMultiplier: z.object({ INTRADAY: z.number().positive(), SWING: z.number().positive(), POSITIONAL: z.number().positive() })
    .default({ INTRADAY: 1.5, SWING: 2.5, POSITIONAL: 3.0 }),
  /** A structural stop is used when its distance is within these ATR multiples; otherwise the ATR stop. */
  structuralStopAtrRange: z.tuple([z.number().positive(), z.number().positive()]).default([0.5, 3.5]),
  entryRangeAtr: z.number().min(0).max(2).default(0.15),
  /** Per-profile minimum net reward/risk after charges (§1: positional requires 2.0). */
  minimumNetRewardRiskByProfile: z.object({
    INTRADAY: z.number().min(0).default(1.5),
    SWING: z.number().min(0).default(1.5),
    POSITIONAL: z.number().min(0).default(2.0),
  }).default({}),
  /**
   * Where Positional reward-to-risk is measured (2026-12-14 Positional blocker trace). "T1" (default, unchanged) measures
   * it at target 1 - which the plan always places at 1R - against a minimum of 2.0, so no Positional setup can ever pass
   * (23,171 of 23,171 rejections in the long-history replay). "T2" measures it at target 2, where a 2.0 minimum is
   * attainable; the exit must then also be at T2 (backtest exitAtTarget). Research switch - change only with evidence.
   */
  positionalRewardRiskBasis: z.enum(["T1", "T2"]).default("T1"),
  /** Legacy flat value kept for backward compat; engine prefers minimumNetRewardRiskByProfile when present. */
  minimumNetRewardRisk: z.number().min(0).default(1.5),
  /**
   * Stability (status hysteresis): READY only after `readyConfirmations` consecutive READY scans; once READY, a scan that
   * merely misses the score / gap keeps it READY for up to `downgradeGraceScans` scans. A failed mandatory safety
   * check (data, liquidity, reward-to-risk, event, expiry, session, validation) downgrades immediately.
   */
  stability: z.object({
    readyConfirmations: z.number().int().min(1).max(10).default(2),
    downgradeGraceScans: z.number().int().min(0).max(10).default(2),
    /** What counts as a fresh confirmation: a new market snapshot (quote timestamp or closed candle) or only a newly closed entry candle. Re-scans of identical data never count. */
    confirmOn: z.enum(["SNAPSHOT", "CLOSED_CANDLE"]).default("SNAPSHOT"),
  }).default({}),
  /** Directional bias from BUY − SELL (spec §4). Inside ±neutralBand = NEUTRAL (equal scores are always neutral). A bias is never a signal on its own. */
  directionalBias: z.object({ version: z.string().default("bias-v1"), neutralBand: z.number().min(0).max(50).default(5), strongDifference: z.number().min(0).max(100).default(20) }).default({}),
  /**
   * Strategy validation requirements (spec §10) - research defaults, not proven profitability thresholds. VALIDATED needs
   * every historical check, the out-of-sample check and (when required) forward paper-trading evidence. With
   * `requireApproval`, a VALIDATED strategy also needs an administrator's ACTIVE promotion before it can make a setup READY.
   */
  validation: z.object({
    version: z.string().default("val-v2"),
    minimumTrades: z.number().int().min(1).default(100),
    minimumProfitFactor: z.number().min(0).default(1.3),
    minimumAvgNetR: z.number().default(0),
    minimumExpectancy: z.number().default(0),
    minimumCoveragePct: z.number().min(0).max(100).default(95),
    maxDrawdownPct: z.number().positive().default(25),
    maxConsecutiveLosses: z.number().int().positive().default(12),
    minimumProfitableWindowsPct: z.number().min(0).max(100).default(70),
    requireOutOfSample: z.boolean().default(true),
    requirePaperTrading: z.boolean().default(true),
    minimumPaperTrades: z.number().int().min(1).default(30),
    minimumPaperProfitFactor: z.number().min(0).default(1.1),
    /** Narrower cohorts (regime, sector, instrument) need this many trades to be called sufficient - information only either way. */
    minimumCohortSample: z.number().int().min(1).default(30),
    referenceCapital: z.number().positive().default(500_000),
    requireApproval: z.boolean().default(true),
    /**
     * Which forward trades count as paper evidence: SIGNAL (published READY setups) and RESEARCH (automatic paper
     * trades of strategies that passed history - see calculations/lifecycle.ts). Without RESEARCH no strategy could
     * ever collect its first forward trades, because SIGNAL trades need READY and READY needs forward trades.
     */
    paperEvidenceTracks: z.array(z.enum(["SIGNAL", "RESEARCH"])).min(1).default(["SIGNAL", "RESEARCH"]),
  }).default({}),
  /** Transparent reliability weights (spec §11); total 100. */
  reliability: z.object({
    version: z.string().default("rel-v2"),
    weights: z.object({
      netExpectancy: z.number().min(0), profitFactor: z.number().min(0), averageNetR: z.number().min(0), drawdown: z.number().min(0), sample: z.number().min(0),
      outOfSample: z.number().min(0), stability: z.number().min(0), coverage: z.number().min(0), paper: z.number().min(0),
    }).refine((w) => Math.abs(Object.values(w).reduce((s, v) => s + v, 0) - 100) < 1e-9, "reliability weights must total 100")
      .default({ netExpectancy: 20, profitFactor: 15, averageNetR: 15, drawdown: 10, sample: 10, outOfSample: 15, stability: 5, coverage: 5, paper: 5 }),
  }).default({}),
  /** Degradation monitoring of approved strategies on forward-evaluated signals (spec §29). Needs a full window. */
  degradation: z.object({ window: z.number().int().min(10).default(30), degradedAvgNetR: z.number().default(0), degradedProfitFactor: z.number().min(0).default(1.0), reviewProfitFactor: z.number().min(0).default(1.15) }).default({}),
  /** Rule-based risk level (not a prediction): stop distance as % of price and these flags. */
  riskLevel: z.object({ moderateStopPct: z.number().positive().default(1), highStopPct: z.number().positive().default(2) }).default({}),
  maxSpreadPercent: z.number().positive().default(0.1),
  /**
   * Backtest evidence gate: a BUY / SELL is shown only when the same profile + strategy + side made money in the
   * latest full-universe backtest - at least `minimumTrades` trades, net profit, profit factor >= the bar, and a run no
   * older than `maximumAgeDays`, and consistent: profitable in at least `minimumProfitablePeriods` of the backtest's
   * walk-forward periods (default 3 of 4) - so one lucky stretch can't qualify a strategy. Anything else becomes
   * NO TRADE with its record as the reason.
   */
  evidenceGate: z.object({
    /** Must stay on (V6 §12): with it off, unvalidated setups would show as READY. */
    enabled: z.boolean().default(true),
    minimumTrades: z.number().int().min(1).default(20),
    minimumProfitFactor: z.number().min(0).default(1.1),
    /** Re-run freshness - the shared V2.3 rule (validationLifecycle VALIDATION_THRESHOLDS.maxRunAgeDays); evidence windows also expire after maxEvidenceAgeDays. */
    maximumAgeDays: z.number().min(1).max(90).default(VALIDATION_THRESHOLDS.maxRunAgeDays),
    minimumProfitablePeriods: z.number().int().min(0).max(12).default(3),
    /**
     * REPLAY_VALIDATION (default): the verdict of the latest signal replay (same engine as the radar) for this
     * strategy + direction + profile - VALIDATED / CONDITIONALLY_VALIDATED may be READY, FAILED is AVOID, anything
     * else WATCH. BACKTEST: the older strategy-conditions backtest judged on the thresholds above.
     */
    source: z.enum(["REPLAY_VALIDATION", "BACKTEST"]).default("REPLAY_VALIDATION"),
  }).default({}),
  /** A high-impact market event within this many hours blocks new entries (spec §34). */
  eventWindowHours: z.number().min(0).max(72).default(2),
  risk: z.object({
    /** Fallback sizing; the Radar uses each user's own setting (userRiskPct), the auto-pilot the practice account's (paper config). */
    riskPerTradePct: z.number().positive().max(5).default(0.25),
    maximumLotsPerTrade: z.number().int().positive().default(1),
    stressAtrMultiple: z.number().positive().default(3),
    allowExpiryDayEntry: z.boolean().default(false),
    /** Manual risk kill switch: while on, nothing can become READY (setups show AVOID with the reason). */
    killSwitch: z.boolean().default(false),
  }).default({}),
  /** Slippage per fill (bps) used for the profitability estimate shown with each plan - not deducted twice. */
  slippageBpsEstimate: z.number().min(0).max(100).default(2),
  /** Ranking weights within a status group (spec §18) - configurable, explained per row. */
  ranking: z.object({ score: z.number().min(0).default(0.5), rewardRiskT1: z.number().min(0).default(20), stability: z.number().min(0).default(10), liquidity: z.number().min(0).default(5), history: z.number().min(0).default(10), minHistorySample: z.number().int().min(1).default(30) }).default({}),
  charges: z.object({
    brokeragePerOrder: z.number().min(0).default(20),
    /** Futures STT on the sell value: 0.05% since 1 Apr 2026 (was 0.02%; V2.3 DATA-04, services/chargeSchedule.ts). */
    sttSellPercent: z.number().min(0).default(0.05),
    exchangeTxnPercent: z.number().min(0).default(0.00173),
    sebiFeePercent: z.number().min(0).default(0.0001),
    stampDutyBuyPercent: z.number().min(0).default(0.002),
    gstPercent: z.number().min(0).default(18),
  }).default({}),
});

export type RadarConfig = z.infer<typeof radarConfigSchema>;

export const radarConfig = registerEngineConfig({
  key: RADAR_CONFIG_KEY,
  description: "Futures Radar: profiles, strategies, scoring weights, thresholds, stops/targets, risk and charge rates",
  schema: radarConfigSchema,
  defaults: radarConfigSchema.parse({}),
});

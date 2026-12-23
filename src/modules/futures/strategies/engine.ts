import { futuresValidation, validationHold, validationLabel } from "../../../services/validationGate.js";
import { FuturesSignal } from "../types/futures.types.js";
import { permissionFor, type RadarConfig } from "../configurations/radar.config.js";
import type { BacktestEvidence, ClassificationStatus, Direction, FuturesPrediction, OpportunityStatus, Profitability, Readiness, ReadinessItem, ReasonCode, ReferenceLevels, RiskCheck, RiskLevel, StrategyResult } from "../types/radar.types.js";
import { nearestAbove, nearestBelow } from "../calculations/structure.js";
import { TIMEFRAME_MS } from "../calculations/candles.js";
import { scoreDirection, timeframeTrendScore } from "./scoring.js";
import { buildTradePlan, rewardRiskAtExitPolicy, type TradePlan } from "./trade.js";
import { maxStatusForCoverage } from "../../../services/readinessPolicy.js";
import { isEligible, PROFILE_TIMEFRAMES, type Features, type Side, type StrategyPlugin } from "./types.js";
import { ALL_STRATEGIES } from "./catalog.js";
import type { MarketTrend } from "../calculations/regime.js";
import { marketIntelligence } from "../calculations/intelligence.js";
import { eventAhead } from "../calculations/contextFilters.js";
import { HOLDING_HOURS, sideExpectancy, type GapProfile, type SideExpectancy } from "../calculations/expectancy.js";
import { directionalBias, type BiasConfig } from "../calculations/strategyValidation.js";

/**
 * Futures prediction pipeline (spec §12) for one underlying and profile. Pure: same features + config = same answer.
 *
 * Mandatory data and risk failures override every technical score. A strategy decides WHETHER a side is possible
 * (its required conditions); the §17 score ranks it; §18 selects BUY / SELL / NO TRADE. A BUY / SELL is READY, the way
 * the options Radar marks its setups. When the radar passes `ctx.evidence` (radar config `evidenceGate`), a side is
 * recommended only if its strategy made money in the latest backtest - otherwise it's NO TRADE with the record shown.
 */

export const MODEL_VERSION = "futures-rules-v1";

/** Trading days each profile's holding period is measured over for the volatility range. */
const RANGE_HORIZON_DAYS: Record<string, number> = { INTRADAY: 1, SWING: 5, POSITIONAL: 20 };

const DEFAULT_BIAS: BiasConfig = { version: "bias-v1", neutralBand: 5, strongDifference: 20 };

/** Lean from the two policy scores (spec §4 directional bias), and a 1-standard-deviation range from realised volatility. Pure. */
export function marketView(f: Features, buy: number, sell: number, biasCfg: BiasConfig = DEFAULT_BIAS): FuturesPrediction["marketView"] {
  const b = directionalBias(buy, sell, biasCfg);
  const horizonDays = RANGE_HORIZON_DAYS[f.profile] ?? 5;
  const vol = f.realisedVol20;
  const ref = f.quote.futuresRef;
  const move = vol !== null && vol > 0 && ref > 0 ? vol * Math.sqrt(horizonDays / 252) : null;
  return {
    lean: b.bias === "NEUTRAL" ? "NEUTRAL" : b.difference > 0 ? "BULLISH" : "BEARISH",
    leanStrength: b.difference,
    expectedRange: move === null ? null : {
      lower: Math.round(ref * Math.exp(-move) * 100) / 100,
      upper: Math.round(ref * Math.exp(move) * 100) / 100,
      horizonDays,
      annualVolatilityPct: Math.round(vol! * 1000) / 10,
      basis: `1 standard deviation over ${horizonDays} trading day${horizonDays > 1 ? "s" : ""} from 20-day realised volatility - a typical move if volatility holds, not a forecast`,
    },
    enginePrediction: null,
  };
}

/** The profile's entry cutoff (IST "HH:MM") when `now` is at or past it that day, else null. Pure. */
export function entryCutoffPassed(profile: FuturesPrediction["profile"], now: number, cfg: RadarConfig): string | null {
  const cutoff = cfg.entryCutoffIst?.[profile as keyof RadarConfig["entryCutoffIst"]] ?? null;
  if (!cutoff) return null;
  const [h, m] = cutoff.split(":").map(Number);
  const minutes = Math.floor(((now + 19_800_000) % 86_400_000) / 60_000);
  return minutes >= h * 60 + m ? cutoff : null;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * Key levels for any contract, in futures prices (spot-chart levels + basis): nearest support below / resistance above
 * and ATR. With `leanSide` (no real plan, but the scores lean that way) also the plan a trade in that direction would
 * use - the same stop and target rules as a real setup, with the last swing as the structural stop. Reference only.
 */
export function referenceLevelsOf(f: Features, cfg: RadarConfig, leanSide: Side | null): ReferenceLevels | null {
  const basis = f.quote.basisOffset;
  const atr = f.entry.atr;
  if (typeof basis !== "number" || !Number.isFinite(basis) || !atr || atr <= 0) return null;
  const sup = nearestBelow(f.zones, f.entry.close);
  const res = nearestAbove(f.zones, f.entry.close);
  const base: ReferenceLevels = { support: sup ? round2(sup.price + basis) : null, resistance: res ? round2(res.price + basis) : null, atr: round2(atr), lean: null };
  if (!leanSide) return base;
  try {
    const p = buildTradePlan({
      side: leanSide, profile: f.profile, referencePrice: f.quote.futuresRef, basisOffset: basis, atr,
      structuralStopSpot: leanSide === "BUY" ? f.entry.lastSwingLow : f.entry.lastSwingHigh, zonesSpot: f.zones,
      lotSize: f.quote.lotSize, tickSize: f.quote.tickSize, cfg,
    });
    return {
      ...base,
      lean: {
        side: leanSide, entry: p.referencePrice, stopLoss: p.stopLoss, stopSource: p.stopSource, targets: p.targets.map((t) => t.level),
        netProfitAtTarget1: p.perLot.netProfitAtTarget1, netProfitAtTarget2: p.perLot.netProfitAtTarget2, netLossAtStop: p.perLot.netLossAtStop,
      },
    };
  } catch {
    return base;
  }
}

export const MARKET_TREND_CHECK = "Not against the market trend";
/** V2.3 FUT-01/02: the analysed contract must outlive the intended holding period (+ buffer) and be tradable. */
export const CONTRACT_HORIZON_CHECK = "Contract suits the holding period";
export const EVENT_AHEAD_CHECK = "No major event in the holding window";
export const VIX_CHECK = "India VIX not spiking";

export interface EvidenceContext { instrument: string; segment: "INDEX" | "STOCK"; regime: string; version: number }

export interface EngineContext {
  now: number;
  /** Trading days from today to expiry, excluding today; 0 = expiry is today. Null = unknown. */
  tradingDaysToExpiry: number | null;
  strategies?: StrategyPlugin[];
  /** Validation evidence gate (radar only). Absent = no gate, signals decided on rules alone. The context lets the
   *  lookup show narrower cohorts (instrument, regime) - information only, never the deciding cohort. */
  evidence?: ((strategyId: string, side: Side, context?: EvidenceContext) => BacktestEvidence) | null;
  /** Historical replay may surface unvalidated candidates to simulate them; this never enables a live order. */
  researchReplay?: boolean;
  /** VALIDATION_GATE=TODAY (live radar only): is this candidate in profit after charges today? Replaces the evidence gate. */
  /** `live`: no profit check at all - passing the live checks is enough (the live radar, VALIDATION_GATE=TODAY). */
  todayCheck?: ((strategyId: string, side: Side) => { ok: boolean; detail: string; live?: boolean }) | null;
  /** The broad market's daily trend (benchmark from `marketTrendFilter`). Undefined = not supplied (check skipped);
   *  null = supplied but unavailable (check unknown, not failed). */
  marketTrend?: MarketTrend | null;
  /** Context filters (radar `contextFilters`): high / medium-impact events (sorted) and India VIX's 5-session % change.
   *  Undefined = not supplied (checks skipped); vixChange5d null = unknown (check unknown, not failed). */
  calendar?: import("../calculations/contextFilters.js").CalendarEvent[];
  vixChange5d?: number | null;
  /** Read-only context for the V4 evidence view (never a gate). */
  options?: { putCallRatio: number | null; oiFlowRatio: number | null } | null;
  vix?: { trend: "RISING" | "FALLING" | "STABLE"; changePercent: number | null } | null;
  regime?: import("../calculations/regime.js").MarketRegimeRead | null;
  /** Adverse opening-gap profile of this contract (for the expected-return view); undefined = not computed. */
  gap?: GapProfile | null;
  /** V2.3 FUT-01/02: does the analysed contract outlive the intended holding period (null = not checked, e.g. replays). */
  contractSuitability?: { ok: boolean; detail: string } | null;
  /** Live or estimated broker margin check (Upstox /charges/margin when wired). */
  brokerMargin?: { ok: boolean; verified: boolean; source: "UPSTOX_API" | "ESTIMATED" | "UNAVAILABLE"; detail: string } | null;
}

/**
 * With the evidence gate, the eligible strategy with the strongest record wins: validated first, then unproven
 * (research) over FAILED, then the higher profit factor - so a failed strategy can't hide a promising one that fired on
 * the same bar. Without evidence, the catalog order.
 */
function bestEligible(results: StrategyResult[], side: Side, evidence?: EngineContext["evidence"]): StrategyResult | null {
  const eligible = results.filter((r) => r.side === side && r.eligible);
  if (!evidence || eligible.length < 2) return eligible[0] ?? null;
  const rank = (r: StrategyResult) => {
    const e = evidence(r.id, side, undefined);
    return { tier: e.passed ? 0 : e.verdict === "FAILED" ? 2 : 1, pf: typeof e.profitFactor === "number" && Number.isFinite(e.profitFactor) ? e.profitFactor : 0 };
  };
  const ranked = eligible.map((r, i) => ({ r, i, ...rank(r) }));
  ranked.sort((a, b) => a.tier - b.tier || b.pf - a.pf || a.i - b.i);
  return ranked[0].r;
}

export function evaluateFutures(f: Features, cfg: RadarConfig, ctx: EngineContext): FuturesPrediction {
  const catalog = (ctx.strategies ?? ALL_STRATEGIES).filter((s) => cfg.enabledStrategies.includes(s.id as never) && s.profiles.includes(f.profile));
  const results: StrategyResult[] = [];
  const families = new Map<string, StrategyPlugin>();
  const structuralStops = new Map<string, number | null>();
  for (const plugin of catalog) {
    for (const side of plugin.sides) {
      // Permissions: a replay evaluates what may be backtested; the live radar only what may appear on it.
      const perm = permissionFor(cfg, f.profile, plugin.id, side);
      if (ctx.researchReplay ? !perm.backtestEnabled : !perm.radarVisible) continue;
      const evaluation = plugin.evaluate(f, side);
      if (!evaluation) continue;
      families.set(plugin.id, plugin);
      structuralStops.set(`${plugin.id}:${side}`, evaluation.structuralStop);
      results.push({ id: plugin.id, version: plugin.version, name: plugin.name, side, eligible: isEligible(evaluation.conditions), conditions: evaluation.conditions });
    }
  }

  const buyStrategy = bestEligible(results, "BUY", ctx.evidence);
  const sellStrategy = bestEligible(results, "SELL", ctx.evidence);
  const familyOf = (r: StrategyResult | null) => (r ? families.get(r.id)!.family : "TREND");
  const buy = scoreDirection(f, "BUY", familyOf(buyStrategy), cfg);
  const sell = scoreDirection(f, "SELL", familyOf(sellStrategy), cfg);
  const biasCfg = cfg.directionalBias ?? DEFAULT_BIAS;
  const bias = directionalBias(buy.score, sell.score, biasCfg);

  // --- mandatory checks (override scores) --------------------------------------------------------------------------
  const checks: RiskCheck[] = [];
  const check = (name: string, passed: boolean | null, detail: string) => checks.push({ check: name, passed, detail });
  check("Fresh futures quote", f.quote.fresh, f.quote.fresh ? "quote within the freshness window" : "futures quote is stale");
  const history = [f.trend.entry, f.trend.confirmation, f.trend.primary].every((t) => t.available);
  check("Enough closed-bar history", history, history ? "all three timeframes have warm-up history" : "a timeframe has fewer than 60 closed bars");
  check("Liquidity (bid/ask spread)", f.quote.spreadPct === null ? false : f.quote.spreadPct <= cfg.maxSpreadPercent, f.quote.spreadPct === null ? "no two-sided book" : `spread ${f.quote.spreadPct.toFixed(3)}% (max ${cfg.maxSpreadPercent}%)`);
  const basisAvailable = typeof f.quote.basisOffset === "number" && Number.isFinite(f.quote.basisOffset);
  check("Spot/futures basis available", basisAvailable, basisAvailable ? `basis ${f.quote.basisOffset!.toFixed(2)}` : "spot-chart levels can't be converted to futures prices");
  check("ATR available", f.entry.atr !== null && f.entry.atr > 0, f.entry.atr !== null ? `ATR ${f.entry.atr.toFixed(2)}` : "no ATR");
  check("No high-impact event in the window", f.event.available ? !f.event.blockingEvent : null, f.event.blockingEvent ?? (f.event.available ? "clear" : "event calendar unavailable"));
  const tdte = ctx.tradingDaysToExpiry;
  const expiryOk = tdte === null ? null : tdte === 0 ? cfg.risk.allowExpiryDayEntry : f.profile === "INTRADAY" || tdte > 2;
  check("Expiry rules", expiryOk, tdte === null ? "trading days to expiry unknown" : tdte === 0 ? "expiry day: no new entries" : tdte <= 2 && f.profile !== "INTRADAY" ? `${tdte} trading days left: no new overnight positions` : `${tdte} trading days to expiry`);
  check("Broker margin", ctx.brokerMargin ? (ctx.brokerMargin.verified ? ctx.brokerMargin.ok : null) : null, ctx.brokerMargin ? ctx.brokerMargin.detail : "margin API not verified - live estimate only");
  if (ctx.contractSuitability) check(CONTRACT_HORIZON_CHECK, ctx.contractSuitability.ok, ctx.contractSuitability.detail);
  const contractOk = Number.isInteger(f.quote.lotSize) && f.quote.lotSize > 0 && f.quote.tickSize > 0;
  check("Valid contract (lot size, tick size)", contractOk, contractOk ? `lot ${f.quote.lotSize}, tick ${f.quote.tickSize}` : `invalid contract metadata: lot ${f.quote.lotSize}, tick ${f.quote.tickSize}`);
  check("Risk kill switch off", !cfg.risk.killSwitch, cfg.risk.killSwitch ? "the risk kill switch is ON - no new READY setups" : "off");

  // --- classification (§9): direction and status are separate; every outcome carries reason codes ---------------------
  const policy = cfg.scoringPolicy;
  const reasons: string[] = [];
  const codes: Array<{ code: ReasonCode; message: string }> = [];
  const why = (code: ReasonCode, message: string) => { codes.push({ code, message }); reasons.push(message); };
  const byName = (n: string) => checks.find((c) => c.check === n);

  // Mandatory data - any failure means DATA_UNAVAILABLE, never a recommendation built on bad inputs.
  const dataChecks: Array<[string, ReasonCode]> = [["Fresh futures quote", "STALE_QUOTE"], ["Enough closed-bar history", "INSUFFICIENT_HISTORY"], ["ATR available", "NO_ATR"], ["Spot/futures basis available", "NO_BASIS"], ["Valid contract (lot size, tick size)", "INVALID_CONTRACT"]];
  for (const [n, code] of dataChecks) { const c = byName(n); if (c?.passed === false) why(code, `${n}: ${c.detail}`); }
  const preliminaryCandidateSide = !buyStrategy && !sellStrategy ? null : !sellStrategy || (buyStrategy && buy.score >= sell.score) ? "BUY" : "SELL";
  // An index has no volume of its own: for it that factor doesn't apply, it isn't missing data. Counting it as missing kept
  // every index future at 85% coverage, below the 90% READY needs - so none could ever be READY.
  const notApplicable = f.segment === "INDEX" && buy.factors.some((x) => x.factor === "volume" && x.score === null) ? cfg.weights.volume : 0;
  const coverage = notApplicable + (preliminaryCandidateSide === "BUY" ? buy.maxAchievable : preliminaryCandidateSide === "SELL" ? sell.maxAchievable : Math.max(buy.maxAchievable, sell.maxAchievable));
  const coverageMin = Math.max(60, policy.minimumCoverage);
  const coverageCap = maxStatusForCoverage(coverage);
  if (coverage < coverageMin || coverageCap === "DATA_UNAVAILABLE") {
    why("LOW_DATA_COVERAGE", `Only ${coverage} of 100 score points are measurable with the data available (needs ${coverageMin})`);
  }
  const dataUnavailable = codes.length > 0;

  type Candidate = { side: Side; score: number; other: number; strategy: StrategyResult };
  const evidenceContext = (s: StrategyResult) => ({ instrument: f.underlying, segment: f.segment, regime: f.directionalRegime, version: s.version });
  let status: ClassificationStatus = dataUnavailable ? "DATA_UNAVAILABLE" : "NO_TRADE";
  let direction: Direction = "NEUTRAL";
  let candidate: Candidate | null = null;
  if (!dataUnavailable) {
    const b = buyStrategy ? { side: "BUY" as Side, score: buy.score, other: sell.score, strategy: buyStrategy } : null;
    const sl = sellStrategy ? { side: "SELL" as Side, score: sell.score, other: buy.score, strategy: sellStrategy } : null;
    if (b && sl && Math.abs(b.score - sl.score) < cfg.minimumDirectionScoreGap) {
      status = "AVOID";
      why("CONFLICTING_SIGNALS", `BUY and SELL evidence conflict: ${b.strategy.name} BUY ${b.score.toFixed(1)} vs ${sl.strategy.name} SELL ${sl.score.toFixed(1)}`);
    } else if (b || sl) {
      candidate = !sl || (b && b.score >= sl.score) ? b : sl;
      direction = candidate!.side;
    } else {
      why("NO_STRATEGY_CONDITIONS", "BUY: no strategy's required conditions are met");
      why("NO_STRATEGY_CONDITIONS", "SELL: no strategy's required conditions are met");
      // Early signs need a real lean: equal (or near-equal) scores are NEUTRAL - never a BUY by tie-break.
      if (Math.max(buy.score, sell.score) >= cfg.emergingScore) {
        if (bias.bias === "NEUTRAL") why("NEUTRAL_BIAS", `No directional lean: ${bias.explanation}`);
        else { status = "EMERGING"; direction = bias.difference > 0 ? "BUY" : "SELL"; }
      }
    }
  }

  // --- trade construction for the candidate side (READY, and WATCH / AVOID for reference) ---------------------------
  let plan: TradePlan | null = null;
  let exitPolicyNetRr: number | null = null;
  if (candidate && typeof f.quote.basisOffset === "number" && Number.isFinite(f.quote.basisOffset) && f.entry.atr) {
    plan = buildTradePlan({
      side: candidate.side, profile: f.profile, referencePrice: f.quote.futuresRef, basisOffset: f.quote.basisOffset, atr: f.entry.atr,
      structuralStopSpot: structuralStops.get(`${candidate.strategy.id}:${candidate.side}`) ?? null, zonesSpot: f.zones,
      lotSize: f.quote.lotSize, tickSize: f.quote.tickSize, cfg,
    });
    const exitPolicyRr = rewardRiskAtExitPolicy(plan, f.profile, cfg.positionalRewardRiskBasis ?? "T1");
    exitPolicyNetRr = exitPolicyRr.value !== null ? exitPolicyRr.value : plan.netRewardRisk;
    const minNetRr = cfg.minimumNetRewardRiskByProfile?.[f.profile] ?? cfg.minimumNetRewardRisk;
    const rrLabel = exitPolicyRr.basis === "T1" ? "at target 1 (EXIT-02)" : exitPolicyRr.basis === "T2" ? "at target 2 (positional T2 basis)" : "at target 2 (trail/time exit: confirm historical R)";
    check("Net reward-to-risk after charges", exitPolicyNetRr >= minNetRr, `${exitPolicyNetRr.toFixed(2)} (min ${minNetRr}) ${rrLabel}`);
  }
  // Expected-return view: BUY and SELL evaluated independently - each side's best eligible strategy, its own plan, its
  // own historical outcomes. Information for ranking; it never changes the status, which stays with the gates above.
  const expectancyOf = (side: Side, strat: StrategyResult | null): SideExpectancy | null => {
    if (!strat || typeof f.quote.basisOffset !== "number" || !Number.isFinite(f.quote.basisOffset) || !f.entry.atr) return null;
    try {
      const p = buildTradePlan({ side, profile: f.profile, referencePrice: f.quote.futuresRef, basisOffset: f.quote.basisOffset, atr: f.entry.atr, structuralStopSpot: structuralStops.get(`${strat.id}:${side}`) ?? null, zonesSpot: f.zones, lotSize: f.quote.lotSize, tickSize: f.quote.tickSize, cfg });
      const ev = ctx.evidence ? ctx.evidence(strat.id, side, evidenceContext(strat)) : null;
      const hit = ctx.calendar ? eventAhead(ctx.calendar, f.underlying, ctx.now, HOLDING_HOURS[f.profile] ?? 72) : null;
      const exitTarget = f.profile === "POSITIONAL" ? p.targets[0].level : p.targets[1].level;
      return sideExpectancy({
        side, strategy: { id: strat.id, name: strat.name },
        plan: { referencePrice: p.referencePrice, stopLoss: p.stopLoss, target: exitTarget, riskPerLot: p.perLot.netLossAtStop, lotSize: f.quote.lotSize },
        evidence: ev, overnight: f.profile !== "INTRADAY", gap: ctx.gap ?? null,
        eventInWindow: hit ? `${hit.name} (${new Date(hit.t).toISOString().slice(0, 16).replace("T", " ")} UTC)` : null,
      });
    } catch { return null; }
  };
  const expectancy = { BUY: expectancyOf("BUY", buyStrategy), SELL: expectancyOf("SELL", sellStrategy) };
  const cf = candidate ? cfg.contextFilters?.[`${f.profile}:${candidate.side}`] : undefined;
  if (candidate && cf) {
    if (cf.noEventWithinHours !== null && ctx.calendar !== undefined) {
      const hit = eventAhead(ctx.calendar, f.underlying, ctx.now, cf.noEventWithinHours);
      check(EVENT_AHEAD_CHECK, !hit, hit ? `${hit.name} at ${new Date(hit.t).toISOString().slice(0, 16).replace("T", " ")} UTC - inside the first ${cf.noEventWithinHours}h of the holding window` : `no high / medium-impact event in the next ${cf.noEventWithinHours}h`);
    }
    if (cf.maxVixRise5dPct !== null && ctx.vixChange5d !== undefined) {
      const v = ctx.vixChange5d;
      check(VIX_CHECK, v === null ? null : v <= cf.maxVixRise5dPct, v === null ? "India VIX history unavailable" : `India VIX ${v >= 0 ? "+" : ""}${v.toFixed(1)}% over 5 sessions (max +${cf.maxVixRise5dPct}%)`);
    }
  }
  const mtf = cfg.marketTrendFilter;
  if (candidate && mtf?.enabled && ctx.marketTrend !== undefined && !(mtf.exemptFamilies ?? []).includes(families.get(candidate.strategy.id)!.family)) {
    const mt = ctx.marketTrend;
    const word = (d: number) => (d === 1 ? "up" : d === -1 ? "down" : "sideways");
    const against = mt ? mt.direction === (candidate.side === "BUY" ? -1 : 1) : null;
    check(MARKET_TREND_CHECK, against === null ? null : !against, mt
      ? mt.todayPct !== undefined ? `${mt.benchmark} ${word(mt.direction)} today (${mt.todayPct >= 0 ? "+" : ""}${mt.todayPct.toFixed(2)}%)${against ? ` - a ${candidate.side} goes against it` : ""}`
      : `${mt.benchmark} daily trend ${word(mt.direction)} (close ${mt.close.toFixed(0)}, EMA21 ${mt.ema21.toFixed(0)}, EMA50 ${mt.ema50.toFixed(0)})${against ? ` - a ${candidate.side} goes against it` : ""}`
      : `${mtf.benchmark} daily trend unavailable`);
  }

  let backtest: BacktestEvidence | null = null;
  let research = false;
  /** A paused style is still analysed (and research is paper tracked) but never READY. Replays simulate it regardless. */
  const todayGate = !ctx.researchReplay && ctx.todayCheck ? ctx.todayCheck : null;
  let todayResult: { ok: boolean; detail: string; live?: boolean } | null = null;
  const paused = !ctx.researchReplay && !todayGate && (cfg.pausedProfiles ?? []).includes(f.profile);
  /**
   * Research (automatic forward paper tracking): the configured focus combinations, plus every strategy whose lifecycle
   * earned a forward test (HISTORICAL_PASSED / PAPER_TESTING / VALIDATED - calculations/lifecycle.ts). Paper tracking is
   * never a recommendation: these setups stay WATCH.
   */
  const inFocus = (c: { side: Side; strategy: StrategyResult }, evidence?: BacktestEvidence | null) =>
    permissionFor(cfg, f.profile, c.strategy.id, c.side).paperTradingEnabled || (cfg.researchFocus ?? []).includes(`${f.profile}:${c.strategy.id}:${c.side}`) || evidence?.paperEligible === true;
  /** recommendationEnabled = false: never READY live (still paper tracked when paperTradingEnabled). */
  const notPermitted = (c: { side: Side; strategy: StrategyResult }) => !ctx.researchReplay && !permissionFor(cfg, f.profile, c.strategy.id, c.side).recommendationEnabled;
  if (candidate) {
    const c = candidate;
    if (c.score < cfg.watchScore) {
      why("SCORE_BELOW_WATCH", `${c.side}: score ${c.score.toFixed(1)} below the watch score ${cfg.watchScore}`);
      status = c.score >= cfg.emergingScore ? "EMERGING" : "NO_TRADE";
      if (status === "NO_TRADE") direction = "NEUTRAL";
    } else {
      status = "WATCH";
      const pending = [] as string[];
      if (c.score < cfg.readyScore) { why("SCORE_BELOW_READY", `${c.side}: score ${c.score.toFixed(1)} below ${cfg.readyScore}`); pending.push("score"); }
      const cutoff = entryCutoffPassed(f.profile, ctx.now, cfg);
      if (cutoff) { why("ENTRY_CUTOFF", `No new ${f.profile.toLowerCase()} entries from ${cutoff} IST - the fill would take the overnight gap; next session`); pending.push("cutoff"); }
      if (c.score - c.other < cfg.minimumDirectionScoreGap) { why("DIRECTION_GAP", `${c.side}: only ${(c.score - c.other).toFixed(1)} points ahead of ${c.side === "BUY" ? "SELL" : "BUY"} (needs ${cfg.minimumDirectionScoreGap})`); pending.push("gap"); }
      // Important checks a candidate fails = AVOID (with the reason), whatever its score.
      const avoidChecks: Array<[string, ReasonCode]> = [["Liquidity (bid/ask spread)", "LOW_LIQUIDITY"], ["Net reward-to-risk after charges", "POOR_RISK_REWARD"], ["No high-impact event in the window", "EVENT_RISK"], ["Expiry rules", "EXPIRY_RISK"], ["Risk kill switch off", "RISK_KILL_SWITCH"], [CONTRACT_HORIZON_CHECK, "EXPIRY_UNSUITABLE"], [MARKET_TREND_CHECK, "AGAINST_MARKET_TREND"], [EVENT_AHEAD_CHECK, "EVENT_IN_HOLDING_WINDOW"], [VIX_CHECK, "VIX_RISING"]];
      let avoid = false;
      for (const [n, code] of avoidChecks) { const k = byName(n); if (k?.passed === false) { avoid = true; why(code, `${n}: ${k.detail}`); } }
      if (avoid) status = "AVOID";
      else if (coverageCap === "EMERGING") { status = "EMERGING"; why("LOW_DATA_COVERAGE", `Data coverage ${coverage}% caps status at EMERGING (needs 90% for READY)`); }
      else if (pending.length === 0) {
        // Technically ready - the strategy's historical validation decides (spec §8: a strong setup on a failed
        // configuration must not be READY).
        if (coverageCap === "WATCH") { status = "WATCH"; why("LOW_DATA_COVERAGE", `Data coverage ${coverage}% caps status at WATCH (needs 90% for READY)`); }
        else {
          backtest = ctx.evidence ? ctx.evidence(c.strategy.id, c.side, evidenceContext(c.strategy)) : null;
          if (todayGate) {
            // Owner decision, reconfirmed 2026-12-15 after seeing the test (intraday lost ~Rs 650 a trade under this rule on
            // 9,026 past trades): past results (paused styles, permissions, evidence) don't hold a setup; today's does.
            todayResult = todayGate(c.strategy.id, c.side);
            research = !todayResult.ok && inFocus(c, backtest);
            status = todayResult.ok ? "READY" : "WATCH";
            if (todayResult.live) why("ALL_CHECKS_PASSED", todayResult.detail);
            else why(todayResult.ok ? "TODAY_IN_PROFIT" : "TODAY_NOT_IN_PROFIT", `Today: ${todayResult.detail}`);
          }
          else if (!paused && notPermitted(c)) { status = "WATCH"; research = inFocus(c, backtest); why("STRATEGY_NOT_PERMITTED", `${c.strategy.id} ${c.side} (${f.profile.toLowerCase()}) is not enabled for recommendations - research / investigation only`); }
          else if (paused) { status = "WATCH"; research = true; why("PROFILE_PAUSED", `${f.profile.toLowerCase()} suggestions are paused - this style lost money in past testing; paper tracked only`); }
          else if (!backtest && ctx.researchReplay) { status = "READY"; why("RESEARCH_REPLAY_ONLY", "Unvalidated candidate included for historical research; never an actionable live signal"); }
          else if (!backtest && !cfg.evidenceGate?.enabled) { status = "READY"; why("ALL_CHECKS_PASSED", "All technical and risk checks passed"); }
          else if (!backtest) { status = "WATCH"; research = inFocus(c); why("INSUFFICIENT_VALIDATION", "No validation record is available; strategy lifecycle is not VALIDATED"); }
          else {
            check("Historical validation", backtest.passed, backtest.detail);
            if (backtest.passed && backtest.verdict === "VALIDATED") { status = "READY"; why("VALIDATED", backtest.detail); }
            else if (backtest.verdict === "FAILED") { status = "AVOID"; why("NEGATIVE_HISTORICAL_EXPECTANCY", backtest.detail); }
            else { status = "WATCH"; research = inFocus(c, backtest); why("INSUFFICIENT_VALIDATION", backtest.detail); }
          }
        }
      }
      else if (coverageCap === "WATCH") { why("LOW_DATA_COVERAGE", `Data coverage ${coverage}% caps status at WATCH (needs 90% for READY)`); }
    }
  }
  /** The candidate's validation record (any status) - shown in the drawer; only READY uses it as the gate. */
  const candidateEvidence: BacktestEvidence | null = backtest ?? (candidate && ctx.evidence ? ctx.evidence(candidate.strategy.id, candidate.side, evidenceContext(candidate.strategy)) : null);
  // V2.3 central validation engine: the futures lifecycle rests on spot-proxy replays, so it maps to PRELIMINARY at most;
  // under VALIDATION_GATE=ENFORCE a READY without an actionable status is held at WATCH (research replays excepted).
  const centralValidation = candidate && !ctx.researchReplay
    ? futuresValidation({ strategyId: candidate.strategy.id, version: candidate.strategy.version ?? 1, lifecycle: candidateEvidence?.lifecycle ?? null, verdict: candidateEvidence?.verdict ?? null, passed: candidateEvidence?.passed ?? false, trades: candidateEvidence?.trades ?? null, finishedAt: candidateEvidence?.testedAt ? Date.parse(candidateEvidence.testedAt) : null, now: ctx.now })
    : null;
  const centralHold = centralValidation ? validationHold(centralValidation) : null;
  if (centralHold && status === "READY") { status = "WATCH"; research = true; why("STRATEGY_NOT_VALIDATED", centralHold); }
  const side: Side | null = status === "READY" && candidate ? candidate.side : null;
  const strategy = side ? candidate!.strategy : null;
  // Backward-compatible status for existing consumers (predictions log, paper trading, older UI).
  const legacyStatus: OpportunityStatus = status === "READY" ? "READY" : status === "WATCH" ? "WATCH" : status === "AVOID" || status === "DATA_UNAVAILABLE" ? "REJECTED" : "EMERGING";
  /** Spec: "what needs to happen before READY" - the candidate strategy's own conditions plus every gate, in order. */
  function readinessOf(): Readiness {
    const items: ReadinessItem[] = [];
    const add = (key: string, label: string, group: ReadinessItem["group"], passed: boolean | null, detail: string) => items.push({ key, label, group, passed, detail });
    const dataFailed = dataChecks.map(([n]) => byName(n)).filter((c) => c?.passed === false);
    add("data", "Market data fresh and complete", "DATA", dataFailed.length === 0 && coverage >= policy.minimumCoverage, dataFailed.length ? dataFailed.map((c) => c!.detail).join("; ") : `${coverage} of 100 score points measurable`);
    // Whose conditions to show: the candidate's, else the closest strategy (most required conditions met) on the
    // leaning side - or on either side when the bias is neutral (no tie-break toward BUY).
    const pool = results.filter((r) => (direction === "NEUTRAL" ? (bias.bias === "NEUTRAL" ? true : r.side === (bias.difference > 0 ? "BUY" : "SELL")) : r.side === direction));
    const metCount = (r: StrategyResult) => r.conditions.filter((c) => c.required && c.passed).length;
    const shown = candidate?.strategy ?? [...pool].sort((a, b) => metCount(b) - metCount(a) || (b.side === "BUY" ? buy.score : sell.score) - (a.side === "BUY" ? buy.score : sell.score))[0] ?? null;
    const lean: Side = shown?.side ?? (bias.difference >= 0 ? "BUY" : "SELL");
    for (const c of shown?.conditions ?? []) {
      if (c.required) add(`cond:${c.name}`, c.name, "STRATEGY", c.passed === null && c.allowedWhenUnavailable ? null : c.passed, c.detail);
      else items.push({ key: `opt:${c.name}`, label: `${c.name} (optional)`, group: "STRATEGY", passed: c.passed, detail: c.detail, mandatory: false });
    }
    const sideScore = lean === "BUY" ? buy.score : sell.score;
    const otherScore = lean === "BUY" ? sell.score : buy.score;
    add("score", `${lean} score at least ${cfg.readyScore}`, "SCORE", sideScore >= cfg.readyScore, `${sideScore.toFixed(1)} / 100 (watch ${cfg.watchScore})`);
    add("gap", `${cfg.minimumDirectionScoreGap}+ points ahead of ${lean === "BUY" ? "SELL" : "BUY"}`, "SCORE", sideScore - otherScore >= cfg.minimumDirectionScoreGap, `${(sideScore - otherScore).toFixed(1)} points ahead`);
    const contract = byName("Valid contract (lot size, tick size)");
    if (contract) add("contract", contract.check, "CONTRACT", contract.passed, contract.detail);
    for (const [n, key] of [["Liquidity (bid/ask spread)", "liquidity"], ["Net reward-to-risk after charges", "rr"], ["No high-impact event in the window", "event"], ["Expiry rules", "expiry"], ["Risk kill switch off", "killSwitch"], [MARKET_TREND_CHECK, "marketTrend"], [EVENT_AHEAD_CHECK, "eventAhead"], [VIX_CHECK, "vix"]] as const) {
      const c = byName(n);
      if (c) add(key, n, "RISK", c.passed, c.detail);
    }
    if (!byName("Net reward-to-risk after charges")) add("rr", "Valid entry, stop-loss and targets", "RISK", null, plan ? "plan built" : "no trade plan - no candidate strategy, or ATR / basis missing");
    if (paused) add("paused", "Trading style not paused", "RISK", false, `${f.profile.toLowerCase()} suggestions are paused - this style lost money in past testing`);
    const ev = candidateEvidence;
    if (todayResult && !todayResult.live) add("today", "In profit today after charges", "VALIDATION", todayResult.ok, todayResult.detail);
    else if (ev) add("validation", "Strategy historically validated", "VALIDATION", ev.passed, ev.detail);
    const failing = items.find((i) => i.passed === false);
    const nextStep = status === "READY" ? null
      : status === "AVOID" ? `Avoid: ${codes.find((c) => !["SCORE_BELOW_READY", "DIRECTION_GAP", "SCORE_BELOW_WATCH"].includes(c.code))?.message ?? failing?.detail ?? "a mandatory check failed"}`
      : failing ? `Waiting for: ${failing.label} (${failing.detail})` : codes[0]?.message ?? null;
    return recountReadiness({ items, passed: 0, total: 0, nextStep, strategyId: shown?.id ?? null });
  }

  /** Rule-based risk level - stop distance and flags, not a forecast. */
  function riskLevelOf(): RiskLevel {
    const reasons: string[] = [];
    let level: RiskLevel["level"] = "LOW";
    const bump = (to: RiskLevel["level"], why: string) => { reasons.push(why); if (to === "HIGH" || (to === "MODERATE" && level === "LOW")) level = to; };
    const stopPct = plan ? (Math.abs(plan.referencePrice - plan.stopLoss) / plan.referencePrice) * 100 : null;
    if (stopPct !== null && stopPct >= cfg.riskLevel.highStopPct) bump("HIGH", `stop ${stopPct.toFixed(2)}% away`);
    else if (stopPct !== null && stopPct >= cfg.riskLevel.moderateStopPct) bump("MODERATE", `stop ${stopPct.toFixed(2)}% away`);
    if (f.volatilityRegime === "HIGH_VOLATILITY" || f.volatilityRegime === "VOLATILITY_EXPANSION") bump("HIGH", `volatility ${f.volatilityRegime.toLowerCase().replace(/_/g, " ")}`);
    if (f.event.blockingEvent) bump("HIGH", `event: ${f.event.blockingEvent}`);
    if (ctx.tradingDaysToExpiry !== null && ctx.tradingDaysToExpiry <= 2) bump("HIGH", `${ctx.tradingDaysToExpiry} trading days to expiry`);
    if (f.quote.spreadPct !== null && f.quote.spreadPct > cfg.maxSpreadPercent / 2) bump("MODERATE", `spread ${f.quote.spreadPct.toFixed(3)}%`);
    if (f.profile !== "INTRADAY") bump("MODERATE", "held overnight - gap risk");
    return { level, reasons };
  }

  /** Never an empty "Engine" cell: what the strategy layer concluded. */
  function engineLabelOf(): string {
    if (status === "DATA_UNAVAILABLE") return "Strategy not evaluated (data unavailable)";
    if (!catalog.length) return "Strategy disabled (none enabled for this profile)";
    if (!candidate) return results.some((r) => r.eligible) ? "Conflicting strategies" : "No eligible strategy";
    if (candidateEvidence && candidateEvidence.verdict === "FAILED") return `${candidate.strategy.id} · historical validation failed`;
    if (candidateEvidence && !candidateEvidence.passed) return `${candidate.strategy.id} · validation ${String(candidateEvidence.verdict ?? "pending").toLowerCase().replace(/_/g, " ")}`;
    if (!ctx.evidence && status !== "READY") return `${candidate.strategy.id} · strategy evaluation pending`;
    return `${candidate.strategy.id} ${candidate.strategy.name}`;
  }

  const plugin = candidate ? families.get(candidate.strategy.id)! : null;
  const entryMs = TIMEFRAME_MS[PROFILE_TIMEFRAMES[f.profile].entry];
  const chosen = candidate ? (candidate.side === "BUY" ? buy : sell) : null;
  const lastBar = f.entryBars[f.entryBars.length - 1];

  return {
    predictionId: `${f.underlying}:${f.profile}:${ctx.now}`,
    instrument: f.underlying,
    segment: f.segment,
    sector: f.sector?.name ?? null,
    expectancy,
    intelligence: marketIntelligence({
      segment: f.segment, buyScore: buy.score, sellScore: sell.score,
      evidence: candidate && candidateEvidence ? { side: candidate.side, verdict: candidateEvidence.verdict ?? null, profitFactor: candidateEvidence.profitFactor ?? null, trades: candidateEvidence.trades ?? null } : null,
      oi: { daily: f.oi.daily, oiChangePct: f.oi.oiChangePct }, marketTrend: ctx.marketTrend, sector: f.sector,
      options: ctx.options, vix: ctx.vix, regime: ctx.regime,
    }),
    contract: f.quote.tradingSymbol,
    instrumentKey: f.quote.instrumentKey,
    expiry: f.quote.expiry,
    signal: side === "BUY" ? FuturesSignal.BUY : side === "SELL" ? FuturesSignal.SELL : FuturesSignal.NO_TRADE,
    positionDirection: side === "BUY" ? "LONG" : side === "SELL" ? "SHORT" : null,
    strategyId: side ? strategy!.id : null,
    strategyName: side ? strategy!.name : null,
    strategyVersion: side ? strategy!.version : null,
    profile: f.profile,
    status: legacyStatus,
    researchOnly: false,
    validation: "NOT_VALIDATED",
    backtest,
    referencePrice: f.quote.futuresRef,
    spotPrice: f.quote.spot,
    changePct: f.oi.futuresChangePct,
    marketView: marketView(f, buy.score, sell.score, biasCfg),
    entryRange: plan ? plan.entryRange : { minimum: null, maximum: null },
    stopLoss: plan ? plan.stopLoss : null,
    stopSource: plan ? plan.stopSource : null,
    targets: plan ? plan.targets : [],
    trailingStop: plan ? { activationAtR: plan.trailing.activationAtR, breakEvenAtR: plan.trailing.breakEvenAtR, atrMultiplier: plan.trailing.atrMultiplier } : null,
    lotSize: f.quote.lotSize,
    eligibleLots: null,
    personalBlock: null,
    requiredMargin: null,
    plannedRisk: plan ? plan.perLot.plannedRisk : null,
    stressedLoss: plan ? plan.perLot.stressedLoss : null,
    netRewardRisk: plan ? Math.round((exitPolicyNetRr ?? plan.netRewardRisk) * 100) / 100 : null,
    scenarioPerLot: plan ? { netProfitAtTarget1: plan.perLot.netProfitAtTarget1, netProfitAtTarget2: plan.perLot.netProfitAtTarget2, netProfitAtTarget3: plan.perLot.netProfitAtTarget3, netLossAtStop: plan.perLot.netLossAtStop } : null,
    rewardRiskByTarget: plan ? plan.rewardRiskByTarget : null,
    profitability: plan ? profitabilityOf(plan, candidate!.side, f.quote.lotSize, cfg.slippageBpsEstimate) : null,
    referenceLevels: referenceLevelsOf(f, cfg, plan ? null : direction === "BUY" || direction === "SELL" ? direction : bias.bias === "NEUTRAL" ? null : bias.difference > 0 ? "BUY" : "SELL"),
    readiness: readinessOf(),
    timeframes: (["entry", "confirmation", "primary"] as const).map((role) => {
      const t = f.trend[role];
      const lean: Side = direction === "SELL" ? "SELL" : direction === "BUY" ? "BUY" : bias.difference >= 0 ? "BUY" : "SELL";
      return { role, timeframe: PROFILE_TIMEFRAMES[f.profile][role], direction: t.available ? t.direction : 0, strength: timeframeTrendScore(t, lean), adx: t.adx === null ? null : Math.round(t.adx * 10) / 10 };
    }),
    riskLevel: riskLevelOf(),
    intel: {
      stopDistancePct: plan ? Math.round((Math.abs(plan.referencePrice - plan.stopLoss) / plan.referencePrice) * 10_000) / 100 : null,
      atrPct: f.entry.atr && f.entry.close ? Math.round((f.entry.atr / f.entry.close) * 10_000) / 100 : null,
      spreadPct: f.quote.spreadPct, basis: f.quote.basisOffset, fairValueDeviationPct: f.quote.fairValueDeviationPct,
      futuresChangePct: f.oi.futuresChangePct, oiChangePct: f.oi.oiChangePct, relativeVolume: f.entry.rvol,
    },
    expectedNetPnL: null,
    expectedReturnPct: null,
    technicalScore: {
      buy: Math.round(buy.score * 10) / 10, sell: Math.round(sell.score * 10) / 10,
      buyMax: policy.missingComponents === "RENORMALIZE" ? 100 : buy.maxAchievable, sellMax: policy.missingComponents === "RENORMALIZE" ? 100 : sell.maxAchievable,
      coverage,
    },
    probabilities: { bullish: null, bearish: null, neutral: null, targetBeforeStop: null },
    forecastPrice: { lower: null, median: null, upper: null },
    marketRegime: { directional: f.directionalRegime, volatility: f.volatilityRegime },
    oiClassification: f.oi.daily,
    supportingFactors: chosen ? chosen.supporting : [],
    contradictoryFactors: chosen ? chosen.contradictory : [],
    missingFactors: chosen ? chosen.missing : buy.missing,
    riskChecks: checks,
    rejectionReasons: side ? [] : reasons,
    classification: {
      direction, status, reasonCodes: [...new Set(codes.map((c) => c.code))], reasons: codes,
      candidateStrategyId: candidate?.strategy.id ?? null, setupScore: Math.round((candidate ? candidate.score : Math.max(buy.score, sell.score)) * 10) / 10,
      scoringPolicy: policy.version,
      research,
      bias,
      engineLabel: engineLabelOf(),
    },
    validationEvidence: candidateEvidence,
    ...(centralValidation && validationLabel(centralValidation) ? { centralValidation: validationLabel(centralValidation)! } : {}),
    strategies: results,
    scores: { buy, sell },
    forecastHorizon: plugin ? plugin.holdingPeriod[f.profile] : PROFILE_TIMEFRAMES[f.profile].entry,
    expectedHoldingDuration: plugin ? plugin.holdingPeriod[f.profile] : "—",
    predictionTimestamp: new Date(ctx.now).toISOString(),
    validUntil: new Date(ctx.now + entryMs).toISOString(),
    modelVersion: MODEL_VERSION,
    dataFreshness: { quoteFresh: f.quote.fresh, entryBarTime: lastBar ? new Date(lastBar.time).toISOString() : null },
  };
}

/**
 * Spec §13: readiness check states. Data, contract, risk, session and validation checks are mandatory blockers when
 * they fail; strategy conditions, the score / gap and stability confirmations are PENDING (what must still happen).
 * A condition whose data doesn't exist for this instrument (index volume) is NOT_APPLICABLE; an unknown one UNAVAILABLE.
 */
export function recountReadiness(r: Readiness): Readiness {
  const items = r.items.map((i) => {
    const pendingGroup = i.group === "STRATEGY" || i.group === "SCORE" || i.group === "STABILITY";
    const state: NonNullable<ReadinessItem["state"]> = i.state === "NOT_APPLICABLE" ? "NOT_APPLICABLE"
      : i.passed === true ? "PASSED" : i.passed === false ? (pendingGroup ? "PENDING" : "FAILED") : i.group === "STRATEGY" ? "NOT_APPLICABLE" : "UNAVAILABLE";
    return { ...i, state, mandatory: i.mandatory ?? true };
  });
  const applicable = items.filter((i) => i.state !== "NOT_APPLICABLE" && i.mandatory);
  const optional = items.filter((i) => i.state !== "NOT_APPLICABLE" && !i.mandatory);
  return {
    ...r, items, passed: applicable.filter((i) => i.state === "PASSED").length, total: applicable.length,
    mandatoryPassed: applicable.filter((i) => i.state === "PASSED").length, mandatoryTotal: applicable.length,
    optionalPassed: optional.filter((i) => i.state === "PASSED").length, optionalTotal: optional.length,
    blockers: items.filter((i) => i.state === "FAILED" && i.mandatory).map((i) => `${i.label}: ${i.detail}`),
    pending: items.filter((i) => i.state === "PENDING").map((i) => `${i.label}: ${i.detail}`),
  };
}

/** Spec §16: money per target after charges, risk at the reference and the least favourable valid entry. */
export function profitabilityOf(plan: TradePlan, side: Side, lotSize: number, slippageBps: number): Profitability {
  const entry = plan.referencePrice;
  const worst = side === "BUY" ? plan.entryRange.maximum : plan.entryRange.minimum;
  const nets = [plan.perLot.netProfitAtTarget1, plan.perLot.netProfitAtTarget2, plan.perLot.netProfitAtTarget3];
  const round2 = (x: number) => Math.round(x * 100) / 100;
  const grossLossAtStop = Math.abs(entry - plan.stopLoss) * lotSize;
  return {
    referenceEntry: entry, worstEntry: worst,
    targets: plan.targets.map((t, k) => { const gross = Math.abs(t.level - entry) * lotSize; return { target: k + 1, level: t.level, grossProfit: round2(gross), charges: round2(gross - nets[k]), netProfit: round2(nets[k]), netRewardRisk: plan.rewardRiskByTarget[k] }; }),
    grossLossAtStop: round2(grossLossAtStop), chargesAtStop: round2(plan.perLot.chargesAtStop), netLossAtStop: round2(plan.perLot.netLossAtStop),
    netLossAtStopWorstEntry: round2(Math.abs(worst - plan.stopLoss) * lotSize + plan.perLot.chargesAtStop),
    riskPerUnit: round2(Math.abs(entry - plan.stopLoss)), riskPerLot: round2(grossLossAtStop),
    slippageEstimate: round2((entry + plan.stopLoss) * (slippageBps / 10_000) * lotSize), slippageBps,
    note: "Calculated at the reference entry (zone midpoint); risk also shown at the least favourable valid entry. Charges are estimates from the configured schedule; slippage is shown separately and not deducted twice. A stop-loss is not a guaranteed maximum loss - gaps, slippage and liquidity can make losses larger.",
  };
}

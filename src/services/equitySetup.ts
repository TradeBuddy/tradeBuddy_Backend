import type { RadarStatus } from "./radarOutput.js";
import { DEFAULT_MAX_POSITION_PERCENT, MAX_CHARGES_TO_RISK, RS_LEADER_FROM, RS_WEAK_BELOW, type GapAndGo, type TrendTemplate } from "./swingRules.js";

/**
 * Radar spec §4 cash-equity setups: CASH-EQUITY LONG when a stock's setup
 * is strong but no option structure passes (illiquid/expensive options),
 * and CASH-EQUITY SHORT only as a restricted note - in India a cash short
 * must be squared off intraday (delivery shorts need SLB), so it is never
 * auto-recommended as a swing idea. Pure function; strategy.service feeds it.
 */

export interface EquitySetupInput {
  symbol: string;
  isIndex: boolean;
  /** Market-state label from marketState.service (e.g. STRONG_BULL, BEAR, RANGE). */
  state: string;
  blocked: boolean;
  spot: number;
  bid: number | null;
  ask: number | null;
  support: number | null;
  resistance: number | null;
  /** 14-day ATR as % of spot. */
  atrPercent: number | null;
  dataQualityScore: number;
  readyDataQuality: number;
  highEvent: string | null;
  minRiskReward: number;
  /** Per-trade loss budget (₹) - already reduced to capital x max-risk % by the caller when capital is known. */
  riskBudget: number;
  accountCapital: number | null;
  /** Swing rules (swingRules.ts) - each optional; unknown never blocks on its own. */
  trendTemplate?: TrendTemplate | null;
  /** The benchmark (Nifty) closed above its 200-day average. */
  marketAbove200?: boolean | null;
  /** 63-day return minus Nifty's, percentage points. */
  relativeStrength?: number | null;
  /** Round-trip delivery charges (₹) for `shares` bought at `entry` - payoff.service's cash-equity rates. */
  chargesFor?: ((entry: number, shares: number) => number) | null;
  /** Largest share of accountCapital one position may use, % (default DEFAULT_MAX_POSITION_PERCENT). */
  maxPositionPercent?: number | null;
  /** The latest session was a gap & go (swingRules.detectGapAndGo). */
  gapAndGo?: GapAndGo | null;
}

/** One rule the setup was checked against, for display: true passed, false failed, null unknown. */
export interface EquitySetupCheck {
  rule: string;
  ok: boolean | null;
  detail: string;
}

export interface EquitySetupDto {
  strategy: "CASH_EQUITY_LONG" | "CASH_EQUITY_SHORT";
  status: RadarStatus;
  reason: string;
  entryTrigger: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  target1: number | null;
  target2: number | null;
  riskPerShare: number | null;
  riskReward: number | null;
  shares: number;
  capitalRequired: number | null;
  maxLoss: number | null;
  invalidation: string | null;
  keyRisks: string[];
  /** 63-day return minus Nifty's (pp); null when unknown. */
  relativeStrength?: number | null;
  /** Round-trip delivery charges for the sized position (₹). */
  estimatedCharges?: number | null;
  /** The swing rules this setup was checked against. */
  checks?: EquitySetupCheck[];
  /** Set when the latest session was a gap & go - Market Lab's only setup positive out of sample. */
  gapAndGo?: GapAndGo | null;
}

const BULLISH = new Set(["STRONG_BULL", "BULL"]);
const BEARISH = new Set(["STRONG_BEAR", "BEAR"]);
/** Beyond this bid/ask width (as a fraction of mid) a cash position's round trip eats the edge. */
const MAX_SPREAD = 0.003;
const round2 = (value: number) => Math.round(value * 100) / 100;
/** Target 1's gain must be at least this multiple of the round-trip delivery charges, or the trade works for the broker. */
export const MIN_TARGET_TO_CHARGES = 3;

function swingChecks(input: EquitySetupInput): EquitySetupCheck[] {
  const template = input.trendTemplate ?? null;
  const rs = input.relativeStrength ?? null;
  const market = input.marketAbove200 ?? null;
  return [
    {
      rule: "Market filter",
      ok: market,
      detail: market === null ? "Nifty's 200-day average is unavailable" : market ? "Nifty is above its 200-day average" : "Nifty is below its 200-day average",
    },
    {
      rule: "Uptrend structure",
      ok: template?.ok ?? null,
      detail: template?.ok === null || !template ? "Not enough daily history (needs ~200 sessions)" : template.ok ? "Close > 200-day, 50-day > 200-day, 20-day EMA > 50-day" : template.failed.join("; "),
    },
    {
      rule: "Strength vs Nifty (3 months)",
      ok: rs === null ? null : rs >= RS_WEAK_BELOW,
      detail: rs === null ? "Unavailable" : `${rs >= 0 ? "+" : ""}${rs} pp vs Nifty${rs >= RS_LEADER_FROM ? " - a leader" : rs < RS_WEAK_BELOW ? " - weaker than the market" : ""}`,
    },
    ...(input.gapAndGo
      ? [{ rule: "Gap & go", ok: true, detail: `Gapped up ${input.gapAndGo.gapPercent}% on ${input.gapAndGo.volumeMultiple}x average volume and held it - exit on a close under the 20-day EMA` }]
      : []),
  ];
}

function empty(strategy: EquitySetupDto["strategy"], status: RadarStatus, reason: string): EquitySetupDto {
  return { strategy, status, reason, entryTrigger: null, entryPrice: null, stopLoss: null, target1: null, target2: null, riskPerShare: null, riskReward: null, shares: 0, capitalRequired: null, maxLoss: null, invalidation: null, keyRisks: [] };
}

/** Null when a cash setup doesn't apply at all (index, or no directional state). */
export function evaluateEquitySetup(input: EquitySetupInput): EquitySetupDto | null {
  if (input.isIndex || input.blocked) return null;

  if (BEARISH.has(input.state)) {
    return empty(
      "CASH_EQUITY_SHORT",
      "RESTRICTED_STRATEGY",
      "Cash-equity shorts in India must be squared off the same day (delivery shorts need SLB) - not auto-recommended. A defined-risk bear put spread is the swing alternative when its options are liquid."
    );
  }
  if (!BULLISH.has(input.state)) return null;

  const atr = input.atrPercent !== null && input.atrPercent > 0 ? (input.atrPercent / 100) * input.spot : null;
  if (!atr || !(input.spot > 0)) return empty("CASH_EQUITY_LONG", "DATA_INVALID", "ATR unavailable - a stop can't be logically defined without it.");
  if (input.dataQualityScore < input.readyDataQuality) return empty("CASH_EQUITY_LONG", "DATA_INVALID", `Data quality ${Math.round(input.dataQualityScore * 100)}% is below the bar for an actionable setup.`);

  if (input.bid && input.ask && input.ask > input.bid) {
    const mid = (input.bid + input.ask) / 2;
    const width = (input.ask - input.bid) / mid;
    if (width > MAX_SPREAD) return empty("CASH_EQUITY_LONG", "NO_TRADE", `Bid/ask spread ${round2(width * 100)}% is too wide for a cash entry.`);
  }

  if (input.trendTemplate?.belowLongTerm) {
    return {
      ...empty("CASH_EQUITY_LONG", "NO_TRADE", `${input.symbol} closed below its 200-day average - the long-term trend is down. Swing longs are taken only in established uptrends.`),
      relativeStrength: input.relativeStrength ?? null,
      checks: swingChecks(input),
    };
  }
  // The worst cell of Market Lab's results in both periods (large caps -2.7% / -3.0% a trade): a falling market and a
  // stock lagging it. Not a wait - no swing long at all.
  if (input.marketAbove200 === false && input.relativeStrength !== null && input.relativeStrength !== undefined && input.relativeStrength < RS_WEAK_BELOW) {
    return {
      ...empty("CASH_EQUITY_LONG", "NO_TRADE", `Nifty is below its 200-day average and ${input.symbol} is weaker than Nifty over 3 months (${input.relativeStrength} pp) - the combination that lost most often in backtests. No swing long.`),
      relativeStrength: input.relativeStrength,
      checks: swingChecks(input),
    };
  }

  const entry = input.ask && input.ask > 0 ? input.ask : input.spot;
  // Structural stop just under support when support is within 2 ATR; otherwise a 1.5 ATR volatility stop.
  const structural = input.support !== null && input.support < entry && entry - input.support <= 2 * atr ? input.support - 0.25 * atr : null;
  const stop = round2(structural ?? entry - 1.5 * atr);
  const riskPerShare = round2(entry - stop);
  if (!(riskPerShare >= 0.5 * atr)) return empty("CASH_EQUITY_LONG", "NO_TRADE", "Stop would sit inside normal daily noise (< 0.5 ATR) - no logical stop.");

  // Target 1 at resistance when it's a real distance away, else 2 ATR; Target 2 one ATR beyond.
  const target1 = round2(input.resistance !== null && input.resistance > entry + atr ? input.resistance : entry + 2 * atr);
  const target2 = round2(Math.max(target1 + atr, entry + 3 * atr));
  const riskReward = round2((target1 - entry) / riskPerShare);
  if (riskReward < input.minRiskReward) {
    return { ...empty("CASH_EQUITY_LONG", "NO_TRADE", `Reward:risk ${riskReward} to Target 1 is below the ${input.minRiskReward} minimum.`), entryPrice: round2(entry), stopLoss: stop, target1, riskPerShare, riskReward };
  }

  const byRisk = input.riskBudget > 0 ? Math.floor(input.riskBudget / riskPerShare) : 0;
  // One stock never takes more than maxPositionPercent of capital - a single gap can't sink the account.
  const maxPositionPercent = input.maxPositionPercent && input.maxPositionPercent > 0 ? Math.min(input.maxPositionPercent, 100) : DEFAULT_MAX_POSITION_PERCENT;
  const byCapital = input.accountCapital && input.accountCapital > 0 ? Math.floor((input.accountCapital * maxPositionPercent) / 100 / entry) : Infinity;
  const shares = Math.max(0, Math.min(byRisk, byCapital));
  if (shares === 0) {
    return byCapital === 0
      ? empty("CASH_EQUITY_LONG", "NO_TRADE", `One share at ₹${round2(entry)} is more than ${maxPositionPercent}% of your capital - no position size within the per-stock limit.`)
      : empty("CASH_EQUITY_LONG", "NO_TRADE", `Risk budget ₹${Math.round(input.riskBudget)} can't cover one share at ₹${riskPerShare} risk - no safe position size.`);
  }

  // Delivery round trips cost ~0.3% (STT both sides, stamp duty, DP): the target has to pay for them several times over.
  const charges = input.chargesFor ? round2(input.chargesFor(entry, shares)) : null;
  if (charges !== null && (target1 - entry) * shares < MIN_TARGET_TO_CHARGES * charges) {
    return {
      ...empty("CASH_EQUITY_LONG", "NO_TRADE", `Target 1 would earn ₹${Math.round((target1 - entry) * shares)} on ${shares} shares - less than ${MIN_TARGET_TO_CHARGES}x the ₹${Math.round(charges)} delivery charges.`),
      entryPrice: round2(entry), stopLoss: stop, target1, riskPerShare, riskReward, estimatedCharges: charges,
    };
  }
  // Charges are paid win or lose: above ~20% of the loss to the stop, the stop is too tight for a delivery trade.
  if (charges !== null && charges > MAX_CHARGES_TO_RISK * riskPerShare * shares) {
    return {
      ...empty("CASH_EQUITY_LONG", "NO_TRADE", `The stop is only ₹${riskPerShare} (${round2((riskPerShare / entry) * 100)}%) away - delivery charges of ₹${Math.round(charges)} would be ${Math.round((charges / (riskPerShare * shares)) * 100)}% of the risk (limit ${MAX_CHARGES_TO_RISK * 100}%). Too tight for a swing trade.`),
      entryPrice: round2(entry), stopLoss: stop, target1, riskPerShare, riskReward, estimatedCharges: charges,
    };
  }
  const checks = swingChecks(input);
  const marketDown = input.marketAbove200 === false;
  const weak = input.relativeStrength !== null && input.relativeStrength !== undefined && input.relativeStrength < RS_WEAK_BELOW;
  const unconfirmed = input.trendTemplate?.ok === false;

  // An extended entry (more than 2 ATR above support) waits for a pullback instead of chasing.
  const extended = input.support !== null && entry - input.support > 2 * atr;
  const pullbackTo = input.support !== null ? round2(input.support + atr) : null;
  // Market Lab rules: no new swing longs while Nifty is under its 200-day average; READY needs a confirmed uptrend
  // structure and at least market-level strength (weaker-than-Nifty stocks were the worst bucket out of sample).
  const status: RadarStatus = input.highEvent || marketDown
    ? "WATCHLIST"
    : extended || unconfirmed || weak
      ? "WAIT_FOR_TRIGGER"
      : input.state === "STRONG_BULL"
        ? "READY"
        : "WAIT_FOR_TRIGGER";
  const entryTrigger =
    status === "READY"
      ? `Conditions met - buy at or below ₹${round2(entry)}; skip if it opens above ₹${round2(entry + 0.5 * atr)}.`
      : input.highEvent
        ? `WAIT - ${input.highEvent} is scheduled; re-evaluate after it.`
        : marketDown
          ? "WAIT - Nifty is below its 200-day average; new swing longs resume once it closes back above."
          : extended && pullbackTo !== null
            ? `WAIT - price is extended; enter on a pullback toward ₹${pullbackTo} that holds.`
            : unconfirmed
              ? `WAIT - uptrend not confirmed yet: ${input.trendTemplate!.failed.join("; ")}.`
              : weak
                ? `WAIT - weaker than Nifty over 3 months (${input.relativeStrength} pp); swing longs favour stocks at least as strong as the market.`
                : `WAIT - trend is bullish but not strong; enter on a close above ₹${round2(Math.max(entry, input.resistance ?? entry))} with volume.`;

  return {
    strategy: "CASH_EQUITY_LONG",
    status,
    reason: `${input.symbol} is ${input.state.replace(/_/g, " ").toLowerCase()} and no option structure passed every check - a cash position expresses the view with a defined stop.`,
    entryTrigger,
    entryPrice: round2(entry),
    stopLoss: stop,
    target1,
    target2,
    riskPerShare,
    riskReward,
    shares,
    capitalRequired: Math.round(shares * entry),
    maxLoss: Math.round(shares * riskPerShare),
    invalidation: `A daily close below ₹${stop}${structural !== null ? " (support broken)" : ""}.`,
    keyRisks: [
      "A gap down through the stop fills worse than the stop price - loss can exceed the stated maximum.",
      "Stop and targets are ATR/structure-based estimates, not predictions.",
      ...(charges !== null ? [`Delivery charges ≈ ₹${Math.round(charges)} for the round trip (STT both sides, stamp duty, DP) - included before calling the target worthwhile.`] : []),
      ...(input.highEvent ? [`Scheduled event: ${input.highEvent}.`] : []),
      ...(input.accountCapital && input.accountCapital > 0 ? [`Position capped at ${maxPositionPercent}% of capital - spread swing longs across several stocks.`] : []),
    ],
    relativeStrength: input.relativeStrength ?? null,
    estimatedCharges: charges,
    checks,
    gapAndGo: input.gapAndGo ?? null,
  };
}

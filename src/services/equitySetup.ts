import type { RadarStatus } from "./radarOutput.js";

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
}

const BULLISH = new Set(["STRONG_BULL", "BULL"]);
const BEARISH = new Set(["STRONG_BEAR", "BEAR"]);
/** Beyond this bid/ask width (as a fraction of mid) a cash position's round trip eats the edge. */
const MAX_SPREAD = 0.003;
const round2 = (value: number) => Math.round(value * 100) / 100;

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
  const byCapital = input.accountCapital && input.accountCapital > 0 ? Math.floor(input.accountCapital / entry) : Infinity;
  const shares = Math.max(0, Math.min(byRisk, byCapital));
  if (shares === 0) return empty("CASH_EQUITY_LONG", "NO_TRADE", `Risk budget ₹${Math.round(input.riskBudget)} can't cover one share at ₹${riskPerShare} risk - no safe position size.`);

  // An extended entry (more than 2 ATR above support) waits for a pullback instead of chasing.
  const extended = input.support !== null && entry - input.support > 2 * atr;
  const pullbackTo = input.support !== null ? round2(input.support + atr) : null;
  const status: RadarStatus = input.highEvent ? "WATCHLIST" : extended ? "WAIT_FOR_TRIGGER" : input.state === "STRONG_BULL" ? "READY" : "WAIT_FOR_TRIGGER";
  const entryTrigger =
    status === "READY"
      ? `Conditions met - buy at or below ₹${round2(entry)}; skip if it opens above ₹${round2(entry + 0.5 * atr)}.`
      : input.highEvent
        ? `WAIT - ${input.highEvent} is scheduled; re-evaluate after it.`
        : extended && pullbackTo !== null
          ? `WAIT - price is extended; enter on a pullback toward ₹${pullbackTo} that holds.`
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
      ...(input.highEvent ? [`Scheduled event: ${input.highEvent}.`] : []),
    ],
  };
}

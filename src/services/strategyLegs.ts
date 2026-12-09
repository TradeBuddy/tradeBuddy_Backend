import { env } from "../config/env.js";
import { blackScholes } from "../utils/blackScholes.js";
import { modelPricingInputs } from "./pricingInputs.js";
import type { MarketSentiment } from "../models/marketRegime.model.js";
import type { OptionChainRowDto } from "../models/optionChain.model.js";
import type { StrategyLegDto, StrategyType } from "../models/strategy.model.js";

/** A credit spread's short strike must clear support/resistance by this fraction - shared by strike selection and the gate that checks it. */
export const SUPPORT_BUFFER = 0.004;

/** A feed Greek/IV that isn't a finite number is unknown, not a value to price with. */
const finiteOrNull = (value: number | null | undefined): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** A single option's delta lies in [-1, 1]; anything else from the feed is corrupt, so unknown (re-derived from IV downstream). */
const validDelta = (value: number | null | undefined): number | null => {
  const delta = finiteOrNull(value);
  return delta !== null && Math.abs(delta) <= 1 ? delta : null;
};
/** Gamma and vega of a single option are never negative. */
const nonNegativeOrNull = (value: number | null | undefined): number | null => {
  const greek = finiteOrNull(value);
  return greek !== null && greek >= 0 ? greek : null;
};

/**
 * Leg construction and strike candidates. Every strike comes from the
 * CURRENT chain (no assumed strike interval); a leg is only built when it's
 * genuinely tradable right now.
 */
export interface LiquidityFilters {
  minVolume?: number;
  maxBidAskSpreadPercent?: number;
}

export interface StrategyOffsets {
  wingOffset?: number;
  strangleOffset?: number;
  innerWing?: number;
  outerWing?: number;
  butterflyWing?: number;
  /** Strikes away from ATM for a credit spread's / ratio's / covered call's short leg (toward OTM). */
  creditShortOffset?: number;
  /** Signed: where a butterfly's body sits relative to ATM (bias target). */
  butterflyCenter?: number;
  /** +1 bullish / -1 bearish - which side a diagonal is built on. */
  bias?: 1 | -1;
}

export interface BackMonthChain {
  expiry: string;
  rows: OptionChainRowDto[];
}

export interface UnderlyingRef {
  symbol: string;
  instrumentKey: string;
  spot: number;
}

/** How far past the midpoint between strikes spot must go before ATM moves off a held strike (share of the local step). */
export const ATM_HOLD_BAND = 0.65;

/** `preferredStrike`: the ATM used last time - held until spot is more than ATM_HOLD_BAND of a strike step away (hysteresis). */
export function findAtmIndex(rows: OptionChainRowDto[], spot: number, preferredStrike?: number): number {
  if (rows.length === 0) return 0;
  if (preferredStrike !== undefined && preferredStrike > 0) {
    const held = rows.findIndex((r) => r.strike === preferredStrike);
    const step = held === -1 ? null : strikeStepNear(rows, held);
    if (step !== null && Math.abs(spot - preferredStrike) <= step * ATM_HOLD_BAND) return held;
  }
  let bestIndex = 0;
  let bestDiff = Infinity;
  rows.forEach((row, index) => {
    const diff = Math.abs(row.strike - spot);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIndex = index;
    }
  });
  return bestIndex;
}

/** Median gap between adjacent listed strikes around ATM - read from the live chain, never assumed. */
export function strikeStepNear(rows: OptionChainRowDto[], atmIndex: number): number | null {
  const window = rows.slice(Math.max(0, atmIndex - 5), atmIndex + 6);
  const gaps = window.slice(1).map((row, i) => row.strike - window[i].strike).filter((gap) => gap > 0).sort((a, b) => a - b);
  return gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : null;
}

/**
 * Null when the row doesn't exist or the leg isn't genuinely tradable right
 * now: no two-sided quote, a stale quote, or it fails the admin liquidity
 * gate. entryPrice is the executable price: ask (+slippage) to buy, bid
 * (-slippage) to sell.
 */
export function buildLeg(
  row: OptionChainRowDto | undefined,
  optionType: "CE" | "PE",
  action: "BUY" | "SELL",
  expiry: string,
  liquidityFilters?: LiquidityFilters,
  now = Date.now()
): StrategyLegDto | null {
  if (!row) return null;
  const leg = optionType === "CE" ? row.call : row.put;
  if (!leg || !(leg.ltp > 0)) return null;
  if (leg.bid === null || leg.ask === null || !(leg.bid > 0) || !(leg.ask > 0) || leg.ask < leg.bid) return null;

  // The quote's own age - a carried bid/ask must not look as fresh as a newer price print.
  const quoteAge = now - new Date(leg.quoteTimestamp ?? leg.timestamp).getTime();
  if (!(quoteAge <= env.market.optionMaxAgeMs)) return null;
  if (liquidityFilters?.minVolume !== undefined && (leg.volume ?? 0) < liquidityFilters.minVolume) return null;

  const mid = (leg.bid + leg.ask) / 2;
  if (liquidityFilters?.maxBidAskSpreadPercent !== undefined && ((leg.ask - leg.bid) / mid) * 100 > liquidityFilters.maxBidAskSpreadPercent) {
    return null;
  }

  const slippage = env.market.slippagePercent / 100;
  const entryPrice = Math.round((action === "BUY" ? leg.ask * (1 + slippage) : leg.bid * (1 - slippage)) * 100) / 100;

  return {
    action,
    optionType,
    strike: row.strike,
    expiry,
    instrumentKey: leg.instrumentKey,
    symbol: leg.symbol,
    ltp: leg.ltp,
    entryPrice,
    // The bid/ask's own time (V2.2 s11): leg.timestamp is the last print, and a carried quote must not inherit it.
    quoteTimestamp: leg.quoteTimestamp ?? leg.timestamp,
    bid: leg.bid,
    ask: leg.ask,
    bidQty: leg.bidQty ?? null,
    askQty: leg.askQty ?? null,
    volume: leg.volume,
    oi: leg.oi,
    lotSize: leg.lotSize ?? 1,
    iv: finiteOrNull(leg.iv),
    delta: validDelta(leg.delta),
    gamma: nonNegativeOrNull(leg.gamma),
    theta: finiteOrNull(leg.theta),
    vega: nonNegativeOrNull(leg.vega),
    rho: finiteOrNull(leg.rho),
  };
}

/** One lot's worth of shares the user already holds, marked to the current spot. */
function buildStockLeg(underlying: UnderlyingRef, expiry: string, lotSize: number): StrategyLegDto {
  return {
    action: "BUY",
    optionType: "EQ",
    existingPosition: true,
    strike: 0,
    expiry,
    instrumentKey: underlying.instrumentKey,
    symbol: underlying.symbol,
    ltp: underlying.spot,
    entryPrice: underlying.spot,
    bid: null,
    ask: null,
    volume: null,
    oi: null,
    lotSize,
  };
}

function requireLegs(...legs: Array<StrategyLegDto | null>): StrategyLegDto[] | null {
  return legs.every((leg): leg is StrategyLegDto => leg !== null) ? legs : null;
}

/**
 * Legs for `strategy`, or null when no valid combination exists. Every leg
 * of one structure must trade the same contract size: payoff, max loss and
 * position sizing all assume a single lot size, so a structure spanning a
 * lot-size change (or a corrupt chain) is refused rather than mis-stated.
 */
export function buildLegsForStrategy(
  strategy: StrategyType,
  rows: OptionChainRowDto[],
  underlying: UnderlyingRef,
  expiry: string,
  offsets?: StrategyOffsets,
  liquidityFilters?: LiquidityFilters,
  backMonth?: BackMonthChain,
  /** The ATM row the offsets are relative to (a held ATM); default: the strike nearest spot. */
  atmIndex?: number
): StrategyLegDto[] | null {
  const legs = buildLegsUnchecked(strategy, rows, underlying, expiry, offsets, liquidityFilters, backMonth, atmIndex);
  if (!legs) return null;
  const lots = legs.filter((leg) => leg.optionType !== "EQ").map((leg) => leg.lotSize);
  return lots.every((lot) => lot > 0 && lot === lots[0]) ? legs : null;
}

function buildLegsUnchecked(
  strategy: StrategyType,
  rows: OptionChainRowDto[],
  underlying: UnderlyingRef,
  expiry: string,
  offsets?: StrategyOffsets,
  liquidityFilters?: LiquidityFilters,
  backMonth?: BackMonthChain,
  heldAtmIndex?: number
): StrategyLegDto[] | null {
  if (rows.length === 0) return null;

  const wingOffset = offsets?.wingOffset ?? 3;
  const strangleOffset = offsets?.strangleOffset ?? 2;
  const innerWing = offsets?.innerWing ?? 2;
  const outerWing = offsets?.outerWing ?? 5;
  const butterflyWing = offsets?.butterflyWing ?? 3;
  const shortOffset = offsets?.creditShortOffset ?? 0;
  const center = offsets?.butterflyCenter ?? 0;
  const bias = offsets?.bias ?? 1;

  const atmIndex = heldAtmIndex !== undefined && rows[heldAtmIndex] ? heldAtmIndex : findAtmIndex(rows, underlying.spot);
  const at = (offset: number): OptionChainRowDto | undefined => rows[atmIndex + offset];
  const leg = (row: OptionChainRowDto | undefined, optionType: "CE" | "PE", action: "BUY" | "SELL") => buildLeg(row, optionType, action, expiry, liquidityFilters);
  const withStock = (...optionLegs: Array<StrategyLegDto | null>) => {
    const built = requireLegs(...optionLegs);
    return built ? [buildStockLeg(underlying, expiry, built[0].lotSize), ...built] : null;
  };

  switch (strategy) {
    case "LONG_CALL":
      return requireLegs(leg(at(shortOffset), "CE", "BUY"));
    case "LONG_PUT":
      return requireLegs(leg(at(-shortOffset), "PE", "BUY"));
    case "BULL_CALL_SPREAD":
      return requireLegs(leg(at(0), "CE", "BUY"), leg(at(wingOffset), "CE", "SELL"));
    case "BEAR_PUT_SPREAD":
      return requireLegs(leg(at(0), "PE", "BUY"), leg(at(-wingOffset), "PE", "SELL"));
    case "BULL_PUT_SPREAD":
      return requireLegs(leg(at(-shortOffset), "PE", "SELL"), leg(at(-shortOffset - wingOffset), "PE", "BUY"));
    case "BEAR_CALL_SPREAD":
      return requireLegs(leg(at(shortOffset), "CE", "SELL"), leg(at(shortOffset + wingOffset), "CE", "BUY"));
    case "LONG_STRADDLE":
      return requireLegs(leg(at(0), "CE", "BUY"), leg(at(0), "PE", "BUY"));
    case "LONG_STRANGLE":
      return requireLegs(leg(at(strangleOffset), "CE", "BUY"), leg(at(-strangleOffset), "PE", "BUY"));
    case "SHORT_STRADDLE":
      return requireLegs(leg(at(0), "CE", "SELL"), leg(at(0), "PE", "SELL"));
    case "SHORT_STRANGLE":
      return requireLegs(leg(at(strangleOffset), "CE", "SELL"), leg(at(-strangleOffset), "PE", "SELL"));
    case "IRON_CONDOR":
      return requireLegs(
        leg(at(innerWing), "CE", "SELL"),
        leg(at(outerWing), "CE", "BUY"),
        leg(at(-innerWing), "PE", "SELL"),
        leg(at(-outerWing), "PE", "BUY")
      );
    case "IRON_BUTTERFLY":
      return requireLegs(leg(at(0), "CE", "SELL"), leg(at(butterflyWing), "CE", "BUY"), leg(at(0), "PE", "SELL"), leg(at(-butterflyWing), "PE", "BUY"));

    case "BUTTERFLY":
    case "PUT_BUTTERFLY": {
      const type = strategy === "BUTTERFLY" ? "CE" : "PE";
      const lower = leg(at(center - butterflyWing), type, "BUY");
      const body = leg(at(center), type, "SELL");
      const upper = leg(at(center + butterflyWing), type, "BUY");
      if (!lower || !body || !upper) return null;
      return [lower, body, { ...body }, upper];
    }

    case "CALENDAR_SPREAD": {
      // Two genuinely different expiries at the same strike; the back leg is
      // alive at the front expiry, so it needs an IV to be priced.
      if (!backMonth) return null;
      const frontCall = leg(at(0), "CE", "SELL");
      if (!frontCall) return null;
      const backCall = buildLeg(backMonth.rows.find((row) => row.strike === frontCall.strike), "CE", "BUY", backMonth.expiry, liquidityFilters);
      if (!backCall || !backCall.iv) return null;
      return [backCall, frontCall];
    }

    case "DIAGONAL_SPREAD": {
      // Bullish: buy a slightly-ITM back-month call, sell an OTM front-month
      // call. Bearish: the put mirror. Different strikes AND expiries.
      if (!backMonth) return null;
      const type = bias === 1 ? "CE" : "PE";
      const longStrike = rows[atmIndex - bias]?.strike;
      const front = leg(at(bias * Math.max(1, shortOffset || wingOffset)), type, "SELL");
      const backRow = backMonth.rows.find((row) => row.strike === longStrike);
      const back = buildLeg(backRow, type, "BUY", backMonth.expiry, liquidityFilters);
      if (!front || !back || !back.iv) return null;
      return [back, front];
    }

    case "CALL_RATIO_SPREAD": {
      const long = leg(at(0), "CE", "BUY");
      const short = leg(at(Math.max(1, shortOffset || wingOffset)), "CE", "SELL");
      return long && short ? [long, short, { ...short }] : null;
    }
    case "PUT_RATIO_SPREAD": {
      const long = leg(at(0), "PE", "BUY");
      const short = leg(at(-Math.max(1, shortOffset || wingOffset)), "PE", "SELL");
      return long && short ? [long, short, { ...short }] : null;
    }
    case "CALL_BACKSPREAD": {
      const short = leg(at(0), "CE", "SELL");
      const long = leg(at(wingOffset), "CE", "BUY");
      return short && long ? [short, long, { ...long }] : null;
    }
    case "PUT_BACKSPREAD": {
      const short = leg(at(0), "PE", "SELL");
      const long = leg(at(-wingOffset), "PE", "BUY");
      return short && long ? [short, long, { ...long }] : null;
    }

    case "COVERED_CALL":
      return withStock(leg(at(Math.max(1, shortOffset || wingOffset)), "CE", "SELL"));
    case "PROTECTIVE_PUT":
      return withStock(leg(at(-Math.max(0, shortOffset)), "PE", "BUY"));
    case "COLLAR":
      return withStock(leg(at(-Math.max(1, shortOffset || wingOffset)), "PE", "BUY"), leg(at(Math.max(1, shortOffset || wingOffset)), "CE", "SELL"));

    default:
      return null;
  }
}

/**
 * Strike-optimizer helper: how many listed strikes out from ATM (in the OTM
 * direction) until |delta| falls to `targetAbsDelta`. Uses the feed's delta,
 * else Black-Scholes from the leg's IV. Null when no delta can be known.
 */
export function offsetForDelta(
  rows: OptionChainRowDto[],
  atmIndex: number,
  optionType: "CE" | "PE",
  targetAbsDelta: number,
  spot: number,
  timeYears: number,
  underlying: string | null = null,
  now = Date.now()
): number | null {
  const direction = optionType === "CE" ? 1 : -1;
  const pi = modelPricingInputs(underlying, now, Math.max(0, timeYears));
  for (let step = 1; step < rows.length; step++) {
    const row = rows[atmIndex + direction * step];
    if (!row) return null;
    const leg = optionType === "CE" ? row.call : row.put;
    if (!leg) continue;
    const delta =
      finiteOrNull(leg.delta) ?? (finiteOrNull(leg.iv) && timeYears > 0 ? blackScholes({ optionType, spot, strike: row.strike, timeYears, iv: leg.iv as number, rate: pi.rate, dividendYield: pi.dividendYield })?.delta ?? null : null);
    if (delta === null) continue;
    if (Math.abs(delta) <= targetAbsDelta) return step;
  }
  return null;
}

export interface CandidateContext {
  /** How many listed strikes one expected move spans. */
  emSteps: number | null;
  sentiment: MarketSentiment;
  /** offsetForDelta bound to this chain; null when deltas are unknowable. */
  deltaOffset: (optionType: "CE" | "PE", target: number) => number | null;
  /**
   * Strikes the market itself marks (§35), as steps from ATM (always >= 1):
   * first strike below support / above resistance, and the heaviest put OI
   * below / call OI above spot.
   */
  levelSteps?: {
    belowSupport: number | null;
    aboveResistance: number | null;
    atOrBelowSupport: number | null;
    atOrAboveResistance: number | null;
    atResistance: number | null;
    atSupport: number | null;
    maxPutOi: number | null;
    maxCallOi: number | null;
  };
}

/** Half an expected move in strikes (at least one) - the proven credit layouts' wing / short distance. */
const provenHalfMove = (emSteps: number) => Math.max(1, Math.round(emSteps / 2));

type BaseOffsets = Required<Pick<StrategyOffsets, "wingOffset" | "strangleOffset" | "innerWing" | "outerWing" | "butterflyWing">>;

/**
 * PRD §10 / rulebook Part 38 strike optimizer: several plausible strike
 * combinations per strategy - the admin default, small variations, strikes
 * sized to the expected move, and strikes at target deltas (e.g. a credit
 * spread's short leg at ~0.30/0.20 delta, condor shorts at ~0.16). Every
 * candidate is then priced, gated and scored; the best one wins.
 */
export function getOffsetCandidates(strategy: StrategyType, base: BaseOffsets, context: CandidateContext): StrategyOffsets[] {
  const { emSteps, sentiment, deltaOffset } = context;
  // Wings about one expected move out - the configured width is in strike STEPS, which on a densely
  // listed index (NIFTY: 50 points) leaves the profit zone far narrower than the expected move.
  const emWings = () => (emSteps ? [emSteps, emSteps + 1].map((butterflyWing) => ({ ...base, butterflyWing })) : []);
  const lv = context.levelSteps;
  const present = (...values: Array<number | null | undefined>) => values.filter((value): value is number => typeof value === "number" && value >= 1);
  const bias: 1 | -1 = sentiment.includes("BEARISH") ? -1 : 1;
  const vary = (key: keyof BaseOffsets, deltas: number[]): StrategyOffsets[] => deltas.map((delta) => ({ ...base, [key]: Math.max(1, base[key] + delta) }));
  const byDelta = (type: "CE" | "PE", targets: number[]) =>
    targets.map((target) => deltaOffset(type, target)).filter((value): value is number => value !== null && value >= 1);
  const unique = (list: StrategyOffsets[]) => [...new Map(list.map((item) => [JSON.stringify(item), item])).values()];

  switch (strategy) {
    case "LONG_CALL":
    case "LONG_PUT": {
      // ATM, one step either side, and the ~0.4 delta strike.
      const type = strategy === "LONG_CALL" ? "CE" : "PE";
      return unique([0, 1, -1, ...byDelta(type, [0.4])].map((creditShortOffset) => ({ ...base, creditShortOffset })));
    }

    case "BULL_CALL_SPREAD":
    case "BEAR_PUT_SPREAD": {
      const type = strategy === "BULL_CALL_SPREAD" ? "CE" : "PE";
      // The target strike at resistance (bull) / support (bear) is the natural short leg.
      const levelWing = present(strategy === "BULL_CALL_SPREAD" ? lv?.atResistance : lv?.atSupport);
      // Plus the nearest OTM strike and the one-expected-move strike (§35: ATM+1..3 and expected-move boundaries).
      return unique([...vary("wingOffset", [0, -1, 1, 2]), ...[1, 2, ...present(emSteps), ...byDelta(type, [0.3, 0.2]), ...levelWing].map((wingOffset) => ({ ...base, wingOffset }))]);
    }

    case "BULL_PUT_SPREAD":
    case "BEAR_CALL_SPREAD": {
      const type = strategy === "BULL_PUT_SPREAD" ? "PE" : "CE";
      const levelShorts = strategy === "BULL_PUT_SPREAD" ? present(lv?.belowSupport, lv?.maxPutOi) : present(lv?.aboveResistance, lv?.maxCallOi);
      const shorts = [0, 1, 2, ...byDelta(type, [0.3, 0.2]), ...levelShorts];
      const candidates = shorts.flatMap((creditShortOffset) => vary("wingOffset", [0, -1, 1]).map((offsets) => ({ ...offsets, creditShortOffset })));
      // The layout the backtest proved (backtestStrategies LAYOUT): short half an expected move out, long one move beyond it.
      if (emSteps) candidates.push({ ...base, creditShortOffset: provenHalfMove(emSteps), wingOffset: emSteps });
      return unique(candidates);
    }

    case "LONG_STRANGLE":
      return unique([...vary("strangleOffset", [0, -1, 1]), ...byDelta("CE", [0.3]).map((strangleOffset) => ({ ...base, strangleOffset }))]);

    case "SHORT_STRANGLE": {
      const candidates = vary("strangleOffset", [0, -1, 1]);
      if (emSteps) candidates.push({ ...base, strangleOffset: emSteps }, { ...base, strangleOffset: emSteps + 1 });
      for (const strangleOffset of byDelta("CE", [0.2, 0.16])) candidates.push({ ...base, strangleOffset });
      return unique(candidates);
    }

    case "IRON_CONDOR": {
      const width = Math.max(1, base.outerWing - base.innerWing);
      const candidates: StrategyOffsets[] = [
        base,
        { ...base, outerWing: Math.max(base.innerWing + 1, base.outerWing - 1) },
        { ...base, outerWing: base.outerWing + 1 },
        { ...base, outerWing: base.outerWing + 2 },
        { ...base, innerWing: Math.max(1, base.innerWing + 1) },
      ];
      if (emSteps) {
        candidates.push({ ...base, innerWing: emSteps, outerWing: emSteps + width }, { ...base, innerWing: emSteps + 1, outerWing: emSteps + 1 + width });
        // The layout the backtest proved (backtestStrategies LAYOUT): shorts one expected move out, wings half a move
        // beyond. The configured 1-3 strike wings on NIFTY (50-point strikes) collect too little after the bid/ask to
        // pass the credit check (2 Nov: 3.9% of the width vs 8%), so the proven condor was never built live.
        candidates.push({ ...base, innerWing: emSteps, outerWing: emSteps + provenHalfMove(emSteps) });
      }
      // Short strikes at/just outside the range the market is holding.
      const outside = present(lv?.atOrBelowSupport, lv?.atOrAboveResistance);
      if (outside.length === 2) {
        const innerWing = Math.max(...outside);
        candidates.push({ ...base, innerWing, outerWing: innerWing + width });
      }
      // Every short placement also tried with the narrowest (one-strike) wings.
      for (const candidate of [...candidates]) candidates.push({ ...candidate, outerWing: (candidate.innerWing ?? base.innerWing) + 1 });
      for (const target of [0.2, 0.16]) {
        const ce = deltaOffset("CE", target);
        const pe = deltaOffset("PE", target);
        if (ce && pe) {
          const innerWing = Math.max(ce, pe);
          candidates.push({ ...base, innerWing, outerWing: innerWing + width });
        }
      }
      return unique(candidates);
    }

    case "BUTTERFLY":
    case "PUT_BUTTERFLY": {
      // A directional bias inside a range pins the body toward the target,
      // half an expected move in the bias direction - not at ATM.
      const lean = sentiment.includes("BULLISH") ? 1 : sentiment.includes("BEARISH") ? -1 : 0;
      const butterflyCenter = lean === 0 ? 0 : lean * Math.max(1, Math.round((emSteps ?? 2) / 2));
      return unique([...vary("butterflyWing", [0, -1, 1, 2]), ...emWings()].map((offsets) => ({ ...offsets, butterflyCenter })));
    }

    case "IRON_BUTTERFLY":
      return unique([...vary("butterflyWing", [0, -1, 1, 2]), ...emWings()]);

    case "DIAGONAL_SPREAD": {
      const type = bias === 1 ? "CE" : "PE";
      return unique([...[1, 2, 3].map((creditShortOffset) => ({ ...base, creditShortOffset, bias })), ...byDelta(type, [0.3]).map((creditShortOffset) => ({ ...base, creditShortOffset, bias }))]);
    }

    case "CALL_RATIO_SPREAD":
    case "PUT_RATIO_SPREAD": {
      const type = strategy === "CALL_RATIO_SPREAD" ? "CE" : "PE";
      return unique([1, 2, 3, ...byDelta(type, [0.3, 0.25])].map((creditShortOffset) => ({ ...base, creditShortOffset })));
    }

    case "CALL_BACKSPREAD":
    case "PUT_BACKSPREAD": {
      const type = strategy === "CALL_BACKSPREAD" ? "CE" : "PE";
      return unique([...vary("wingOffset", [-1, 0, 1]), ...byDelta(type, [0.35, 0.25]).map((wingOffset) => ({ ...base, wingOffset }))]);
    }

    case "COVERED_CALL":
      return unique([1, 2, 3, ...byDelta("CE", [0.3, 0.25])].map((creditShortOffset) => ({ ...base, creditShortOffset })));
    case "PROTECTIVE_PUT":
      return unique([0, 1, 2, ...byDelta("PE", [0.4, 0.3])].map((creditShortOffset) => ({ ...base, creditShortOffset })));
    case "COLLAR":
      return unique([1, 2, 3, ...byDelta("CE", [0.25])].map((creditShortOffset) => ({ ...base, creditShortOffset })));

    // LONG_STRADDLE/SHORT_STRADDLE/CALENDAR_SPREAD are
    // built at the ATM strike - there's no offset dimension to vary.
    default:
      return [base];
  }
}

/** Steps from ATM to the strikes marked by levels and OI concentration (§35); null when not on the chain. */
export function levelStepsFor(rows: OptionChainRowDto[], spot: number, support: number | null, resistance: number | null, atmIndex?: number): NonNullable<CandidateContext["levelSteps"]> {
  const atm = atmIndex !== undefined && rows[atmIndex] ? atmIndex : findAtmIndex(rows, spot);
  const stepsTo = (index: number) => (index < 0 ? null : Math.abs(index - atm) || null);
  const lastBelow = (level: number | null) => {
    if (level === null) return -1;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].strike < level) return i;
    return -1;
  };
  const firstAbove = (level: number | null) => (level === null ? -1 : rows.findIndex((row) => row.strike > level));
  const nearest = (level: number | null) => (level === null ? -1 : rows.reduce((best, row, i) => (Math.abs(row.strike - level) < Math.abs(rows[best].strike - level) ? i : best), 0));
  let maxPut = -1;
  let maxCall = -1;
  rows.forEach((row, i) => {
    if (i < atm && (row.put?.oi ?? 0) > (maxPut >= 0 ? rows[maxPut].put?.oi ?? 0 : 0)) maxPut = i;
    if (i > atm && (row.call?.oi ?? 0) > (maxCall >= 0 ? rows[maxCall].call?.oi ?? 0 : 0)) maxCall = i;
  });
  const onSide = (index: number, side: 1 | -1) => (index >= 0 && Math.sign(index - atm) === side ? stepsTo(index) : null);
  const atOrBelow = (level: number | null) => {
    if (level === null) return -1;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].strike <= level) return i;
    return -1;
  };
  const atOrAbove = (level: number | null) => (level === null ? -1 : rows.findIndex((row) => row.strike >= level));
  return {
    // Past the level by the clearance the credit-spread gate requires - the strike right under support can sit inside it.
    belowSupport: onSide(lastBelow(support === null ? null : support * (1 - SUPPORT_BUFFER)), -1),
    aboveResistance: onSide(firstAbove(resistance === null ? null : resistance * (1 + SUPPORT_BUFFER)), 1),
    atOrBelowSupport: onSide(atOrBelow(support), -1),
    atOrAboveResistance: onSide(atOrAbove(resistance), 1),
    atResistance: onSide(nearest(resistance), 1),
    atSupport: onSide(nearest(support), -1),
    maxPutOi: onSide(maxPut, -1),
    maxCallOi: onSide(maxCall, 1),
  };
}

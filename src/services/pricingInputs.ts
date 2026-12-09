import { env } from "../config/env.js";

/**
 * V2.3 OPT-04 / OPT-05: versioned pricing-model reference inputs.
 *
 * RATE_REFERENCE / DIVIDEND_REFERENCE hold a few sourced, dated entries (each with its source and PRIMARY/SECONDARY
 * verification); nothing is interpolated or invented. Where no entry applies (a date before the first entry, a longer
 * maturity, an underlying without a series) the caller gets the configured RISK_FREE_RATE (env, default 6.5%) and
 * q = 0, explicitly labelled CONFIGURED_ASSUMPTION / ASSUMED_ZERO so reports can say so. PRICING_REFERENCE_INPUTS=false
 * restores the pre-V2.3 inputs everywhere.
 * A dated entry is used only for decisions ON OR AFTER its effective date (no look-ahead in backtests).
 * Actual historical option premiums remain the primary source for actual-price backtests; these inputs only matter
 * for model (theoretical) pricing.
 */
export const PRICING_INPUTS_VERSION = "pricing-inputs-v2 (2026-12-09)";

/** PRIMARY = the publisher's own release; SECONDARY = a reputable re-publication, to be confirmed against the primary. */
export type ReferenceVerification = "PRIMARY" | "SECONDARY";
export interface DatedRate { effectiveFrom: string; maturityYearsMax: number; rate: number; source: string; verification: ReferenceVerification }
export interface DatedDividendYield { underlying: string; effectiveFrom: string; yield: number; source: string; verification: ReferenceVerification }

/**
 * Sourced, dated rates (decimal). Only observed values - never interpolated or extended backwards. Options longer than
 * maturityYearsMax, and every decision before the first entry, use the configured assumption (labelled).
 * Add each new RBI auction result as a new row; never edit an old one.
 */
export const RATE_REFERENCE: readonly DatedRate[] = [
  { effectiveFrom: "2026-12-02", maturityYearsMax: 0.25, rate: 0.061081, source: "RBI 91-day T-bill auction 2 Dec 2026, cut-off implicit yield 6.1081% (EconoTimes / CEIC report of the RBI release)", verification: "SECONDARY" },
];
/**
 * Sourced, dated index dividend yields (decimal, continuous approximation of the trailing yield). Underlyings not
 * listed (BANKNIFTY, SENSEX, FINNIFTY, stocks) price with q = 0, labelled ASSUMED_ZERO.
 */
export const DIVIDEND_REFERENCE: readonly DatedDividendYield[] = [
  { underlying: "NIFTY", effectiveFrom: "2026-07-31", yield: 0.0122, source: "Nifty 50 factsheet 31 Jul 2026 (Bajaj AMC)", verification: "SECONDARY" },
  { underlying: "NIFTY", effectiveFrom: "2026-10-12", yield: 0.0153, source: "NSE ind_close_all_12102026.csv (Nifty 50 div yield 1.53)", verification: "PRIMARY" },
  { underlying: "NIFTY", effectiveFrom: "2026-12-08", yield: 0.0132, source: "Nifty 50 dividend yield 8 Dec 2026 (Screener / nifty-pe-ratio.com)", verification: "SECONDARY" },
];

export type PricingInputSource = "REFERENCE_DATA" | "CONFIGURED_ASSUMPTION" | "ASSUMED_ZERO";

/** Rate for a decision taken at `asOf` on an option of `maturityYears`; never uses an entry dated after `asOf`. */
export function riskFreeRateFor(asOf: Date, maturityYears: number, table: readonly DatedRate[] = RATE_REFERENCE): { rate: number; source: PricingInputSource; note: string } {
  const day = asOf.toISOString().slice(0, 10);
  const usable = table
    .filter((r) => r.effectiveFrom <= day && maturityYears <= r.maturityYearsMax)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || a.maturityYearsMax - b.maturityYearsMax);
  if (usable.length) return { rate: usable[0].rate, source: "REFERENCE_DATA", note: `${usable[0].source}, effective ${usable[0].effectiveFrom}` };
  return { rate: env.market.riskFreeRate, source: "CONFIGURED_ASSUMPTION", note: `configured RISK_FREE_RATE ${env.market.riskFreeRate} - no dated reference rate available` };
}

export function dividendYieldFor(underlying: string, asOf: Date, table: readonly DatedDividendYield[] = DIVIDEND_REFERENCE): { yield: number; source: PricingInputSource; note: string } {
  const day = asOf.toISOString().slice(0, 10);
  const hit = table.filter((d) => d.underlying === underlying.toUpperCase() && d.effectiveFrom <= day).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  if (hit) return { yield: hit.yield, source: "REFERENCE_DATA", note: `${hit.source}, effective ${hit.effectiveFrom}` };
  return { yield: 0, source: "ASSUMED_ZERO", note: "no dated dividend yield available - q = 0 assumed" };
}

/**
 * Option trading symbol -> underlying root ("NIFTY26DEC24000CE" / "NIFTY2612324000CE" -> "NIFTY"). Null when it cannot
 * be read; pricing then assumes q = 0 (labelled), never a guessed underlying.
 */
export function underlyingOfOptionSymbol(symbol: string | null | undefined): string | null {
  const m = /^([A-Z&-]+?)\d{2}(?:[A-Z]{3}|[1-9OND]\d{2})/.exec((symbol ?? "").toUpperCase());
  return m ? m[1] : null;
}

export interface ModelPricingInputs {
  rate: number;
  dividendYield: number;
  rateSource: PricingInputSource;
  dividendSource: PricingInputSource;
  version: string;
}

/**
 * The single entry point for model (Black-Scholes) inputs on live and backtest paths (V2.3 OPT-04 / OPT-05). With
 * PRICING_REFERENCE_INPUTS=false (rollback) it returns the pre-V2.3 inputs: configured rate, q = 0.
 */
export function modelPricingInputs(underlying: string | null | undefined, asOf: Date | number, maturityYears: number): ModelPricingInputs {
  const at = typeof asOf === "number" ? new Date(asOf) : asOf;
  if (!env.market.pricingReferenceInputs || !Number.isFinite(at.getTime())) {
    return { rate: env.market.riskFreeRate, dividendYield: 0, rateSource: "CONFIGURED_ASSUMPTION", dividendSource: "ASSUMED_ZERO", version: "pre-v2.3 (reference inputs off)" };
  }
  const r = riskFreeRateFor(at, Math.max(0, maturityYears));
  const q = underlying ? dividendYieldFor(underlying, at) : { yield: 0, source: "ASSUMED_ZERO" as const };
  return { rate: r.rate, dividendYield: q.yield, rateSource: r.source, dividendSource: q.source, version: PRICING_INPUTS_VERSION };
}

/** modelPricingInputs for one option leg (underlying read from its trading symbol). */
export function legPricingInputs(leg: { symbol?: string | null }, asOf: number, maturityYears: number): ModelPricingInputs {
  return modelPricingInputs(underlyingOfOptionSymbol(leg.symbol), asOf, maturityYears);
}

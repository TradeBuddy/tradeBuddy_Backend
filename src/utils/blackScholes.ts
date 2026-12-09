/**
 * European Black-Scholes pricing and Greeks (NSE index/stock options are
 * European-style). Used to fill in Greeks the feed didn't send, to value a
 * leg that is still alive at another leg's expiry (calendar spreads), and for
 * lognormal probability-of-profit. Conventions match the Upstox feed:
 * theta is per calendar day, vega and rho per 1 percentage point.
 */

export interface BlackScholesInput {
  optionType: "CE" | "PE";
  spot: number;
  strike: number;
  /** Years to expiry. */
  timeYears: number;
  /** Decimal, e.g. 0.15 for 15%. */
  iv: number;
  rate: number;
  /**
   * V2.3 OPT-05: continuous dividend yield q (decimal). Omitted = 0, which reproduces the original model exactly.
   * Index options: an index dividend yield; stock options with a known discrete dividend before expiry need an
   * escrowed-dividend spot (spot - PV(dividend)) instead - see dividendAdjustedSpot.
   */
  dividendYield?: number;
}

/** Spot net of the present value of known discrete dividends paid before expiry (escrowed-dividend model). */
export function dividendAdjustedSpot(spot: number, dividends: ReadonlyArray<{ amount: number; yearsFromNow: number }>, rate: number, timeYears: number): number {
  const pv = dividends.filter((d) => d.yearsFromNow > 0 && d.yearsFromNow <= timeYears && d.amount > 0).reduce((sum, d) => sum + d.amount * Math.exp(-rate * d.yearsFromNow), 0);
  return spot - pv;
}

export interface BlackScholesResult {
  price: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
}

/** Abramowitz-Stegun 7.1.26 based normal CDF (|error| < 7.5e-8). */
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function isUsable(input: BlackScholesInput): boolean {
  return [input.spot, input.strike, input.timeYears, input.iv, input.rate, input.dividendYield ?? 0].every(Number.isFinite) && input.spot > 0 && input.strike > 0;
}

/**
 * Implied volatility from an observed option price (bisection - robust
 * where Newton stalls on low-vega wings). Null when the price is outside
 * no-arbitrage bounds or there's no time value to invert.
 */
export function impliedVolatility(
  price: number,
  input: Omit<BlackScholesInput, "iv">,
  { low = 0.005, high = 5, tolerance = 1e-5, maxIterations = 100 } = {}
): number | null {
  if (!(price > 0) || !(input.timeYears > 0)) return null;
  const priceAt = (iv: number) => blackScholes({ ...input, iv })?.price ?? NaN;
  const lowPrice = priceAt(low);
  const highPrice = priceAt(high);
  if (!Number.isFinite(lowPrice) || !Number.isFinite(highPrice) || price < lowPrice || price > highPrice) return null;

  let lo = low;
  let hi = high;
  for (let i = 0; i < maxIterations; i++) {
    const mid = (lo + hi) / 2;
    const midPrice = priceAt(mid);
    if (Math.abs(midPrice - price) < tolerance) return mid;
    if (midPrice < price) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Null when the inputs can't be priced (non-finite, non-positive spot/strike). At or past expiry returns intrinsic value with step-function Greeks. */
export function blackScholes(input: BlackScholesInput): BlackScholesResult | null {
  if (!isUsable(input)) return null;

  const { optionType, spot, strike, timeYears, iv, rate } = input;
  const q = input.dividendYield ?? 0;
  const isCall = optionType === "CE";

  if (timeYears <= 0) {
    const intrinsic = isCall ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    const itm = isCall ? spot > strike : spot < strike;
    return { price: intrinsic, delta: itm ? (isCall ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0, rho: 0 };
  }
  const discount = Math.exp(-rate * timeYears);
  const carry = Math.exp(-q * timeYears);
  if (iv <= 0) {
    // Zero volatility with time left: the forward is certain, so the value is the discounted forward intrinsic.
    const fwdIntrinsic = isCall ? Math.max(0, spot * carry - strike * discount) : Math.max(0, strike * discount - spot * carry);
    const itm = isCall ? spot * carry > strike * discount : spot * carry < strike * discount;
    return { price: fwdIntrinsic, delta: itm ? (isCall ? carry : -carry) : 0, gamma: 0, theta: 0, vega: 0, rho: 0 };
  }

  const sqrtT = Math.sqrt(timeYears);
  const d1 = (Math.log(spot / strike) + (rate - q + 0.5 * iv * iv) * timeYears) / (iv * sqrtT);
  const d2 = d1 - iv * sqrtT;

  const price = isCall
    ? spot * carry * normCdf(d1) - strike * discount * normCdf(d2)
    : strike * discount * normCdf(-d2) - spot * carry * normCdf(-d1);
  const delta = isCall ? carry * normCdf(d1) : carry * (normCdf(d1) - 1);
  const gamma = (carry * normPdf(d1)) / (spot * iv * sqrtT);
  const thetaYear = isCall
    ? -(spot * carry * normPdf(d1) * iv) / (2 * sqrtT) + q * spot * carry * normCdf(d1) - rate * strike * discount * normCdf(d2)
    : -(spot * carry * normPdf(d1) * iv) / (2 * sqrtT) - q * spot * carry * normCdf(-d1) + rate * strike * discount * normCdf(-d2);
  const vega = (spot * carry * normPdf(d1) * sqrtT) / 100;
  const rho = (isCall ? strike * timeYears * discount * normCdf(d2) : -strike * timeYears * discount * normCdf(-d2)) / 100;

  return { price, delta, gamma, theta: thetaYear / 365, vega, rho };
}

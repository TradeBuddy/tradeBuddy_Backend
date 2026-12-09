import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import type { NetGreeksDto, PayoffDto, RiskCheckDto } from "../models/strategy.model.js";
import * as upstoxService from "../integrations/upstox/upstox.service.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as connectionService from "./connection.service.js";
import * as marketService from "./market.service.js";
import { sectorOf } from "./sector.service.js";

/**
 * Portfolio-level risk (rulebook Parts 49-51, 87): an individual strategy can
 * look fine while the book it's added to is already over-exposed. Exposure
 * is measured as delta notional (net delta x underlying spot, INR) per
 * underlying and across the whole book - every tracked name is treated as
 * correlated with the index (beta ~1), so three bullish stock trades are not
 * three independent bets.
 */
export interface RiskContext {
  status: "OK" | "UNAVAILABLE";
  availableMargin: number | null;
  deltaNotionalByUnderlying: Map<string, number>;
  portfolioDeltaNotional: number | null;
  /** Shares held per underlying symbol (demat holdings) - gates covered call / protective put / collar. */
  holdings: Map<string, number>;
  /** Net vega of the whole book, INR per 1 vol point (§51). Null when any option position's vega is unknown. */
  portfolioVega?: number | null;
  /** Net gamma and theta of the whole book (per 1 point / per day, INR). */
  portfolioGamma?: number | null;
  portfolioTheta?: number | null;
  /** Delta notional per sector ("INDEX" for index products) (§51). */
  deltaNotionalBySector?: Map<string, number>;
  reasons: string[];
}

const cache = new Map<string, { context: RiskContext; cachedAt: number }>();

/**
 * Paper-trading fallback. The app places no real broker orders, so when the live broker balance /
 * positions can't be fetched (no connection, or a stale/expired token), we size risk against a
 * fixed paper fund (env.risk.paperFund, default ₹50,000) with no broker positions, rather than
 * returning UNAVAILABLE and blocking every setup from ever being READY. The user's own per-trade
 * and daily-loss limits (checked elsewhere against their tracked paper trades) still apply.
 */
function paperContext(): RiskContext {
  return {
    status: "OK",
    availableMargin: env.risk.paperFund,
    deltaNotionalByUnderlying: new Map(),
    portfolioDeltaNotional: 0,
    holdings: new Map(),
    portfolioVega: 0,
    portfolioGamma: 0,
    portfolioTheta: 0,
    deltaNotionalBySector: new Map(),
    reasons: [],
  };
}

async function spotFor(symbol: string): Promise<number | null> {
  const instrument = await instrumentRepository.findBySymbol(symbol);
  const tick = instrument ? marketService.getCurrentTick(instrument.instrumentKey) : undefined;
  return tick && tick.ltp > 0 ? tick.ltp : null;
}

async function loadRiskContext(userId: string): Promise<RiskContext> {
  let accessToken: string;
  try {
    accessToken = await connectionService.getAccessToken(userId);
  } catch {
    return paperContext(); // no broker connection - size against the paper fund
  }

  try {
    const [positions, funds, heldShares] = await Promise.all([
      upstoxService.fetchPositions(accessToken),
      upstoxService.fetchFunds(accessToken),
      upstoxService.fetchHoldings(accessToken).catch(() => []),
    ]);
    const instruments = await instrumentRepository.findByInstrumentKeys([
      ...positions.map((position) => position.instrumentKey),
      ...heldShares.map((holding) => holding.instrumentKey),
    ]);
    const byKey = new Map(instruments.map((instrument) => [instrument.instrumentKey, instrument]));
    const deltaNotionalByUnderlying = new Map<string, number>();
    const reasons: string[] = [];
    let vega: number | null = 0;
    let gamma: number | null = 0;
    let theta: number | null = 0;

    for (const position of positions) {
      if (position.quantity === 0) continue;
      const instrument = byKey.get(position.instrumentKey);
      if (!instrument) {
        reasons.push(`Unknown instrument in portfolio: ${position.symbol}`);
        continue;
      }

      const underlying = instrument.underlyingSymbol ?? instrument.symbol;
      const spot = await spotFor(underlying);
      let delta = 1;
      if (instrument.instrumentType === "OPTION") {
        const tickDelta = marketService.getCurrentTick(instrument.instrumentKey)?.delta;
        if (tickDelta === null || tickDelta === undefined) {
          reasons.push(`No live delta for ${position.symbol} - its exposure is unknown`);
          continue;
        }
        delta = tickDelta;
      }
      if (spot === null) {
        reasons.push(`No live price for ${underlying} - exposure of ${position.symbol} unknown`);
        continue;
      }

      const sideSign = position.side === "LONG" ? 1 : -1;
      if (instrument.instrumentType === "OPTION") {
        const tick = marketService.getCurrentTick(instrument.instrumentKey);
        vega = vega !== null && tick?.vega != null ? vega + sideSign * position.quantity * tick.vega : null;
        gamma = gamma !== null && tick?.gamma != null ? gamma + sideSign * position.quantity * tick.gamma : null;
        theta = theta !== null && tick?.theta != null ? theta + sideSign * position.quantity * tick.theta : null;
      }
      const signed = sideSign * position.quantity * delta * spot;
      deltaNotionalByUnderlying.set(underlying, (deltaNotionalByUnderlying.get(underlying) ?? 0) + signed);
    }

    // Held shares are delta-1 exposure too - and the collateral for overlays.
    const holdings = new Map<string, number>();
    for (const holding of heldShares) {
      if (!(holding.quantity > 0)) continue;
      const symbol = byKey.get(holding.instrumentKey)?.symbol ?? holding.symbol;
      holdings.set(symbol, (holdings.get(symbol) ?? 0) + holding.quantity);
      const spot = await spotFor(symbol);
      if (spot !== null) deltaNotionalByUnderlying.set(symbol, (deltaNotionalByUnderlying.get(symbol) ?? 0) + holding.quantity * spot);
    }

    const portfolioDeltaNotional = [...deltaNotionalByUnderlying.values()].reduce((sum, value) => sum + value, 0);
    const deltaNotionalBySector = new Map<string, number>();
    for (const [underlying, notional] of deltaNotionalByUnderlying) {
      const sector = sectorBucket(underlying);
      deltaNotionalBySector.set(sector, (deltaNotionalBySector.get(sector) ?? 0) + notional);
    }
    return {
      // Any position we couldn't measure means the aggregate is unknown -
      // report it rather than silently under-counting exposure.
      status: reasons.length > 0 ? "UNAVAILABLE" : "OK",
      availableMargin: funds.availableMargin,
      deltaNotionalByUnderlying,
      portfolioDeltaNotional,
      holdings,
      portfolioVega: vega,
      portfolioGamma: gamma,
      portfolioTheta: theta,
      deltaNotionalBySector,
      reasons,
    };
  } catch (error) {
    logger.warn({ error, userId }, "Broker positions/funds could not be fetched - using the paper fund");
    return paperContext(); // stale/expired token or API error - size against the paper fund
  }
}

export async function getRiskContext(userId: string, now = Date.now()): Promise<RiskContext> {
  const cached = cache.get(userId);
  if (cached && now - cached.cachedAt < env.risk.portfolioCacheMs) {
    return cached.context;
  }
  const context = await loadRiskContext(userId);
  cache.set(userId, { context, cachedAt: now });
  return context;
}

export function clearRiskContextCache(): void {
  cache.clear();
}

/**
 * Risk wins over signal: BLOCKED means the opportunity must not be offered as
 * a new trade no matter how strong its score. UNAVAILABLE (exposure or margin
 * unknown) is not a pass - callers cap the status below READY.
 */
export function evaluateRisk(
  context: RiskContext,
  underlyingSymbol: string,
  spot: number,
  payoff: Pick<PayoffDto, "marginRequired"> & Partial<Pick<PayoffDto, "maxLoss" | "stressScenarios">>,
  netGreeks: NetGreeksDto | undefined
): RiskCheckDto {
  const existing = context.deltaNotionalByUnderlying.get(underlyingSymbol) ?? 0;
  const base = {
    availableMargin: context.availableMargin,
    underlyingDeltaNotional: context.status === "OK" ? Math.round(existing) : null,
    portfolioDeltaNotional: context.portfolioDeltaNotional === null ? null : Math.round(context.portfolioDeltaNotional),
  };
  const reasons: string[] = [];

  if (context.availableMargin !== null && payoff.marginRequired !== undefined && payoff.marginRequired > context.availableMargin) {
    reasons.push(`Needs ~₹${Math.round(payoff.marginRequired)} margin but only ₹${Math.round(context.availableMargin)} is available`);
  }

  // Unlimited-risk structures (Parts 24-25, 31): the +-10% stress loss must
  // be covered by available margin - confidence can't override that.
  if (payoff.maxLoss === null && payoff.stressScenarios && context.availableMargin !== null) {
    const worst = Math.min(0, ...payoff.stressScenarios.map((scenario) => scenario.pnl));
    if (-worst > context.availableMargin) {
      reasons.push(`A 10% move would lose ~₹${Math.round(-worst)}, more than the ₹${Math.round(context.availableMargin)} margin available`);
    }
  }

  if (context.status === "OK" && netGreeks) {
    const added = netGreeks.delta * spot;
    const afterUnderlying = existing + added;
    const afterPortfolio = (context.portfolioDeltaNotional ?? 0) + added;
    const increases = (before: number, after: number) => Math.abs(after) > Math.abs(before);

    if (increases(existing, afterUnderlying) && Math.abs(afterUnderlying) > env.risk.maxUnderlyingDeltaNotional) {
      reasons.push(`Would take ${underlyingSymbol} exposure to ₹${Math.round(afterUnderlying)} delta notional (limit ₹${env.risk.maxUnderlyingDeltaNotional})`);
    }
    if (increases(context.portfolioDeltaNotional ?? 0, afterPortfolio) && Math.abs(afterPortfolio) > env.risk.maxPortfolioDeltaNotional) {
      reasons.push(`Would take total portfolio exposure to ₹${Math.round(afterPortfolio)} delta notional (limit ₹${env.risk.maxPortfolioDeltaNotional})`);
    }
    // §51 sector concentration and vega.
    const sector = sectorBucket(underlyingSymbol);
    const sectorBefore = context.deltaNotionalBySector?.get(sector) ?? 0;
    const sectorAfter = sectorBefore + added;
    if (increases(sectorBefore, sectorAfter) && Math.abs(sectorAfter) > env.risk.maxSectorDeltaNotional) {
      reasons.push(`Would take ${sector} sector exposure to ₹${Math.round(sectorAfter)} delta notional (limit ₹${env.risk.maxSectorDeltaNotional})`);
    }
    if (context.portfolioVega !== null && context.portfolioVega !== undefined) {
      const vegaAfter = context.portfolioVega + netGreeks.vega;
      if (increases(context.portfolioVega, vegaAfter) && Math.abs(vegaAfter) > env.risk.maxPortfolioVega) {
        reasons.push(`Would take portfolio vega to ₹${Math.round(vegaAfter)} per vol point (limit ₹${env.risk.maxPortfolioVega})`);
      }
    }
  }

  if (reasons.length > 0) return { status: "BLOCKED", reasons, ...base };
  if (context.status !== "OK" || !netGreeks) {
    return { status: "UNAVAILABLE", reasons: [...context.reasons, ...(netGreeks ? [] : ["Position Greeks unavailable"])], ...base };
  }
  return { status: "PASSED", reasons: [], ...base };
}

const INDEX_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX", "NIFTYNXT50"]);
/**
 * The account limits the existing book breaks right now (nothing added) - for monitoring open positions,
 * where evaluateRisk only guards new entries. Empty when the exposure is unknown or within limits.
 */
export function exposureBreaches(context: RiskContext | null, underlyingSymbol: string): string[] {
  if (!context || context.status !== "OK") return [];
  const inr = (x: number) => `₹${Math.round(x).toLocaleString("en-IN")}`;
  const out: string[] = [];
  const underlying = context.deltaNotionalByUnderlying.get(underlyingSymbol) ?? 0;
  if (Math.abs(underlying) > env.risk.maxUnderlyingDeltaNotional) out.push(`${underlyingSymbol} exposure is ${inr(underlying)} delta notional (limit ${inr(env.risk.maxUnderlyingDeltaNotional)})`);
  const sector = sectorBucket(underlyingSymbol);
  const sectorNotional = context.deltaNotionalBySector?.get(sector) ?? null;
  if (sectorNotional !== null && Math.abs(sectorNotional) > env.risk.maxSectorDeltaNotional) out.push(`${sector} sector exposure is ${inr(sectorNotional)} delta notional (limit ${inr(env.risk.maxSectorDeltaNotional)})`);
  if (context.portfolioDeltaNotional !== null && Math.abs(context.portfolioDeltaNotional) > env.risk.maxPortfolioDeltaNotional) out.push(`Total portfolio exposure is ${inr(context.portfolioDeltaNotional)} delta notional (limit ${inr(env.risk.maxPortfolioDeltaNotional)})`);
  if (context.portfolioVega !== null && context.portfolioVega !== undefined && Math.abs(context.portfolioVega) > env.risk.maxPortfolioVega) out.push(`Portfolio vega is ${inr(context.portfolioVega)} per vol point (limit ${inr(env.risk.maxPortfolioVega)})`);
  return out;
}

/** Sector bucket for concentration limits: all index products are one bucket; unmapped stocks are their own. */
export function sectorBucket(symbol: string): string {
  const upper = symbol.toUpperCase();
  return INDEX_UNDERLYINGS.has(upper) ? "INDEX" : sectorOf(upper) ?? upper;
}

/** V2.2 s9: live Upstox margin check helper for option / multi-leg entries; marks UNAVAILABLE if broker unverified. */
export async function verifyOrderMarginWithBroker(
  userId: string,
  legs: ReadonlyArray<{ instrumentKey: string; quantity: number; action: "BUY" | "SELL"; price?: number }>,
  opts: { plannedStopRisk?: number | null; portfolioExposure?: number | null; historicalEstimate?: number | null } = {}
) {
  const { verifyLiveMargin } = await import("./margin.service.js");
  return verifyLiveMargin(
    userId,
    legs.map((l) => ({
      instrument_key: l.instrumentKey,
      quantity: Math.abs(l.quantity),
      transaction_type: l.action,
      product: "D" as const,
      price: l.price,
    })),
    opts
  );
}

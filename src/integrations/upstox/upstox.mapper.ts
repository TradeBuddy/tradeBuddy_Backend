import type { HoldingDto, OrderDto, PositionDto, FundsDto } from "../../models/portfolio.model.js";
import type { MarketTick } from "../../models/market.model.js";
import { recordFrame } from "../../services/feedHealth.service.js";
import type {
  UpstoxProtoFeed,
  UpstoxProtoFeedResponse,
  UpstoxProtoLtpc,
  UpstoxProtoMarketOhlc,
  UpstoxCandleTuple,
  UpstoxFullQuote,
  UpstoxFundsResponse,
  UpstoxHolding,
  UpstoxOrder,
  UpstoxPosition,
} from "./upstox.types.js";

export interface NormalizedCandle {
  timestamp: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Raw as Upstox returns it (0 for non-derivatives) - callers mask by instrument type, same as live ticks. */
  openInterest: number;
}

/** [timestamp, open, high, low, close, volume, open_interest] */
export function mapCandleTuple(tuple: UpstoxCandleTuple): NormalizedCandle {
  const [timestamp, open, high, low, close, volume, openInterest] = tuple;

  return {
    timestamp: new Date(timestamp),
    open,
    high,
    low,
    close,
    volume: volume ?? 0,
    openInterest: openInterest ?? 0,
  };
}

interface DayOhlc {
  dayOpen: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  dayClose: number | null;
}

const EMPTY_DAY_OHLC: DayOhlc = { dayOpen: null, dayHigh: null, dayLow: null, dayClose: null };

function extractDayOhlc(marketOHLC: UpstoxProtoMarketOhlc | undefined): DayOhlc {
  const candle = marketOHLC?.ohlc?.find((c) => c.interval === "1d");

  if (!candle) {
    return EMPTY_DAY_OHLC;
  }

  return { dayOpen: candle.open, dayHigh: candle.high, dayLow: candle.low, dayClose: candle.close };
}

/**
 * Upstox's LTPC.cp is the previous trading day's closing price - the actual
 * baseline for change/changePercent. Not to be confused with the "1d"
 * interval OHLC candle's close above, which is today's own (still-forming)
 * close and is typically ~= ltp, not a useful comparison baseline.
 */
function extractPrevClose(ltpc: UpstoxProtoLtpc | undefined): number | null {
  return ltpc?.cp ?? null;
}

export function mapQuoteToTick(instrumentKey: string, quote: UpstoxFullQuote): MarketTick {
  const tick = mapQuote(instrumentKey, quote);
  recordFieldPresence("REST_QUOTE", tick);
  return tick;
}

function mapQuote(instrumentKey: string, quote: UpstoxFullQuote): MarketTick {
  return normalizeOptionAnalytics({
    instrumentKey,
    ltp: quote.last_price,
    bid: quote.depth?.buy?.[0]?.price ?? null,
    ask: quote.depth?.sell?.[0]?.price ?? null,
    bidQty: quote.depth?.buy?.[0]?.quantity ?? null,
    askQty: quote.depth?.sell?.[0]?.quantity ?? null,
    volume: quote.volume ?? null,
    oi: quote.oi ?? null,
    changeInOi: quote.net_change_oi ?? null,
    iv: quote.option_greeks?.iv ?? null,
    delta: quote.option_greeks?.delta ?? null,
    gamma: quote.option_greeks?.gamma ?? null,
    theta: quote.option_greeks?.theta ?? null,
    vega: quote.option_greeks?.vega ?? null,
    rho: quote.option_greeks?.rho ?? null,
    underlyingPrice: quote.underlying_spot_price ?? null,
    vwap: quote.average_price ?? null,
    totalBuyQty: quote.total_buy_quantity ?? null,
    totalSellQty: quote.total_sell_quantity ?? null,
    upperCircuit: quote.upper_circuit_limit ?? null,
    lowerCircuit: quote.lower_circuit_limit ?? null,
    capturedAt: quote.timestamp ? new Date(quote.timestamp) : new Date(),
  });
}

const EMPTY_TICK_FIELDS = {
  bid: null,
  ask: null,
  bidQty: null,
  askQty: null,
  volume: null,
  oi: null,
  // Not present anywhere in MarketDataFeedV3.proto - would require tracking
  // the previous session's OI ourselves to derive.
  changeInOi: null,
  iv: null,
  delta: null,
  gamma: null,
  theta: null,
  vega: null,
  rho: null,
  // The feed is per-instrument; an option's own tick carries no reference
  // to its underlying's spot price in this proto.
  underlyingPrice: null,
} as const;

function mapProtoFeedEntry(instrumentKey: string, feed: UpstoxProtoFeed, capturedAt: Date): MarketTick {
  const base: MarketTick = { instrumentKey, ltp: 0, capturedAt, ...EMPTY_TICK_FIELDS };

  if (feed.FeedUnion === "ltpc" && feed.ltpc) {
    return { ...base, ltp: feed.ltpc.ltp, prevClose: extractPrevClose(feed.ltpc) };
  }

  if (feed.FeedUnion === "firstLevelWithGreeks" && feed.firstLevelWithGreeks) {
    const leg = feed.firstLevelWithGreeks;

    return {
      ...base,
      ltp: leg.ltpc?.ltp ?? 0,
      bid: leg.firstDepth?.bidP ?? null,
      ask: leg.firstDepth?.askP ?? null,
      bidQty: leg.firstDepth?.bidQ ?? null,
      askQty: leg.firstDepth?.askQ ?? null,
      volume: leg.vtt ?? null,
      oi: leg.oi ?? null,
      iv: leg.iv ?? null,
      delta: leg.optionGreeks?.delta ?? null,
      gamma: leg.optionGreeks?.gamma ?? null,
      theta: leg.optionGreeks?.theta ?? null,
      vega: leg.optionGreeks?.vega ?? null,
      rho: leg.optionGreeks?.rho ?? null,
      prevClose: extractPrevClose(leg.ltpc),
    };
  }

  if (feed.FeedUnion === "fullFeed" && feed.fullFeed) {
    const { fullFeed } = feed;

    if (fullFeed.FullFeedUnion === "marketFF" && fullFeed.marketFF) {
      const market = fullFeed.marketFF;
      const levels = market.marketLevel?.bidAskQuote ?? [];
      const bestQuote = levels[0];

      return {
        ...base,
        ltp: market.ltpc?.ltp ?? 0,
        bid: bestQuote?.bidP ?? null,
        ask: bestQuote?.askP ?? null,
        bidQty: bestQuote?.bidQ ?? null,
        askQty: bestQuote?.askQ ?? null,
        depthBidQty: levels.length > 0 ? levels.reduce((sum, level) => sum + (level.bidQ ?? 0), 0) : null,
        depthAskQty: levels.length > 0 ? levels.reduce((sum, level) => sum + (level.askQ ?? 0), 0) : null,
        // proto3 defaults absent values to 0 - a 0 VWAP means "not sent".
        vwap: market.atp ? market.atp : null,
        totalBuyQty: market.tbq ?? null,
        totalSellQty: market.tsq ?? null,
        volume: market.vtt ?? null,
        oi: market.oi ?? null,
        iv: market.iv ?? null,
        delta: market.optionGreeks?.delta ?? null,
        gamma: market.optionGreeks?.gamma ?? null,
        theta: market.optionGreeks?.theta ?? null,
        vega: market.optionGreeks?.vega ?? null,
        rho: market.optionGreeks?.rho ?? null,
        ...extractDayOhlc(market.marketOHLC),
        prevClose: extractPrevClose(market.ltpc),
      };
    }

    if (fullFeed.FullFeedUnion === "indexFF" && fullFeed.indexFF) {
      return {
        ...base,
        ltp: fullFeed.indexFF.ltpc?.ltp ?? 0,
        ...extractDayOhlc(fullFeed.indexFF.marketOHLC),
        prevClose: extractPrevClose(fullFeed.indexFF.ltpc),
      };
    }
  }

  return base;
}

/**
 * The feed is decoded with proto3 defaults, so an option frame that carries
 * no analytics arrives as iv=0 and every Greek=0 - indistinguishable from a
 * real value unless we treat that all-zero signature as "missing". IV is a
 * decimal fraction everywhere in this system; a value above 3 (300%) can
 * only be a percentage and is rescaled.
 */
export function normalizeOptionAnalytics(tick: MarketTick): MarketTick {
  let iv = tick.iv;
  if (iv !== null && Number.isFinite(iv) && iv > 3) {
    iv = iv / 100;
  }
  if (iv !== null && !(iv > 0)) {
    iv = null;
  }

  const greeks = [tick.delta, tick.gamma, tick.theta, tick.vega, tick.rho];
  const allGreeksZero = greeks.every((value) => value === null || value === 0);
  if (allGreeksZero) {
    return { ...tick, iv, delta: null, gamma: null, theta: null, vega: null, rho: null };
  }

  return { ...tick, iv };
}

export function mapProtoFeedResponseToTicks(feedResponse: UpstoxProtoFeedResponse): MarketTick[] {
  const capturedAt = feedResponse.currentTs ? new Date(feedResponse.currentTs) : new Date();

  return Object.entries(feedResponse.feeds ?? {}).map(([instrumentKey, feed]) => {
    const tick = normalizeOptionAnalytics(mapProtoFeedEntry(instrumentKey, feed, capturedAt));
    recordFieldPresence(`${feed.FeedUnion ?? "unknown"}${feed.fullFeed?.FullFeedUnion ? `:${feed.fullFeed.FullFeedUnion}` : ""}`, tick);
    return tick;
  });
}

function recordFieldPresence(feedType: string, tick: MarketTick): void {
  recordFrame(feedType, {
    oi: (tick.oi ?? 0) > 0,
    iv: (tick.iv ?? 0) > 0,
    greeks: tick.delta !== null && tick.delta !== 0,
    vwap: (tick.vwap ?? 0) > 0,
    totalBuySell: (tick.totalBuyQty ?? 0) > 0 || (tick.totalSellQty ?? 0) > 0,
    depth: (tick.depthBidQty ?? 0) > 0 || (tick.depthAskQty ?? 0) > 0,
    dayOhlc: (tick.dayOpen ?? 0) > 0,
    prevClose: (tick.prevClose ?? 0) > 0,
    ...(feedType === "REST_QUOTE" ? { circuitLimits: (tick.upperCircuit ?? 0) > 0 && (tick.lowerCircuit ?? 0) > 0 } : {}),
  });
}

export function mapPositionToDto(position: UpstoxPosition): PositionDto {
  return {
    symbol: position.tradingsymbol,
    instrumentKey: position.instrument_token,
    side: position.quantity >= 0 ? "LONG" : "SHORT",
    quantity: Math.abs(position.quantity),
    avgPrice: position.average_price,
    ltp: position.last_price,
    pnl: position.pnl,
    product: position.product,
  };
}

export function mapHoldingToDto(holding: UpstoxHolding): HoldingDto {
  return {
    symbol: holding.tradingsymbol,
    instrumentKey: holding.instrument_token,
    quantity: holding.quantity,
    avgPrice: holding.average_price,
    ltp: holding.last_price,
    pnl: holding.pnl,
    currentValue: holding.quantity * holding.last_price,
  };
}

export function mapOrderToDto(order: UpstoxOrder): OrderDto {
  return {
    orderId: order.order_id,
    symbol: order.tradingsymbol,
    instrumentKey: order.instrument_token,
    side: order.transaction_type,
    orderType: order.order_type,
    quantity: order.quantity,
    price: order.price,
    status: order.status,
    placedAt: order.order_timestamp,
  };
}

export function mapFundsToDto(response: UpstoxFundsResponse): FundsDto {
  const equity = response.data.equity;

  return {
    availableMargin: equity.available_margin,
    usedMargin: equity.used_margin,
    totalMargin: equity.available_margin + equity.used_margin,
  };
}

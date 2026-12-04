/**
 * PREV_CLOSE = vs the previous session's closing OI (the exchange convention);
 * BROKER = the broker's own net change; SESSION_OPEN = vs the first OI seen
 * at the open (only when first seen within the opening minutes); UNKNOWN =
 * no trustworthy baseline yet (changeInOi is null, never a silent 0).
 */
export type ChangeInOiSource = "PREV_CLOSE" | "BROKER" | "SESSION_OPEN" | "UNKNOWN";

export interface MarketSnapshotDto {
  instrumentKey: string;
  symbol: string;
  ltp: number;
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  volume: number | null;
  oi: number | null;
  changeInOi: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  rho: number | null;
  underlyingPrice: number | null;
  dayOpen: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  dayClose: number | null;
  /** Previous trading day's closing price (Upstox LTPC.cp) - the actual baseline for change/changePercent, distinct from dayClose (today's live/forming close). */
  prevClose: number | null;
  /** ltp - prevClose. Null when there's no previous close to compare against. */
  change: number | null;
  /** change as a percentage of prevClose. Null when there's no previous close to compare against. */
  changePercent: number | null;
  timestamp: string;
  /** Per-field freshness - see MarketTick. */
  quoteTimestamp?: string;
  oiTimestamp?: string;
  changeInOiSource?: ChangeInOiSource;
  /** LIVE = held feed tick; SNAPSHOT = last persisted DB row (may be from an earlier session). */
  source?: "LIVE" | "SNAPSHOT";
  /** True whenever this price must not be presented as live (feed down, tick too old, or a DB fallback). */
  stale?: boolean;
}

/**
 * Internal representation of a single normalized tick, produced by the
 * Upstox mapper and consumed by the in-memory market state processor.
 * dayOpen/High/Low/Close come from the feed's own daily OHLC candle - kept
 * in-memory only (not persisted to MarketSnapshot) since they're used for
 * live support/resistance and breakout detection (marketRegime.service.ts),
 * not historical analysis.
 */
export interface MarketTick {
  instrumentKey: string;
  ltp: number;
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  volume: number | null;
  oi: number | null;
  changeInOi: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  rho: number | null;
  underlyingPrice: number | null;
  dayOpen?: number | null;
  dayHigh?: number | null;
  dayLow?: number | null;
  dayClose?: number | null;
  /** Previous trading day's closing price (Upstox LTPC.cp), not the "1d" OHLC candle's close above. */
  prevClose?: number | null;
  /** Session VWAP (the feed's average traded price). */
  vwap?: number | null;
  /** Total pending buy / sell quantity across the order book. */
  totalBuyQty?: number | null;
  totalSellQty?: number | null;
  /** Summed quantity across the visible depth levels (up to 5). */
  depthBidQty?: number | null;
  depthAskQty?: number | null;
  /** Exchange price band, from the REST quote (the stream doesn't carry it). */
  upperCircuit?: number | null;
  lowerCircuit?: number | null;
  /** Per-field freshness (Part 43): when the quote / OI / IV+Greeks were last actually updated - a price-only frame refreshes capturedAt but not these. */
  quoteAsOf?: Date;
  oiAsOf?: Date;
  greeksAsOf?: Date;
  /** How changeInOi was measured - vs the previous session's close, from the broker, or UNKNOWN (null value). */
  changeInOiSource?: ChangeInOiSource;
  /** Exchange/feed timestamp of the data itself. Freshness is measured from this. */
  capturedAt: Date;
  /** When this process received it - set by market.service's updateTicks. */
  receivedAt?: Date;
}

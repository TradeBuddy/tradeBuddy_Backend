import type { OIClassification } from "./futures.types.js";

export type ContractMonth = "CURRENT" | "NEXT" | "FAR";
export type FuturesSegment = "INDEX" | "STOCK";

/** Contract metadata - all from the synced instrument master, nothing hardcoded. */
export interface FuturesContractDto {
  instrumentKey: string;
  tradingSymbol: string;
  underlying: string;
  segment: FuturesSegment;
  exchange: string;
  contractMonth: ContractMonth;
  /** YYYY-MM-DD */
  expiry: string;
  /** Calendar days from now to expiry (15:30 IST), fractional. */
  calendarDaysToExpiry: number;
  lotSize: number;
  /** In rupees (the instrument master stores paise). */
  tickSize: number;
  spotInstrumentKey: string | null;
}

export interface DepthLevel {
  price: number;
  quantity: number;
  orders: number | null;
}

export interface FuturesQuoteDto extends FuturesContractDto {
  ltp: number;
  prevClose: number | null;
  change: number | null;
  changePct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  vwap: number | null;
  volume: number | null;
  oi: number | null;
  /** OI at the previous session's close (daily candle). Null until loaded or when unavailable. */
  prevDayOi: number | null;
  oiChange: number | null;
  oiChangePct: number | null;
  oiDayHigh: number | null;
  oiDayLow: number | null;
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  spreadPct: number | null;
  /** (total buy qty - total sell qty) / total, whole book. A noisy feature, not a direction call. */
  orderBookImbalance: number | null;
  depth: { buy: DepthLevel[]; sell: DepthLevel[] };
  upperCircuit: number | null;
  lowerCircuit: number | null;
  spot: number | null;
  basis: number | null;
  basisPct: number | null;
  annualisedBasisPct: number | null;
  /** Futures price used for basis: the book's MID while the market is open, else the last trade. Null with no basis. */
  basisPriceSource: "MID" | "LTP" | null;
  fairValue: number | null;
  fairValueDeviationPct: number | null;
  /** Dividend yield used for fair value (0 = not modelled). */
  dividendYieldAssumed: number;
  /** Why basis / fair value are null, when they are. */
  basisUnavailableReason: string | null;
  /** Daily buildup: price vs previous close, OI vs previous-day OI. */
  oiBuildup: OIClassification;
  /** Intraday buildup over the recent distinct OI observations. */
  intradayBuildup: { classification: OIClassification; persistence: number; confirmed: boolean };
  /** When the quote was taken (exchange snapshot time). */
  quoteTime: string | null;
  lastTradeTime: string | null;
  receivedAt: string;
  ageMs: number;
  fresh: boolean;
}

export interface FuturesUnderlyingDto {
  underlying: string;
  segment: FuturesSegment;
  spot: number | null;
  spotTime: string | null;
  /** 100 * next-month OI / (current + next OI). */
  rolloverPct: number | null;
  /** Next-month price - current-month price. */
  calendarSpread: number | null;
  contracts: FuturesQuoteDto[];
}

export interface FuturesMarketStatusDto {
  marketOpen: boolean;
  polling: boolean;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  pausedUntil: string | null;
  contractsTracked: number;
  quotesHeld: number;
  pollIntervalSeconds: number;
  /** Previous-day close/OI loading (needed for OI change and daily buildup). */
  prevDay: { loaded: number; total: number; loading: boolean; startsAt: string | null; retryAt: string | null };
}

export interface FuturesMarketDataDto {
  status: FuturesMarketStatusDto;
  underlyings: FuturesUnderlyingDto[];
}

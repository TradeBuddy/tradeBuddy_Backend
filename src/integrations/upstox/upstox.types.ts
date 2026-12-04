export interface UpstoxTokenResponse {
  access_token: string;
  extended_token?: string;
  token_type: string;
  expires_in?: number;
  /** Upstox's UCC - already present on the real token-exchange response, just not modeled/parsed until the Access Token Request flow needed it to correlate incoming tokens back to a TradeBuddy user. */
  user_id?: string;
}

/**
 * Body Upstox POSTs to the app's configured Notifier webhook endpoint once
 * a user approves an Access Token Request
 * (https://upstox.com/developer/api-documentation/appendix/notifier-webhook-endpoint/).
 * Upstox's docs don't publish a formal JSON schema for this payload or a
 * signature/HMAC header - this shape is the field set their own
 * documentation describes for this callback. The endpoint is documented as
 * requiring no authentication, so `client_id` is the only field this
 * integration can check the payload against.
 */
export interface UpstoxAccessTokenWebhookPayload {
  client_id: string;
  user_id: string;
  access_token: string;
  token_type?: string;
  /** Timestamp format isn't specified in Upstox's published docs - parsed defensively, never assumed. */
  expires_at?: string;
  issued_at?: string;
  message_type?: string;
}

/**
 * Response from `POST /v3/login/auth/token/request/{client_id}`
 * (https://upstox.com/developer/api-documentation/access-token-request/),
 * confirmed against Upstox's published example (JSON body `{"client_secret":
 * "..."}`, `Content-Type: application/json`). `authorization_expiry` is
 * their own documented wording for how long the approval window stays open
 * (until 3:30 AM the next day, or sooner if approved) - not modeled further
 * here since nothing in this integration currently reads it.
 */
export interface UpstoxAccessTokenRequestResponse {
  status: string;
  data: {
    authorization_expiry: string;
    notifier_url: string;
  };
}

export interface UpstoxQuoteOhlc {
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface UpstoxOptionGreeks {
  iv?: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  rho?: number;
}

export interface UpstoxFullQuote {
  instrument_token: string;
  last_price: number;
  volume?: number;
  oi?: number;
  net_change_oi?: number;
  ohlc?: UpstoxQuoteOhlc;
  depth?: {
    buy: Array<{ price: number; quantity: number }>;
    sell: Array<{ price: number; quantity: number }>;
  };
  option_greeks?: UpstoxOptionGreeks;
  underlying_spot_price?: number;
  timestamp?: string;
  average_price?: number;
  total_buy_quantity?: number;
  total_sell_quantity?: number;
  lower_circuit_limit?: number;
  upper_circuit_limit?: number;
}

export interface UpstoxFullQuoteResponse {
  status: string;
  data: Record<string, UpstoxFullQuote>;
}

export interface UpstoxPosition {
  instrument_token: string;
  tradingsymbol: string;
  quantity: number;
  average_price: number;
  last_price: number;
  pnl: number;
  product: string;
}

export interface UpstoxPositionsResponse {
  status: string;
  data: UpstoxPosition[];
}

export interface UpstoxHolding {
  instrument_token: string;
  tradingsymbol: string;
  quantity: number;
  average_price: number;
  last_price: number;
  pnl: number;
}

export interface UpstoxHoldingsResponse {
  status: string;
  data: UpstoxHolding[];
}

export interface UpstoxOrder {
  order_id: string;
  instrument_token: string;
  tradingsymbol: string;
  transaction_type: "BUY" | "SELL";
  order_type: string;
  quantity: number;
  price: number;
  status: string;
  order_timestamp: string;
}

export interface UpstoxOrdersResponse {
  status: string;
  data: UpstoxOrder[];
}

export interface UpstoxFundsSegment {
  available_margin: number;
  used_margin: number;
}

export interface UpstoxFundsResponse {
  status: string;
  data: {
    equity: UpstoxFundsSegment;
    commodity?: UpstoxFundsSegment;
  };
}

/**
 * Upstox's historical/intraday candle APIs return each candle as a tuple,
 * not an object: [timestamp, open, high, low, close, volume, open_interest].
 */
export type UpstoxCandleTuple = [string, number, number, number, number, number, number];

export interface UpstoxHistoricalCandleResponse {
  status: string;
  data: {
    candles: UpstoxCandleTuple[];
  };
}

export interface UpstoxWsAuthorizeResponse {
  status: string;
  data: {
    authorized_redirect_uri: string;
  };
}

/**
 * Shapes below mirror MarketDataFeedV3.proto (Upstox's V3 market-data-feed
 * websocket, which streams protobuf-encoded binary frames) after decoding
 * with `FeedResponseType.toObject(msg, { oneofs: true })`. The `*Union`
 * fields are protobufjs's virtual oneof-case markers, naming which of the
 * sibling fields is actually populated.
 */
export interface UpstoxProtoQuote {
  bidQ: number;
  bidP: number;
  askQ: number;
  askP: number;
}

export interface UpstoxProtoLtpc {
  ltp: number;
  ltt: number;
  ltq: number;
  cp: number;
}

export interface UpstoxProtoOptionGreeks {
  delta: number;
  theta: number;
  gamma: number;
  vega: number;
  rho: number;
}

export interface UpstoxProtoOhlcCandle {
  interval: string;
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
  ts: number;
}

export interface UpstoxProtoMarketOhlc {
  ohlc?: UpstoxProtoOhlcCandle[];
}

export interface UpstoxProtoMarketFullFeed {
  ltpc?: UpstoxProtoLtpc;
  marketLevel?: { bidAskQuote: UpstoxProtoQuote[] };
  optionGreeks?: UpstoxProtoOptionGreeks;
  marketOHLC?: UpstoxProtoMarketOhlc;
  /** Average traded price - the session VWAP. */
  atp?: number;
  vtt?: number;
  oi?: number;
  iv?: number;
  /** Total buy / sell quantity pending in the book. */
  tbq?: number;
  tsq?: number;
}

export interface UpstoxProtoIndexFullFeed {
  ltpc?: UpstoxProtoLtpc;
  marketOHLC?: UpstoxProtoMarketOhlc;
}

export interface UpstoxProtoFullFeed {
  FullFeedUnion?: "marketFF" | "indexFF";
  marketFF?: UpstoxProtoMarketFullFeed;
  indexFF?: UpstoxProtoIndexFullFeed;
}

export interface UpstoxProtoFirstLevelWithGreeks {
  ltpc?: UpstoxProtoLtpc;
  firstDepth?: UpstoxProtoQuote;
  optionGreeks?: UpstoxProtoOptionGreeks;
  vtt?: number;
  oi?: number;
  iv?: number;
}

export interface UpstoxProtoFeed {
  FeedUnion?: "ltpc" | "fullFeed" | "firstLevelWithGreeks";
  ltpc?: UpstoxProtoLtpc;
  fullFeed?: UpstoxProtoFullFeed;
  firstLevelWithGreeks?: UpstoxProtoFirstLevelWithGreeks;
}

export interface UpstoxProtoFeedResponse {
  type: string;
  feeds: Record<string, UpstoxProtoFeed>;
  currentTs: number;
}

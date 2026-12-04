export interface CandleDto {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  openInterest: number | null;
}

export interface CandleQuery {
  instrumentKey: string;
  interval: string;
  /** Days of history to return, capped server-side at env.candle.userMaxDays regardless of what's requested. */
  days?: number;
}

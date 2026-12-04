/**
 * Futures module - core types (spec §6). The prediction (signal), the position it would open (direction) and the
 * order side are deliberately separate things: a SELL order can open a SHORT or close a LONG.
 *
 * Plain futures have no CE/PE or strike. Payoff is linear; positions carry margin, daily MTM and contract expiry.
 */

export enum FuturesSignal {
  BUY = "BUY",
  SELL = "SELL",
  NO_TRADE = "NO_TRADE",
}

export enum FuturesPositionDirection {
  LONG = "LONG",
  SHORT = "SHORT",
}

export enum FuturesOrderSide {
  BUY = "BUY",
  SELL = "SELL",
}

/** LONG opens with BUY and exits with SELL; SHORT opens with SELL and exits with BUY. */
export const ENTRY_SIDE: Readonly<Record<FuturesPositionDirection, FuturesOrderSide>> = {
  [FuturesPositionDirection.LONG]: FuturesOrderSide.BUY,
  [FuturesPositionDirection.SHORT]: FuturesOrderSide.SELL,
};
export const EXIT_SIDE: Readonly<Record<FuturesPositionDirection, FuturesOrderSide>> = {
  [FuturesPositionDirection.LONG]: FuturesOrderSide.SELL,
  [FuturesPositionDirection.SHORT]: FuturesOrderSide.BUY,
};

/** The position a signal would open; NO_TRADE opens nothing. */
export function directionForSignal(signal: FuturesSignal): FuturesPositionDirection | null {
  if (signal === FuturesSignal.BUY) return FuturesPositionDirection.LONG;
  if (signal === FuturesSignal.SELL) return FuturesPositionDirection.SHORT;
  return null;
}

/** Price/OI buildup classification (spec §13). Describes positioning change; it is not proof of who bought or sold. */
export enum OIClassification {
  LONG_BUILDUP = "LONG_BUILDUP",
  SHORT_BUILDUP = "SHORT_BUILDUP",
  SHORT_COVERING = "SHORT_COVERING",
  LONG_UNWINDING = "LONG_UNWINDING",
  ACCUMULATION_UNCERTAIN = "ACCUMULATION_UNCERTAIN",
  POSITION_REDUCTION = "POSITION_REDUCTION",
  NEUTRAL = "NEUTRAL",
  UNAVAILABLE = "UNAVAILABLE",
}

/** One closed candle. `time` = bar open time, epoch ms. Volume/OI are null where the source has none (e.g. index spot). */
export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  oi?: number | null;
}

/**
 * An indicator series aligned 1:1 with its input bars. `null` = not available at that bar (warm-up not complete,
 * zero denominator, or missing input) - never a placeholder value.
 */
export type Series = Array<number | null>;

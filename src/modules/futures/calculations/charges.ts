import { roundMoney } from "./core.js";

/**
 * Futures transaction charges for one fill. Rates live in versioned config (futures.radar -> charges) and must be
 * kept current by an admin; they are NOT asserted here as the current statutory rates.
 */
export interface FuturesChargeRates {
  /** Flat brokerage per executed order, in rupees. */
  brokeragePerOrder: number;
  /** Percent of turnover. */
  sttSellPercent: number;
  exchangeTxnPercent: number;
  sebiFeePercent: number;
  stampDutyBuyPercent: number;
  gstPercent: number;
}

export interface ChargeBreakdown {
  brokerage: number;
  stt: number;
  exchange: number;
  sebi: number;
  stampDuty: number;
  gst: number;
  total: number;
}

/** Charges for one order of `side` with the given turnover (price x quantity). */
export function orderCharges(side: "BUY" | "SELL", turnover: number, r: FuturesChargeRates): ChargeBreakdown {
  const brokerage = turnover > 0 ? r.brokeragePerOrder : 0;
  const exchange = (turnover * r.exchangeTxnPercent) / 100;
  const sebi = (turnover * r.sebiFeePercent) / 100;
  const stt = side === "SELL" ? (turnover * r.sttSellPercent) / 100 : 0;
  const stampDuty = side === "BUY" ? (turnover * r.stampDutyBuyPercent) / 100 : 0;
  const gst = ((brokerage + exchange + sebi) * r.gstPercent) / 100;
  return { brokerage, stt, exchange, sebi, stampDuty, gst, total: brokerage + stt + exchange + sebi + stampDuty + gst };
}

/** Entry + exit charges for a futures round trip (LONG: buy then sell; SHORT: sell then buy), rounded to paise. */
export function roundTripCharges(direction: "LONG" | "SHORT", entryPrice: number, exitPrice: number, quantity: number, r: FuturesChargeRates): number {
  const entrySide = direction === "LONG" ? "BUY" : "SELL";
  const exitSide = direction === "LONG" ? "SELL" : "BUY";
  return roundMoney(orderCharges(entrySide, entryPrice * quantity, r).total + orderCharges(exitSide, exitPrice * quantity, r).total);
}

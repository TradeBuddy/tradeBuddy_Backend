import type { StrategyLegDto } from "../models/strategy.model.js";
import { isTradingDay, previousTradingDay } from "./exchangeCalendar.js";

/**
 * Contract integrity for locked positions - pure functions.
 * - At lock: the legs must form one valuable position (same lot size, complete contract fields) and match the
 *   exchange's instrument master; a mismatched contract would be priced and alerted as a position that doesn't exist.
 * - While monitoring: contract changes after the lock (lot-size adjustment, delisting, re-struck contracts) pause
 *   the P&L rules instead of producing confident numbers from stale terms.
 */

/** The instrument master's view of one contract. `expiry` is the IST date (YYYY-MM-DD). */
export interface InstrumentMeta {
  instrumentKey: string;
  strike: number | null;
  optionType: string | null;
  expiry: string | null;
  lotSize: number;
  isActive: boolean;
}

const legName = (leg: Pick<StrategyLegDto, "action" | "strike" | "optionType">, i: number) => `leg ${i + 1} (${leg.action} ${leg.strike} ${leg.optionType})`;
const sameNumber = (a: number, b: number) => Math.abs(a - b) < 0.001;

/** Why these legs can't be valued as one position - empty when they can. Stock (EQ) legs are not checked here. */
export function legConsistencyIssues(legs: StrategyLegDto[]): string[] {
  const options = legs.map((leg, i) => ({ leg, i })).filter(({ leg }) => leg.optionType !== "EQ");
  const issues: string[] = [];
  for (const { leg, i } of options) {
    if (!leg.instrumentKey) issues.push(`${legName(leg, i)} has no instrument key`);
    if (!(Number.isFinite(leg.strike) && leg.strike > 0)) issues.push(`leg ${i + 1} has no valid strike`);
    if (leg.optionType !== "CE" && leg.optionType !== "PE") issues.push(`leg ${i + 1} is neither a call nor a put`);
    if (leg.action !== "BUY" && leg.action !== "SELL") issues.push(`leg ${i + 1} has no side`);
    if (!/^\d{4}-\d{2}-\d{2}/.test(String(leg.expiry ?? ""))) issues.push(`${legName(leg, i)} has no valid expiry`);
    if (!(Number.isInteger(leg.lotSize) && leg.lotSize > 0)) issues.push(`${legName(leg, i)} has no valid lot size`);
  }
  const lotSizes = [...new Set(options.map(({ leg }) => leg.lotSize))];
  if (lotSizes.length > 1) issues.push(`the legs have different lot sizes (${lotSizes.join(" / ")}), so they can't be valued as one position`);
  return issues;
}

/** A leg against the instrument master - null when it matches, or when the contract is unknown to the master. */
export function contractMismatch(leg: StrategyLegDto, index: number, meta: InstrumentMeta | undefined): string | null {
  if (!meta || leg.optionType === "EQ") return null;
  const diffs: string[] = [];
  if (meta.strike !== null && !sameNumber(meta.strike, leg.strike)) diffs.push(`strike ${meta.strike} on the exchange vs ${leg.strike}`);
  if (meta.optionType && meta.optionType !== leg.optionType) diffs.push(`type ${meta.optionType} vs ${leg.optionType}`);
  if (meta.expiry && meta.expiry !== String(leg.expiry).slice(0, 10)) diffs.push(`expiry ${meta.expiry} vs ${String(leg.expiry).slice(0, 10)}`);
  if (meta.lotSize > 0 && meta.lotSize !== leg.lotSize) diffs.push(`lot size ${meta.lotSize} vs ${leg.lotSize}`);
  return diffs.length ? `${legName(leg, index)} doesn't match its exchange contract ${leg.instrumentKey}: ${diffs.join(", ")}` : null;
}

/** An expiry date on which the exchange doesn't trade - the contract normally expires the trading day before. */
export function expiryCalendarIssue(expiry: string): string | null {
  const date = String(expiry).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isTradingDay(date)) return null;
  return `expiry ${date} is not a trading day in the exchange calendar - such contracts normally expire on ${previousTradingDay(date)}; check it with your broker`;
}

/** Contract changes since the lock - each one pauses the P&L rules for the position. */
export function contractDriftIssues(legs: StrategyLegDto[], metas: Map<string, InstrumentMeta>, now: number): string[] {
  const issues: string[] = [];
  legs.forEach((leg, i) => {
    if (leg.optionType === "EQ") return;
    const meta = metas.get(leg.instrumentKey);
    if (!meta) return;
    const expired = Date.parse(`${String(leg.expiry).slice(0, 10)}T10:00:00.000Z`) <= now;
    if (meta.lotSize > 0 && meta.lotSize !== leg.lotSize) issues.push(`${legName(leg, i)}: lot size changed ${leg.lotSize} -> ${meta.lotSize} (contract adjustment)`);
    if (meta.strike !== null && !sameNumber(meta.strike, leg.strike)) issues.push(`${legName(leg, i)}: the exchange now lists strike ${meta.strike} (contract adjusted)`);
    if (!meta.isActive && !expired) issues.push(`${legName(leg, i)}: the contract is no longer active on the exchange`);
  });
  const calendar = legs.find((leg) => leg.optionType !== "EQ") ? expiryCalendarIssue(String(legs.find((leg) => leg.optionType !== "EQ")!.expiry)) : null;
  if (calendar) issues.push(calendar);
  return issues;
}

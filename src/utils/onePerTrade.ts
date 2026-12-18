import { istDateKey } from "./marketHours.js";

/**
 * The radar stores a new row each time a setup's strikes change, so one trade can be dozens of rows that all settle on
 * the same price. Statistics must count it once: the first version seen per underlying + strategy + expiry day (the
 * same rule as getOutcomeStats). Keeps the input order.
 */
export function onePerTrade<T extends { underlyingSymbol: string; strategy: string; expiry: Date; generatedAt: Date }>(rows: T[]): T[] {
  const first = new Map<string, T>();
  for (const row of rows) {
    const key = `${row.underlyingSymbol}|${row.strategy}|${istDateKey(row.expiry)}`;
    const kept = first.get(key);
    if (!kept || row.generatedAt < kept.generatedAt) first.set(key, row);
  }
  const keep = new Set(first.values());
  return rows.filter((row) => keep.has(row));
}

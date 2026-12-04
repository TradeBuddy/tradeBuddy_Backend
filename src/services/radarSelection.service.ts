import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as radarSelectionRepository from "../repositories/radarSelection.repository.js";
import { AppError, BadRequestError } from "../utils/errors.js";
import { isSchemaCurrent } from "./schemaState.js";
import type { RadarSelectionDto, RadarSelectionInput, RadarUniverseItemDto } from "../models/radarSelection.model.js";

/**
 * Per-user Opportunity Radar stock selection. The radar keeps scanning every tracked underlying for everyone - a
 * selection only narrows what one user's Radar shows, so changing it never restarts or reshapes the scan. Stored by
 * canonical instrument key; each user reads and writes only their own row (the user id comes from the auth token).
 */

const UNIVERSE_TTL_MS = 5 * 60_000;
let universeCache: { at: number; items: RadarUniverseItemDto[] } | null = null;

class SelectionUnavailableError extends AppError {
  constructor() {
    super("Saving a radar stock selection is unavailable until the database migrations are applied", 503, "SCHEMA_OUTDATED");
  }
}

/** Drop the cached universe - after an instrument sync (server.ts), and in tests. */
export function resetUniverseCache(): void {
  universeCache = null;
}

/**
 * Every underlying the radar scans (core indices + tracked equities), one row per symbol, indices first - the same
 * set the scanner reads (radar.service scanRadarNow), so the picker can't offer a stock that never appears.
 */
export async function getUniverse(now = Date.now()): Promise<RadarUniverseItemDto[]> {
  if (universeCache && now - universeCache.at < UNIVERSE_TTL_MS) return universeCache.items;
  const tracked = await instrumentRepository.findTrackedUnderlyings();
  const bySymbol = new Map<string, RadarUniverseItemDto>();
  for (const instrument of tracked) {
    const symbol = (instrument.underlyingSymbol ?? instrument.symbol).toUpperCase();
    if (bySymbol.has(symbol)) continue;
    bySymbol.set(symbol, { instrumentKey: instrument.instrumentKey, symbol, name: instrument.name, kind: String(instrument.instrumentType) === "INDEX" ? "INDEX" : "STOCK" });
  }
  const items = [...bySymbol.values()].sort((a, b) => (a.kind === b.kind ? a.symbol.localeCompare(b.symbol) : a.kind === "INDEX" ? -1 : 1));
  universeCache = { at: now, items };
  return items;
}

function toDto(mode: "ALL" | "CUSTOM", instrumentKeys: string[], universe: RadarUniverseItemDto[], updatedAt: Date | null): RadarSelectionDto {
  const byKey = new Map(universe.map((item) => [item.instrumentKey, item.symbol]));
  // A key whose instrument is no longer tracked is kept (it may come back) but has no row to show.
  const symbols = instrumentKeys.map((key) => byKey.get(key)).filter((symbol): symbol is string => Boolean(symbol));
  return { mode, instrumentKeys, symbols, updatedAt: updatedAt?.toISOString() ?? null };
}

/** The caller's selection - ALL until they save one (also while the migration isn't applied). */
export async function getSelection(userId: string): Promise<RadarSelectionDto> {
  const universe = await getUniverse();
  if (!isSchemaCurrent()) return toDto("ALL", [], universe, null);
  const row = await radarSelectionRepository.findByUser(userId);
  if (!row) return toDto("ALL", [], universe, null);
  return toDto(row.mode === "CUSTOM" ? "CUSTOM" : "ALL", row.instrumentKeys, universe, row.updatedAt);
}

/**
 * Saves the caller's selection. Every key must be a tracked underlying (an unknown one is rejected, not silently
 * dropped); duplicates are removed. CUSTOM with no keys is valid and shows nothing. ALL clears the list.
 */
export async function saveSelection(userId: string, input: RadarSelectionInput): Promise<RadarSelectionDto> {
  if (!isSchemaCurrent()) throw new SelectionUnavailableError();
  const universe = await getUniverse();
  const known = new Set(universe.map((item) => item.instrumentKey));
  const keys = input.mode === "ALL" ? [] : [...new Set(input.instrumentKeys)];
  const unknown = keys.filter((key) => !known.has(key));
  if (unknown.length) throw new BadRequestError(`Not tracked by the radar: ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ` and ${unknown.length - 5} more` : ""}`);
  const row = await radarSelectionRepository.upsert(userId, { mode: input.mode, instrumentKeys: keys });
  selectedSymbolsCache.delete(userId);
  return toDto(input.mode, row.instrumentKeys, universe, row.updatedAt);
}

/** Alerts about the whole market (VIX, events, safe mode) carry this instead of a stock. */
export const MARKET_WIDE = "MARKET";
const SELECTED_SYMBOLS_TTL_MS = 60_000;
const selectedSymbolsCache = new Map<string, { at: number; symbols: Promise<Set<string> | null> }>();

/**
 * The stocks a user picked for their Radar - null for ALL (every stock). Cached a minute per user and dropped on
 * save, since every radar alert asks it for every connected user. A lookup failure means ALL: a user is never cut
 * off from alerts by a database hiccup.
 */
export function selectedSymbols(userId: string, now = Date.now()): Promise<Set<string> | null> {
  const hit = selectedSymbolsCache.get(userId);
  if (hit && now - hit.at < SELECTED_SYMBOLS_TTL_MS) return hit.symbols;
  const symbols = getSelection(userId)
    .then((selection) => (selection.mode === "CUSTOM" ? new Set(selection.symbols) : null))
    .catch(() => null);
  selectedSymbolsCache.set(userId, { at: now, symbols });
  return symbols;
}

/** Whether an alert is for this user: market-wide ones always are, a stock's only when it's on their Radar. */
export function alertConcerns(alert: { underlyingSymbol: string }, symbols: Set<string> | null): boolean {
  return symbols === null || alert.underlyingSymbol === MARKET_WIDE || symbols.has(alert.underlyingSymbol);
}

/** Test hook. */
export function resetSelectedSymbolsCache(): void {
  selectedSymbolsCache.clear();
}

/**
 * Small shared lookups the tick-level trigger engine needs without importing
 * the services that populate them (which would create an import cycle):
 * option instrument -> underlying symbol, underlying instrument -> symbol,
 * and the support/resistance levels the last evaluation used.
 */
const optionUnderlying = new Map<string, string>();
const underlyingSymbolByKey = new Map<string, string>();
const underlyingKeyBySymbol = new Map<string, string>();
const knownLevels = new Map<string, { support: number | null; resistance: number | null }>();

export function registerOptionUnderlying(instrumentKey: string, underlyingSymbol: string): void {
  optionUnderlying.set(instrumentKey, underlyingSymbol);
}

export function underlyingForOption(instrumentKey: string): string | undefined {
  return optionUnderlying.get(instrumentKey);
}

export function registerUnderlying(instrumentKey: string, symbol: string): void {
  underlyingSymbolByKey.set(instrumentKey, symbol);
  underlyingKeyBySymbol.set(symbol.toUpperCase(), instrumentKey);
}

export function keyForUnderlyingSymbol(symbol: string): string | undefined {
  return underlyingKeyBySymbol.get(symbol.toUpperCase());
}

export function symbolForUnderlyingKey(instrumentKey: string): string | undefined {
  return underlyingSymbolByKey.get(instrumentKey);
}

export function setKnownLevels(symbol: string, support: number | null, resistance: number | null): void {
  knownLevels.set(symbol, { support, resistance });
}

export function getKnownLevels(symbol: string): { support: number | null; resistance: number | null } | undefined {
  return knownLevels.get(symbol);
}

/** Every underlying symbol registered for triggers. */
export function allUnderlyingSymbols(): string[] {
  return [...new Set(underlyingSymbolByKey.values())];
}

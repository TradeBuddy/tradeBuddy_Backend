/** Whether a market event applies to this underlying: explicitly listed, a broad "MARKET" event, or untagged (treated as market-wide - fail safe). */
export function eventAffects(event: { marketsAffected?: string[] }, underlyingSymbol: string): boolean {
  const markets = event.marketsAffected ?? [];
  return markets.length === 0 || markets.includes("MARKET") || markets.includes(underlyingSymbol.toUpperCase());
}

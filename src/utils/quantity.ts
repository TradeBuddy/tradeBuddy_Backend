/**
 * Upstox's OI values arrive in raw quantity (shares), but every Indian
 * retail platform (Groww, Zerodha, etc.) displays Open Interest in lots
 * (number of contracts) - dividing by the exchange lot size is what
 * reconciles our numbers with what users see elsewhere.
 */
export function toLots(quantity: number | null, lotSize: number): number | null {
  if (quantity === null) {
    return null;
  }
  return lotSize > 0 ? Math.round(quantity / lotSize) : quantity;
}

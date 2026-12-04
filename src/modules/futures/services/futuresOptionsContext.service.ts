import { logger } from "../../../utils/logger.js";
import { getIndiaVixDetails, getMarketRegime } from "../../../services/marketRegime.service.js";

/**
 * Read-only Options context for the Futures Radar (Rulebook V4 §14): put/call ratio and today's option OI flow for the
 * index underlyings, and India VIX. It only CALLS the shared market-regime service (which keeps its own chain cache) -
 * nothing in the Options module is changed - and caches the reading here so a radar cycle never adds chain fetches.
 * Any failure leaves the reading unavailable; it is never guessed.
 */

export interface OptionsContext { putCallRatio: number | null; oiFlowRatio: number | null; averageIv: number | null; at: number }
export interface VixContext { current: number; changePercent: number | null; trend: "RISING" | "FALLING" | "STABLE"; at: number }

const TTL_MS = 5 * 60_000;
const OPTION_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY"]);
const optionsCache = new Map<string, OptionsContext | null>();
const optionsAt = new Map<string, number>();
let vixCache: VixContext | null = null;
let vixAt = 0;

export async function optionsContextFor(underlying: string, now = Date.now()): Promise<OptionsContext | null> {
  if (!OPTION_UNDERLYINGS.has(underlying)) return null;
  if (now - (optionsAt.get(underlying) ?? 0) < TTL_MS) return optionsCache.get(underlying) ?? null;
  optionsAt.set(underlying, now);
  try {
    const r = await getMarketRegime(underlying);
    const v: OptionsContext = { putCallRatio: r.indicators.putCallRatio ?? null, oiFlowRatio: r.indicators.oiFlowRatio ?? null, averageIv: r.indicators.averageIv ?? null, at: now };
    optionsCache.set(underlying, v);
    return v;
  } catch (error) {
    logger.debug({ error, underlying }, "Futures options context unavailable");
    optionsCache.set(underlying, null);
    return null;
  }
}

export async function vixContext(now = Date.now()): Promise<VixContext | null> {
  if (now - vixAt < TTL_MS) return vixCache;
  vixAt = now;
  try {
    const d = await getIndiaVixDetails();
    vixCache = d ? { current: d.current, changePercent: d.changePercent, trend: d.trend, at: now } : null;
  } catch (error) {
    logger.debug({ error }, "Futures VIX context unavailable");
    vixCache = null;
  }
  return vixCache;
}

/** Test hook. */
export function resetOptionsContext(): void {
  optionsCache.clear();
  optionsAt.clear();
  vixCache = null;
  vixAt = 0;
}

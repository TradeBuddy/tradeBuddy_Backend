import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketService from "./market.service.js";
import { env } from "../config/env.js";
import { getCorrelatedPeers } from "./peerGroups.service.js";

/**
 * Sector context (audit §§12, 18, 26): how a stock's peer group is moving
 * right now - the median intraday change and breadth of the tracked members
 * with fresh ticks. Used for CONFIRMATION / CONFLICT assessment only; like
 * every other unvalidated input, it can hold a setup back but never push
 * one forward.
 */
export const SECTORS: Record<string, string[]> = {
  BANK: ["HDFCBANK", "ICICIBANK", "SBIN", "KOTAKBANK", "AXISBANK", "INDUSINDBK", "BANKBARODA", "PNB", "FEDERALBNK", "IDFCFIRSTB", "AUBANK", "BANKNIFTY"],
  FINANCIALS: ["BAJFINANCE", "BAJAJFINSV", "HDFCLIFE", "SBILIFE", "ICICIPRULI", "CHOLAFIN", "SHRIRAMFIN", "MUTHOOTFIN", "FINNIFTY"],
  IT: ["TCS", "INFY", "WIPRO", "HCLTECH", "TECHM", "LTIM", "MPHASIS", "COFORGE", "PERSISTENT"],
  AUTO: ["MARUTI", "M&M", "TATAMOTORS", "BAJAJ-AUTO", "HEROMOTOCO", "EICHERMOT", "TVSMOTOR", "ASHOKLEY"],
  PHARMA: ["SUNPHARMA", "DRREDDY", "CIPLA", "DIVISLAB", "LUPIN", "AUROPHARMA", "ZYDUSLIFE"],
  FMCG: ["HINDUNILVR", "ITC", "NESTLEIND", "BRITANNIA", "DABUR", "TATACONSUM", "GODREJCP"],
  ENERGY: ["RELIANCE", "ONGC", "BPCL", "IOC", "NTPC", "POWERGRID", "TATAPOWER", "COALINDIA", "GAIL"],
  METALS: ["TATASTEEL", "JSWSTEEL", "HINDALCO", "VEDL", "SAIL", "JINDALSTEL", "NMDC"],
};

/** SECTOR_MAP_JSON (env) overrides the built-in map without a deploy; invalid JSON falls back to it. */
function sectorMap(): Record<string, string[]> {
  if (!env.sectorMapJson) return SECTORS;
  try {
    const parsed = JSON.parse(env.sectorMapJson) as Record<string, string[]>;
    return parsed && typeof parsed === "object" ? parsed : SECTORS;
  } catch {
    return SECTORS;
  }
}
const ACTIVE_SECTORS = sectorMap();
const SECTOR_OF = new Map(Object.entries(ACTIVE_SECTORS).flatMap(([sector, members]) => members.map((member) => [member.toUpperCase(), sector] as const)));

export interface SectorRead {
  sector: string;
  /** CORRELATION = peers from recent return correlation; STATIC = the configured sector map. */
  source?: "CORRELATION" | "STATIC";
  peers?: string[];
  membersLive: number;
  medianChangePercent: number;
  /** Share of live members up on the day. */
  breadth: number;
  direction: "UP" | "DOWN" | "FLAT";
}

const MAX_TICK_AGE_MS = 60_000;
let keysBySymbol: Map<string, string> | null = null;
let keysLoadedAt = 0;

async function instrumentKeys(): Promise<Map<string, string>> {
  if (!keysBySymbol || Date.now() - keysLoadedAt > 10 * 60_000) {
    const tracked = await instrumentRepository.findTrackedUnderlyings();
    keysBySymbol = new Map(tracked.map((instrument) => [instrument.underlyingSymbol ?? instrument.symbol, instrument.instrumentKey]));
    keysLoadedAt = Date.now();
  }
  return keysBySymbol;
}

/** Pure: sector read from members' intraday changes (%). Needs at least 3 live members. */
export function summarizeSector(sector: string, changes: number[]): SectorRead | null {
  if (changes.length < 3) return null;
  const sorted = [...changes].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const breadth = changes.filter((change) => change > 0).length / changes.length;
  const direction = median > 0.15 && breadth >= 0.6 ? "UP" : median < -0.15 && breadth <= 0.4 ? "DOWN" : "FLAT";
  return { sector, membersLive: changes.length, medianChangePercent: Math.round(median * 100) / 100, breadth: Math.round(breadth * 100) / 100, direction };
}

export async function getSectorRead(symbol: string, now = Date.now()): Promise<SectorRead | null> {
  const upper = symbol.toUpperCase();
  // Prefer peers that have actually traded together recently; fall back to the configured map.
  const correlated = getCorrelatedPeers(upper);
  const staticSector = SECTOR_OF.get(upper);
  const peers = correlated.length >= 3 ? correlated.map((peer) => peer.symbol) : staticSector ? ACTIVE_SECTORS[staticSector].filter((member) => member.toUpperCase() !== upper) : [];
  if (peers.length === 0) return null;
  try {
    const keys = await instrumentKeys();
    const changes: number[] = [];
    for (const member of peers) {
      const key = keys.get(member);
      const tick = key ? marketService.getCurrentTick(key) : undefined;
      if (!tick?.dayOpen || now - tick.capturedAt.getTime() > MAX_TICK_AGE_MS) continue;
      changes.push(((tick.ltp - tick.dayOpen) / tick.dayOpen) * 100);
    }
    const read = summarizeSector(correlated.length >= 3 ? `${upper} peers` : (staticSector as string), changes);
    return read ? { ...read, source: correlated.length >= 3 ? "CORRELATION" : "STATIC", peers } : null;
  } catch {
    return null;
  }
}

const INDEX_GROUP = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"];
const MAX_PEERS = 8;

export interface PeerGroup {
  symbol: string;
  /** Sector name, "INDICES", or null when the symbol has no known peers. */
  group: string | null;
  source: "CORRELATION" | "STATIC" | "INDICES" | null;
  peers: string[];
}

/**
 * Who a symbol trades with - for navigating between related option chains.
 * Indices list the other indices; a stock prefers peers that actually moved
 * with it recently (same rule as getSectorRead), else its configured sector.
 */
export function getPeerGroup(symbol: string): PeerGroup {
  const upper = symbol.toUpperCase();
  if (INDEX_GROUP.includes(upper)) return { symbol: upper, group: "INDICES", source: "INDICES", peers: INDEX_GROUP.filter((index) => index !== upper) };
  const correlated = getCorrelatedPeers(upper);
  if (correlated.length >= 3) {
    return { symbol: upper, group: SECTOR_OF.get(upper) ?? `${upper} peers`, source: "CORRELATION", peers: correlated.slice(0, MAX_PEERS).map((peer) => peer.symbol) };
  }
  const sector = SECTOR_OF.get(upper);
  if (!sector) return { symbol: upper, group: null, source: null, peers: [] };
  const peers = ACTIVE_SECTORS[sector].filter((member) => member.toUpperCase() !== upper && !INDEX_GROUP.includes(member.toUpperCase())).slice(0, MAX_PEERS);
  return { symbol: upper, group: sector, source: "STATIC", peers };
}

/** The configured sector of a symbol (null when unmapped). */
export function sectorOf(symbol: string): string | null {
  return SECTOR_OF.get(symbol.toUpperCase()) ?? null;
}

import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { loadCompletedDailyBars } from "../../../services/backtest.service.js";
import { INDICES, type Quote, type UnderlyingData } from "./engine.js";

/**
 * Second price source for the v2 options research engine: NSE F&O bhavcopy files already on disk
 * (storage/nse-fo-bhavcopy/raw/fo_YYYYMMDD.zip, the exchange's own end-of-day file - no new provider).
 *
 * Per contract per day it gives the day's real traded OPEN and CLOSE. Mapping onto the engine's Quote:
 *   am    = the day's opening trade  -> entry "NEXT_0945" means "next session's opening trade" here
 *   close = the day's closing price  -> exits, risk-managed checks, expiry-day close for stock options
 *   amLate = null                    -> the 10:15 variant does not exist at daily resolution
 * A contract that did not trade that day (TtlTradgVol = 0) gets no price: NSE fills ClsPric for untraded contracts
 * with a reference value, which is not a traded price, so it is never used.
 *
 * Execution stays ESTIMATED: no bid/ask in the file; the engine's measured spread model is charged on top.
 * Research only - reads files and daily candles, writes nothing.
 */

export const BHAV_DIR = path.resolve("storage/nse-fo-bhavcopy/raw");

export interface BhavIndex {
  /** symbol -> date -> quotes */
  chain: Map<string, Map<string, Quote[]>>;
  /** symbol -> date -> underlying close as printed by NSE (actual traded level, not split-adjusted) */
  underlying: Map<string, Map<string, number>>;
  days: string[];
  rows: number;
  untradedDropped: number;
}

/** Pure: one bhavcopy CSV (UDiFF format) into the index, keeping only `symbols` (null = all). */
export function addBhavDay(index: BhavIndex, csv: string, symbols: Set<string> | null): void {
  const lines = csv.split("\n");
  const head = lines[0].split(",");
  const col = (n: string) => { const i = head.indexOf(n); if (i < 0) throw new Error(`bhavcopy column ${n} missing`); return i; };
  const cDate = col("TradDt"), cTp = col("FinInstrmTp"), cSym = col("TckrSymb"), cXp = col("XpryDt"), cAct = head.indexOf("FininstrmActlXpryDt"),
    cStrike = col("StrkPric"), cOpt = col("OptnTp"), cOpen = col("OpnPric"), cClose = col("ClsPric"), cUnd = col("UndrlygPric"), cVol = col("TtlTradgVol"), cLot = col("NewBrdLotQty");
  let day: string | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const f = line.split(",");
    const tp = f[cTp];
    if (tp !== "IDO" && tp !== "STO") continue;
    const sym = f[cSym];
    if (symbols && !symbols.has(sym)) continue;
    day = f[cDate];
    index.rows++;
    const und = Number(f[cUnd]);
    if (und > 0) {
      if (!index.underlying.has(sym)) index.underlying.set(sym, new Map());
      index.underlying.get(sym)!.set(day, und);
    }
    if (!(Number(f[cVol]) > 0)) { index.untradedDropped++; continue; }
    const open = Number(f[cOpen]), close = Number(f[cClose]);
    const q: Quote = {
      expiry: (cAct >= 0 && f[cAct]) || f[cXp], strike: Number(f[cStrike]), type: f[cOpt] as "CE" | "PE", lot: Number(f[cLot]),
      close: close > 0 ? close : null, late: true, am: open > 0 ? open : null, amLate: null,
    };
    if (!index.chain.has(sym)) index.chain.set(sym, new Map());
    const byDay = index.chain.get(sym)!;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(q);
  }
  if (day) index.days.push(day);
}

export function loadBhavIndex(symbols: Set<string> | null, dir = BHAV_DIR): BhavIndex {
  const index: BhavIndex = { chain: new Map(), underlying: new Map(), days: [], rows: 0, untradedDropped: 0 };
  for (const file of readdirSync(dir).filter((f) => /^fo_\d{8}\.zip$/.test(f)).sort()) {
    const csv = execFileSync("unzip", ["-p", path.join(dir, file)], { maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
    addBhavDay(index, csv, symbols);
  }
  return index;
}

/** Engine input for one underlying from the bhavcopy index plus the stored daily spot bars. */
export async function loadUnderlyingBhav(symbol: string, index: BhavIndex): Promise<UnderlyingData | null> {
  const chain = index.chain.get(symbol);
  if (!chain) return null;
  let loaded;
  try { loaded = await loadCompletedDailyBars(symbol, new Date(Date.UTC(2019, 0, 1)), new Date()); } catch { return null; }
  const bars = loaded.bars;
  if (bars.length < 62) return null;
  const segment: "INDEX" | "STOCK" = INDICES.has(symbol) ? "INDEX" : "STOCK";
  // Entry spot = the session's opening level (adjusted bars; priceFactor rescales stocks to the traded level).
  const spotAm = new Map<string, number>(bars.filter((b) => b.open > 0).map((b) => [b.date, b.open]));
  const fut = segment === "STOCK" ? new Map(index.underlying.get(symbol) ?? []) : new Map<string, number>();
  return { symbol, segment, exchange: "NSE", bars, index: new Map(bars.map((b, i) => [b.date, i])), chain, spotAm, spotAmLate: new Map(), fut, decisions: new Map() };
}

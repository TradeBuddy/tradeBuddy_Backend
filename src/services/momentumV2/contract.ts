/**
 * Momentum V2 option-contract selection (pure). V1 buys the ATM strike of the next expiry after today. V2 looks at
 * the strikes around ATM on that expiry and keeps only contracts with the right delta, a tight bid-ask spread, real
 * liquidity, no IV spike and a sensible premium. When the previous premium is known, the premium must also be
 * moving with the index. Every rejected strike keeps its reasons.
 */
import type { MomentumV2Config } from "./config.js";
import type { Check, Side } from "./engine.js";

export interface OptionQuote {
  strike: number;
  optionType: Side;
  /** YYYY-MM-DD */
  expiry: string;
  lotSize: number;
  bid: number | null;
  ask: number | null;
  ltp: number | null;
  /** Annualised, e.g. 0.15. */
  iv: number | null;
  delta: number | null;
  oi: number | null;
  volume: number | null;
  quotedAt: number;
  /** The same contract's mid price about 15 minutes earlier, when known (premium behaviour check). */
  midBefore?: number | null;
}

export interface ContractChoice { contract: OptionQuote | null; checks: Check[]; rejected: Array<{ strike: number; reasons: string[] }> }

/** The expiry V1 trades: the first one after today. */
export function tradeExpiry(expiries: string[], today: string): string | null {
  return [...new Set(expiries)].filter((e) => e > today).sort()[0] ?? null;
}

export function selectContract(input: { quotes: OptionQuote[]; side: Side; spot: number; step: number; now: number; today: string }, cfg: MomentumV2Config): ContractChoice {
  const c = cfg.contract;
  const sideQuotes = input.quotes.filter((q) => q.optionType === input.side);
  const expiry = tradeExpiry(sideQuotes.map((q) => q.expiry), input.today);
  const checks: Check[] = [];
  if (!expiry) return { contract: null, checks: [{ rule: "contract.expiry", pass: false, detail: "no expiry after today in the chain" }], rejected: [] };
  const atm = Math.round(input.spot / input.step) * input.step;
  const chain = sideQuotes.filter((q) => q.expiry === expiry);
  if (!cfg.rules.contractFilters) {
    const q = chain.find((x) => x.strike === atm && x.ask !== null && x.ask > 0) ?? null;
    checks.push({ rule: "contract.atm", pass: q !== null, detail: q ? `ATM ${atm} ${input.side} ${expiry} @ ${q.ask}` : `no quote for ATM ${atm} ${input.side} ${expiry}` });
    return { contract: q, checks, rejected: [] };
  }
  const atmIv = chain.find((x) => x.strike === atm)?.iv ?? null;
  const rejected: ContractChoice["rejected"] = [];
  const ok: OptionQuote[] = [];
  for (const q of chain) {
    if (Math.abs(q.strike - atm) > c.strikesEachSide * input.step) continue;
    const why: string[] = [];
    const mid = q.bid !== null && q.ask !== null ? (q.bid + q.ask) / 2 : null;
    if (input.now - q.quotedAt > c.quoteMaxAgeMs) why.push(`quote ${Math.round((input.now - q.quotedAt) / 1000)}s old`);
    if (q.bid === null || q.ask === null || !(q.bid > 0) || !(q.ask >= q.bid)) why.push("no two-sided quote");
    if (mid !== null && q.ask !== null && q.bid !== null && mid > 0 && (q.ask - q.bid) / mid > c.maxSpreadPct) why.push(`spread ${(((q.ask - q.bid) / mid) * 100).toFixed(2)}% > ${c.maxSpreadPct * 100}%`);
    const d = q.delta === null ? null : Math.abs(q.delta);
    if (d === null || d < c.deltaMin || d > c.deltaMax) why.push(`delta ${d?.toFixed(2) ?? "n/a"} outside ${c.deltaMin}-${c.deltaMax}`);
    if (q.oi === null || q.oi < c.minOiLots * q.lotSize) why.push(`OI ${q.oi ?? "n/a"} < ${c.minOiLots} lots`);
    if (q.volume === null || q.volume < c.minVolumeLots * q.lotSize) why.push(`volume ${q.volume ?? "n/a"} < ${c.minVolumeLots} lots`);
    if (q.iv !== null && atmIv !== null && atmIv > 0 && q.iv > c.ivMaxVsAtm * atmIv) why.push(`IV ${(q.iv * 100).toFixed(1)}% > ${c.ivMaxVsAtm}x ATM ${(atmIv * 100).toFixed(1)}%`);
    const pMin = c.premiumMinPctOfSpot * input.spot, pMax = c.premiumMaxPctOfSpot * input.spot;
    if (q.ask === null || q.ask < pMin || q.ask > pMax) why.push(`premium ${q.ask ?? "n/a"} outside ${pMin.toFixed(0)}-${pMax.toFixed(0)} (${c.premiumMinPctOfSpot * 100}%-${c.premiumMaxPctOfSpot * 100}% of spot)`);
    if (q.midBefore != null && mid !== null && mid < q.midBefore) why.push(`premium falling (${q.midBefore.toFixed(2)} -> ${mid.toFixed(2)}) while the index moves the right way`);
    if (why.length) rejected.push({ strike: q.strike, reasons: why });
    else ok.push(q);
  }
  ok.sort((a, b) => Math.abs(Math.abs(a.delta ?? 0) - 0.5) - Math.abs(Math.abs(b.delta ?? 0) - 0.5) || spreadPct(a) - spreadPct(b));
  const pick = ok[0] ?? null;
  checks.push({ rule: "contract.filters", pass: pick !== null, detail: pick ? `${pick.strike} ${pick.optionType} ${pick.expiry}: delta ${Math.abs(pick.delta ?? 0).toFixed(2)}, spread ${(spreadPct(pick) * 100).toFixed(2)}%, ask ${pick.ask}` : `no ${input.side} strike within ${c.strikesEachSide} of ATM ${atm} passed (${rejected.length} rejected)` });
  return { contract: pick, checks, rejected };
}

function spreadPct(q: OptionQuote): number {
  return q.bid !== null && q.ask !== null && q.bid + q.ask > 0 ? (q.ask - q.bid) / ((q.ask + q.bid) / 2) : Infinity;
}

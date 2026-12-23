import { OIClassification } from "../types/futures.types.js";
import type { MarketTrend } from "./regime.js";

/**
 * Market-intelligence evidence (Rulebook V4 §16) - a RESEARCH view shown next to the setup, never a gate: it does not
 * change READY / WATCH / AVOID, which stay with the strategy, the validation record and the risk checks (§17-18).
 *
 * Separate bullish and bearish points per category. A category without data is UNAVAILABLE: it scores nothing on
 * either side and is left out of the denominator, so missing data is never treated as positive. The weights are the
 * V4 research hypotheses, not validated settings.
 */

export interface IntelComponent {
  key: string;
  label: string;
  max: number;
  bull: number | null;
  bear: number | null;
  available: boolean;
  detail: string;
}

export interface MarketIntelligence {
  version: string;
  /** Market regime at the signal (Phase 6) - recorded with every prediction so H01-H03 can be judged forward. */
  regime?: import("./regime.js").MarketRegimeRead | null;
  kind: "STOCK" | "INDEX";
  components: IntelComponent[];
  bull: number | null;
  bear: number | null;
  /** Points measurable with the data available, out of 100. */
  coverage: number;
  band: string;
  note: string;
}

export interface IntelInput {
  segment: "INDEX" | "STOCK";
  buyScore: number;
  sellScore: number;
  /** The candidate strategy's validation record for its side (null = none). */
  evidence: { side: "BUY" | "SELL"; verdict: string | null; profitFactor: number | null; trades: number | null } | null;
  oi: { daily: OIClassification; oiChangePct: number | null };
  marketTrend: MarketTrend | null | undefined;
  sector: { name: string; direction: "UP" | "DOWN" | "FLAT"; breadth: number } | null;
  /** Read-only Options context (index underlyings): put/call ratio and today's option OI flow. */
  options?: { putCallRatio: number | null; oiFlowRatio: number | null } | null;
  regime?: import("./regime.js").MarketRegimeRead | null;
  /** India VIX direction today - the only global-sentiment input connected so far. */
  vix?: { trend: "RISING" | "FALLING" | "STABLE"; changePercent: number | null } | null;
}

/** Global sentiment: India VIX scores half the category; global indices / FX / commodities (the other half) aren't connected. */
function globalParts(max: number, vix: IntelInput["vix"]): IntelComponent[] {
  const half = max / 2;
  const v: IntelComponent = !vix
    ? unavailable("global_vix", "Global sentiment: India VIX", half, "VIX reading unavailable")
    : { key: "global_vix", label: "Global sentiment: India VIX", max: half, bull: vix.trend === "FALLING" ? half : 0, bear: vix.trend === "RISING" ? half : 0, available: true, detail: `India VIX ${vix.trend.toLowerCase()}${vix.changePercent !== null ? ` (${vix.changePercent >= 0 ? "+" : ""}${vix.changePercent.toFixed(1)}% today)` : ""}` };
  return [v, unavailable("global", "Global sentiment: indices, FX, commodities", half)];
}

export const INTEL_VERSION = "intel-v4-research";
const NO_SOURCE = "no data source connected yet - not scored";
const r1 = (v: number) => Math.round(v * 10) / 10;

function unavailable(key: string, label: string, max: number, detail = NO_SOURCE): IntelComponent {
  return { key, label, max, bull: null, bear: null, available: false, detail };
}

export function bandOf(score: number | null, coverage: number): string {
  if (score === null || coverage < 50) return `Not enough data to grade (${coverage} of 100 points measurable)`;
  return score >= 85 ? "Very strong candidate" : score >= 75 ? "Strong candidate" : score >= 65 ? "Watch" : score >= 50 ? "Emerging" : "Weak setup";
}

export function marketIntelligence(i: IntelInput): MarketIntelligence {
  const stock = i.segment === "STOCK";
  const c: IntelComponent[] = [];

  c.push({ key: "technical", label: "Technical evidence", max: 20, bull: r1((i.buyScore / 100) * 20), bear: r1((i.sellScore / 100) * 20), available: true, detail: `BUY score ${i.buyScore.toFixed(0)}, SELL score ${i.sellScore.toFixed(0)} out of 100` });

  const ev = i.evidence;
  if (!ev || ev.profitFactor === null) c.push(unavailable("history", "Strategy historical evidence", 15, "no validation record for the candidate strategy"));
  else {
    const pts = ev.verdict === "FAILED" ? 0 : r1(Math.max(0, Math.min(1, (ev.profitFactor - 0.8) / 0.7)) * 15);
    c.push({ key: "history", label: "Strategy historical evidence", max: 15, bull: ev.side === "BUY" ? pts : 0, bear: ev.side === "SELL" ? pts : 0, available: true, detail: `${ev.verdict ?? "unrated"} · PF ${ev.profitFactor.toFixed(2)}${ev.trades !== null ? ` over ${ev.trades} trades` : ""}` });
  }

  const oi = i.oi.daily;
  const oiMap: Partial<Record<OIClassification, [number, number, string]>> = {
    [OIClassification.LONG_BUILDUP]: [15, 0, "long buildup (price up, OI up)"],
    [OIClassification.SHORT_COVERING]: [10, 0, "short covering (price up, OI down)"],
    [OIClassification.SHORT_BUILDUP]: [0, 15, "short buildup (price down, OI up)"],
    [OIClassification.LONG_UNWINDING]: [0, 10, "long unwinding (price down, OI down)"],
  };
  if (oi === OIClassification.UNAVAILABLE) c.push(unavailable("oi", "Futures OI and basis", 15, "no open-interest reading"));
  else {
    const [b, s, d] = oiMap[oi] ?? [0, 0, `${oi.toLowerCase().replace(/_/g, " ")} - no directional read`];
    c.push({ key: "oi", label: "Futures OI and basis", max: 15, bull: b, bear: s, available: true, detail: `${d}${i.oi.oiChangePct !== null ? ` · OI ${i.oi.oiChangePct >= 0 ? "+" : ""}${i.oi.oiChangePct.toFixed(1)}%` : ""}` });
  }

  if (stock) {
    const mt = i.marketTrend;
    if (!mt) c.push(unavailable("market", "Market direction", 10, "NIFTY trend not available"));
    else c.push({ key: "market", label: "Market direction", max: 10, bull: mt.direction === 1 ? 10 : 0, bear: mt.direction === -1 ? 10 : 0, available: true, detail: `${mt.benchmark} ${mt.todayPct === undefined ? "daily trend" : "today"} ${mt.direction === 1 ? "up" : mt.direction === -1 ? "down" : "sideways"}` });
    const s = i.sector;
    if (!s) c.push(unavailable("sector", "Sector performance", 10, "no sector read for this contract"));
    else c.push({ key: "sector", label: "Sector performance", max: 10, bull: s.direction === "UP" ? r1(10 * Math.max(0.5, s.breadth)) : 0, bear: s.direction === "DOWN" ? r1(10 * Math.max(0.5, 1 - s.breadth)) : 0, available: true, detail: `${s.name} ${s.direction.toLowerCase()} today, breadth ${(s.breadth * 100).toFixed(0)}% up` });
    c.push(unavailable("financials", "Company financial performance", 10));
    c.push(unavailable("news", "Company news and earnings", 10));
    c.push(...globalParts(5, i.vix));
    c.push(unavailable("institutional", "Institutional activity", 5));
  } else {
    c.push(unavailable("economic", "Economic events", 15, "calendar has dates and risk levels but no forecast / actual values - used as a risk window, not scored"));
    c.push(unavailable("breadth", "Market breadth", 10, "no advance / decline feed yet"));
    c.push(unavailable("institutional", "Institutional activity", 10));
    c.push(...globalParts(10, i.vix));
    const o = i.options;
    if (!o || (o.putCallRatio === null && o.oiFlowRatio === null)) c.push(unavailable("options", "Options positioning", 5, "no option-chain reading for this index right now"));
    else {
      // Research hypothesis: puts written (high PCR / positive OI flow) = supportive; calls written = capping.
      const pcr = o.putCallRatio, flow = o.oiFlowRatio;
      const bull = (pcr !== null && pcr >= 1.2 ? 2.5 : 0) + (flow !== null && flow >= 0.2 ? 2.5 : 0);
      const bear = (pcr !== null && pcr <= 0.8 ? 2.5 : 0) + (flow !== null && flow <= -0.2 ? 2.5 : 0);
      c.push({ key: "options", label: "Options positioning", max: 5, bull, bear, available: true, detail: `PCR ${pcr?.toFixed(2) ?? "—"} · today's OI flow ${flow?.toFixed(2) ?? "—"} (read-only from the Options data)` });
    }
  }

  const coverage = c.filter((x) => x.available).reduce((a, x) => a + x.max, 0);
  const side = (k: "bull" | "bear") => (coverage ? r1((c.reduce((a, x) => a + (x[k] ?? 0), 0) / coverage) * 100) : null);
  const bull = side("bull"), bear = side("bear");
  const lead = bull === null || bear === null ? null : Math.max(bull, bear);
  return {
    version: INTEL_VERSION, kind: stock ? "STOCK" : "INDEX", regime: i.regime ?? null, components: c, bull, bear, coverage,
    band: bandOf(lead, coverage),
    note: "Research weights (V4), not validated. Scored only on the data available; it never overrides validation or risk limits.",
  };
}

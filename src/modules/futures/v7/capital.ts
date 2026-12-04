/**
 * Futures Radar V7 capital-aware sizing (pure). For one opportunity and one account: margin, risk per lot at the
 * proposed stop (price risk + round-trip charges + adverse slippage), affordable lots, minimum capital and the
 * exposure after entry. The 0.25% risk-per-trade limit is never loosened; zero affordable lots = INSUFFICIENT_CAPITAL.
 * Margin is an estimate (12% index / 20% stock of notional) - the broker margin API is not integrated.
 */

export interface CapitalInput {
  equity: number;
  /** Margin already blocked by open positions. */
  blockedMargin?: number;
  segment: "INDEX" | "STOCK";
  lotSize: number;
  entry: number;
  stop: number;
  /** Round-trip charges for one lot (brokerage, STT, exchange, GST, stamp, SEBI). */
  chargesPerLot: number;
  slippageBps?: number;
  riskPerTradePct?: number;
  maxMarginUtilisationPct?: number;
  marginPct?: { INDEX: number; STOCK: number };
  maxLots?: number;
}

export interface CapitalView {
  notionalPerLot: number;
  marginPerLot: number;
  priceRiskPerLot: number;
  chargesPerLot: number;
  slippagePerLot: number;
  riskPerLot: number;
  riskBudget: number;
  availableMargin: number;
  riskLots: number;
  marginLots: number;
  affordableLots: number;
  minimumCapital: number;
  marginUtilisationAfterPct: number | null;
  status: "OK" | "INSUFFICIENT_CAPITAL";
  reasons: string[];
}

export const V7_CAPITAL_DEFAULTS = Object.freeze({ riskPerTradePct: 0.25, maxMarginUtilisationPct: 50, marginPct: { INDEX: 12, STOCK: 20 }, slippageBps: 2, maxLots: 1 });

export function capitalView(i: CapitalInput): CapitalView {
  const riskPct = i.riskPerTradePct ?? V7_CAPITAL_DEFAULTS.riskPerTradePct;
  const utilPct = i.maxMarginUtilisationPct ?? V7_CAPITAL_DEFAULTS.maxMarginUtilisationPct;
  const mPct = (i.marginPct ?? V7_CAPITAL_DEFAULTS.marginPct)[i.segment];
  const slip = i.slippageBps ?? V7_CAPITAL_DEFAULTS.slippageBps;
  const notional = i.entry * i.lotSize;
  const marginPerLot = (notional * mPct) / 100;
  const priceRisk = Math.abs(i.entry - i.stop) * i.lotSize;
  const slippagePerLot = ((i.entry + i.stop) * i.lotSize * slip) / 10_000; // entry and stop fills
  const riskPerLot = priceRisk + i.chargesPerLot + slippagePerLot;
  const riskBudget = (i.equity * riskPct) / 100;
  const availableMargin = Math.max(0, (i.equity * utilPct) / 100 - (i.blockedMargin ?? 0));
  const riskLots = riskPerLot > 0 ? Math.floor(riskBudget / riskPerLot) : 0;
  const marginLots = marginPerLot > 0 ? Math.floor(availableMargin / marginPerLot) : 0;
  const affordableLots = Math.max(0, Math.min(riskLots, marginLots, i.maxLots ?? V7_CAPITAL_DEFAULTS.maxLots));
  const minimumCapital = Math.max(riskPerLot / (riskPct / 100), marginPerLot / (utilPct / 100));
  const reasons: string[] = [];
  if (riskLots < 1) reasons.push(`risk per lot Rs ${Math.round(riskPerLot).toLocaleString("en-IN")} exceeds the ${riskPct}% budget Rs ${Math.round(riskBudget).toLocaleString("en-IN")}`);
  if (marginLots < 1) reasons.push(`margin per lot Rs ${Math.round(marginPerLot).toLocaleString("en-IN")} exceeds the available Rs ${Math.round(availableMargin).toLocaleString("en-IN")}`);
  const after = i.equity > 0 && affordableLots > 0 ? (100 * ((i.blockedMargin ?? 0) + affordableLots * marginPerLot)) / i.equity : null;
  return {
    notionalPerLot: notional, marginPerLot, priceRiskPerLot: priceRisk, chargesPerLot: i.chargesPerLot, slippagePerLot, riskPerLot, riskBudget, availableMargin,
    riskLots, marginLots, affordableLots, minimumCapital, marginUtilisationAfterPct: after === null ? null : Math.round(after * 10) / 10,
    status: affordableLots >= 1 ? "OK" : "INSUFFICIENT_CAPITAL", reasons,
  };
}

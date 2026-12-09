/**
 * Effective-dated transaction charge schedule for Indian exchange-traded derivatives (V2.3 DATA-04; added 2026-12-09).
 * Pure. Every rule carries its source, effective dates and verification status - today's rates are never applied to
 * every historical year.
 *
 * Verification: "STATUTE" = taken from the Finance Act / notification as reported; "SECONDARY" = consistent secondary
 * reporting, primary text not reconciled in this repo; "UNVERIFIED" = value not confirmed - lookups return it flagged
 * so a backtest can report the uncertainty. NO rule here has been reconciled against an actual broker contract note
 * (DATA-04 requires that; status EXTERNAL_VERIFICATION_PENDING). Brokerage is broker-specific and a configured
 * assumption.
 */

export type ChargeKind = "STT_SELL" | "STT_EXERCISE" | "STAMP_BUY" | "EXCHANGE_TXN" | "SEBI_FEE" | "GST" | "BROKERAGE_PER_ORDER";
export type Product = "OPTION" | "FUTURE";
export type Exchange = "NSE" | "BSE";
export type Verification = "STATUTE" | "SECONDARY" | "UNVERIFIED" | "CONFIGURED_ASSUMPTION";

export interface ChargeRule {
  kind: ChargeKind;
  product: Product | "ANY";
  exchange: Exchange | "ANY";
  /** Percent of turnover (option premium turnover for options), or rupees for BROKERAGE_PER_ORDER, or % for GST. */
  value: number;
  /** Inclusive ISO dates; `to` null = still in force. */
  from: string;
  to: string | null;
  source: string;
  verification: Verification;
}

export const CHARGE_SCHEDULE_VERSION = "2026-12-09.1";

export const CHARGE_RULES: readonly ChargeRule[] = Object.freeze([
  // Securities Transaction Tax - sell side (options: on premium; futures: on traded value).
  { kind: "STT_SELL", product: "OPTION", exchange: "ANY", value: 0.05, from: "2016-06-01", to: "2023-03-31", source: "Finance Act 2016", verification: "SECONDARY" },
  { kind: "STT_SELL", product: "OPTION", exchange: "ANY", value: 0.0625, from: "2023-04-01", to: "2024-09-30", source: "Finance Act 2023", verification: "STATUTE" },
  { kind: "STT_SELL", product: "OPTION", exchange: "ANY", value: 0.1, from: "2024-10-01", to: "2026-03-31", source: "Finance (No. 2) Act 2024", verification: "STATUTE" },
  { kind: "STT_SELL", product: "OPTION", exchange: "ANY", value: 0.15, from: "2026-04-01", to: null, source: "Union Budget 2026-27 / Finance Act 2026 (reported; NSE circular 31 Mar 2026 cited by brokers)", verification: "SECONDARY" },
  { kind: "STT_SELL", product: "FUTURE", exchange: "ANY", value: 0.01, from: "2013-06-01", to: "2023-03-31", source: "Finance Act 2013", verification: "SECONDARY" },
  { kind: "STT_SELL", product: "FUTURE", exchange: "ANY", value: 0.0125, from: "2023-04-01", to: "2024-09-30", source: "Finance Act 2023", verification: "STATUTE" },
  { kind: "STT_SELL", product: "FUTURE", exchange: "ANY", value: 0.02, from: "2024-10-01", to: "2026-03-31", source: "Finance (No. 2) Act 2024", verification: "STATUTE" },
  { kind: "STT_SELL", product: "FUTURE", exchange: "ANY", value: 0.05, from: "2026-04-01", to: null, source: "Union Budget 2026-27 / Finance Act 2026 (reported)", verification: "SECONDARY" },
  // STT on exercised options (on intrinsic / settlement value).
  { kind: "STT_EXERCISE", product: "OPTION", exchange: "ANY", value: 0.125, from: "2016-06-01", to: "2026-03-31", source: "Finance Act 2016", verification: "SECONDARY" },
  { kind: "STT_EXERCISE", product: "OPTION", exchange: "ANY", value: 0.15, from: "2026-04-01", to: null, source: "Union Budget 2026-27 (reported)", verification: "SECONDARY" },
  // Stamp duty - buy side (Indian Stamp Act amendment, uniform from 1 Jul 2020).
  { kind: "STAMP_BUY", product: "OPTION", exchange: "ANY", value: 0.003, from: "2020-07-01", to: null, source: "Indian Stamp Act amendment, Finance Act 2019 (in force 1 Jul 2020)", verification: "SECONDARY" },
  { kind: "STAMP_BUY", product: "FUTURE", exchange: "ANY", value: 0.002, from: "2020-07-01", to: null, source: "Indian Stamp Act amendment, Finance Act 2019 (in force 1 Jul 2020)", verification: "SECONDARY" },
  // Exchange transaction charges - uniform "true to label" slabs from 1 Oct 2024 (SEBI circular Jul 2024).
  { kind: "EXCHANGE_TXN", product: "OPTION", exchange: "NSE", value: 0.03503, from: "2024-10-01", to: null, source: "NSE circular (SEBI true-to-label, effective 1 Oct 2024)", verification: "SECONDARY" },
  { kind: "EXCHANGE_TXN", product: "FUTURE", exchange: "NSE", value: 0.00173, from: "2024-10-01", to: null, source: "NSE circular (effective 1 Oct 2024)", verification: "SECONDARY" },
  { kind: "EXCHANGE_TXN", product: "OPTION", exchange: "BSE", value: 0.0325, from: "2024-10-01", to: null, source: "BSE circular for SENSEX/BANKEX options (as reported by brokers)", verification: "UNVERIFIED" },
  { kind: "EXCHANGE_TXN", product: "FUTURE", exchange: "BSE", value: 0, from: "2024-10-01", to: null, source: "BSE rate card (as reported by brokers)", verification: "UNVERIFIED" },
  // SEBI turnover fee Rs 10 per crore = 0.0001%.
  { kind: "SEBI_FEE", product: "ANY", exchange: "ANY", value: 0.0001, from: "2020-06-01", to: null, source: "SEBI fee notification (Rs 10 per crore)", verification: "SECONDARY" },
  { kind: "GST", product: "ANY", exchange: "ANY", value: 18, from: "2017-07-01", to: null, source: "CGST/IGST Act - 18% on brokerage, exchange and SEBI charges", verification: "STATUTE" },
  { kind: "BROKERAGE_PER_ORDER", product: "ANY", exchange: "ANY", value: 20, from: "2000-01-01", to: null, source: "Broker rate card - configured assumption, not verified against a contract note", verification: "CONFIGURED_ASSUMPTION" },
] satisfies ChargeRule[]);

export interface ChargeLookup {
  value: number | null;
  rule: ChargeRule | null;
  /** True when no rule covers the date, or the rule is UNVERIFIED. */
  uncertain: boolean;
  note: string;
}

const matches = (r: ChargeRule, kind: ChargeKind, product: Product, exchange: Exchange, date: string) =>
  r.kind === kind && (r.product === "ANY" || r.product === product) && (r.exchange === "ANY" || r.exchange === exchange) && r.from <= date && (r.to === null || date <= r.to);

/** The rule in force on `date` (YYYY-MM-DD). Exchange-specific rules win over ANY. Null when no rule covers the date. */
export function chargeRuleOn(kind: ChargeKind, product: Product, exchange: Exchange, date: string, rules: readonly ChargeRule[] = CHARGE_RULES): ChargeLookup {
  const hits = rules.filter((r) => matches(r, kind, product, exchange, date)).sort((a, b) => (a.exchange === "ANY" ? 1 : 0) - (b.exchange === "ANY" ? 1 : 0));
  const rule = hits[0] ?? null;
  if (!rule) return { value: null, rule: null, uncertain: true, note: `No ${kind} rule for ${product} on ${exchange} at ${date} - historical schedule not loaded` };
  return { value: rule.value, rule, uncertain: rule.verification === "UNVERIFIED", note: `${rule.source} (${rule.verification})` };
}

export interface DatedRates {
  date: string;
  exchange: Exchange;
  product: Product;
  sttSellPercent: number;
  stampDutyBuyPercent: number;
  exchangeTxnPercent: number | null;
  sebiFeePercent: number;
  gstPercent: number;
  brokeragePerOrder: number;
  uncertain: string[];
  scheduleVersion: string;
}

/** Every rate needed to cost one fill on `date`. Missing exchange charges come back null and listed as uncertain. */
export function datedRates(product: Product, exchange: Exchange, date: string): DatedRates {
  const uncertain: string[] = [];
  const get = (kind: ChargeKind) => {
    const hit = chargeRuleOn(kind, product, exchange, date);
    if (hit.uncertain) uncertain.push(`${kind}: ${hit.note}`);
    return hit.value;
  };
  return {
    date,
    exchange,
    product,
    sttSellPercent: get("STT_SELL") ?? NaN,
    stampDutyBuyPercent: get("STAMP_BUY") ?? NaN,
    exchangeTxnPercent: get("EXCHANGE_TXN"),
    sebiFeePercent: get("SEBI_FEE") ?? NaN,
    gstPercent: get("GST") ?? NaN,
    brokeragePerOrder: get("BROKERAGE_PER_ORDER") ?? NaN,
    uncertain,
    scheduleVersion: CHARGE_SCHEDULE_VERSION,
  };
}

/** Overlap / gap check for the schedule itself (run in tests): no two rules of one key may cover the same day. */
export function scheduleConflicts(rules: readonly ChargeRule[] = CHARGE_RULES): string[] {
  const out: string[] = [];
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i];
      const b = rules[j];
      if (a.kind !== b.kind || a.product !== b.product || a.exchange !== b.exchange) continue;
      const aTo = a.to ?? "9999-12-31";
      const bTo = b.to ?? "9999-12-31";
      if (a.from <= bTo && b.from <= aTo) out.push(`${a.kind}/${a.product}/${a.exchange}: ${a.from}..${aTo} overlaps ${b.from}..${bTo}`);
    }
  }
  return out;
}

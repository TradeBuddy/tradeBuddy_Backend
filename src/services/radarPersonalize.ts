import type { RankedOpportunityDto } from "../models/radar.model.js";
import type { RiskContext } from "./portfolioRisk.service.js";
import { evaluateRisk } from "./portfolioRisk.service.js";
import { capitalRiskLimits, positionSizingFor } from "./radarOutput.js";
import { evaluateRiskBudget, type BudgetTrade } from "./riskBudget.js";
import { STRATEGY_CATALOG } from "./strategyCatalog.js";
import { TRADER_RULES, daysToExpiry, traderExpiryBlockReason, traderStrategyBlockReason } from "./traderProfile.js";
import type { TraderType } from "@prisma/client";

/**
 * The radar list is one shared scan that knows nothing about the viewer,
 * while an opportunity's detail page evaluates it FOR that user (their
 * margin, exposure, loss limit, capital). Without this the list showed
 * setups - e.g. a credit spread needing ₹13k margin to an account with ₹0 -
 * that the detail page then refused, which read as a bug. Every shared
 * opportunity runs through the same user-specific hard checks before it
 * reaches that user; the ones they can't take move to `blocked` with the
 * reason instead of disappearing silently.
 */
export interface UserRiskInputs {
  /** user.preferredStrategies - empty = every strategy (the engine's rule). */
  preferredStrategies?: readonly string[];
  /** user.traderType - null = not chosen, no holding-period/strategy-shape rules. */
  traderType?: TraderType | null;
  /** Trades the user is tracking - the daily / strategy / expiry / underlying budgets (§53). */
  openTrades?: BudgetTrade[];
  /** Null = the user's portfolio couldn't be loaded; risk checks are then skipped (the detail page shows UNAVAILABLE, not BLOCKED). */
  risk: RiskContext | null;
  /** user.riskLevel - V2.2 s13 capital-based caps (per-trade %, daily %). */
  riskLevel?: string | null;
  /** perTradeLossLimit(user.riskLevel). */
  lossLimit: number;
  accountCapital: number | null;
  maxRiskPerTradePercent: number | null;
}

export interface BlockedForUser {
  underlyingSymbol: string;
  strategy: RankedOpportunityDto["strategy"];
  strategyLabel: string;
  reason: string;
}

/**
 * Same checks, same wording, as findOpportunity's per-user gates: preferred
 * strategies, trader type (strategy shape + expiry vs holding period),
 * strategyGates MAX_LOSS, portfolio risk (when enforced), the
 * open-trade risk budget and §9 sizing - so the list never offers a setup
 * its detail page refuses for this user.
 */
export function blockReasonForUser(opp: RankedOpportunityDto, user: UserRiskInputs, now: Date = new Date()): string | null {
  const preferred = user.preferredStrategies ?? [];
  if (preferred.length > 0 && !preferred.includes(opp.strategy) && !STRATEGY_CATALOG[opp.strategy]?.requiresHolding) {
    return "Not in your preferred strategies";
  }
  if (opp.shortTermOnly && user.traderType && !TRADER_RULES[user.traderType].shortTermReadGates) {
    return `Short-term trade against the daily trend - offered to same-day traders, not a ${TRADER_RULES[user.traderType].label}`;
  }
  const traderReason =
    traderStrategyBlockReason(user.traderType, opp.strategy) ??
    (opp.expiry
      ? traderExpiryBlockReason(user.traderType, daysToExpiry(opp.expiry, now), opp.nearestExpiry ? opp.expiry.slice(0, 10) === opp.nearestExpiry.slice(0, 10) : undefined)
      : null);
  if (traderReason) return traderReason;
  if (opp.maxLoss !== null && opp.maxLoss > user.lossLimit) {
    return `Maximum loss ₹${Math.round(opp.maxLoss)} exceeds your per-trade limit ₹${Math.round(user.lossLimit)}`;
  }
  if (user.risk) {
    const check = evaluateRisk(user.risk, opp.underlyingSymbol, opp.spotPrice, { marginRequired: opp.marginRequired ?? undefined, maxLoss: opp.maxLoss }, opp.netGreeks ?? undefined);
    if (check.status === "BLOCKED") return `Risk limits: ${check.reasons.join("; ")}`;
  }
  const sizing = positionSizingFor({
    riskPerLot: opp.maxLoss,
    capitalPerLot: opp.marginRequired ?? (opp.netPremium < 0 ? -opp.netPremium : null),
    riskBudget: user.lossLimit,
    accountCapital: user.accountCapital,
    maxRiskPerTradePercent: user.maxRiskPerTradePercent,
    riskLevel: user.riskLevel ?? null,
  });
  if (sizing.maxLots === 0) return `No safe position size: ${sizing.basis}`;
  const budget = evaluateRiskBudget(user.openTrades ?? [], { underlyingSymbol: opp.underlyingSymbol, strategy: opp.strategy, expiry: opp.expiry ?? "", maxLoss: opp.maxLoss }, now, {
    dailyMaxLoss: capitalRiskLimits(user.riskLevel, user.accountCapital)?.daily ?? null,
  });
  if (budget.length) return `Risk budget: ${budget.join("; ")}`;
  return null;
}

export function splitForUser(opportunities: RankedOpportunityDto[], user: UserRiskInputs): { kept: RankedOpportunityDto[]; blocked: BlockedForUser[] } {
  const kept: RankedOpportunityDto[] = [];
  const blocked: BlockedForUser[] = [];
  for (const opp of opportunities) {
    const reason = blockReasonForUser(opp, user);
    if (reason) blocked.push({ underlyingSymbol: opp.underlyingSymbol, strategy: opp.strategy, strategyLabel: opp.strategyLabel, reason });
    else kept.push(opp);
  }
  kept.forEach((opp, index) => {
    opp.rank = index + 1;
  });
  return { kept, blocked };
}

/**
 * Whether the shared scan can't serve this trader type: it reads each stock on its nearest expiries, and some of its
 * setups expire sooner than the type's minimum (stocks list only monthlies - a Long-Term Investor's 21 days clears
 * the current monthly for most of the cycle). The type's own scan, which looks further out (strategy.service), can.
 */
/**
 * Whether this user's live list must come from their own scan rather than the shared one: the shared scan has no
 * trader type, so it reads stocks on their nearest expiries (needsLongerExpiry) and lets the five-minute prediction
 * veto every directional trade - which a longer-hold type is judged without (TRADER_RULES.shortTermReadGates).
 */
export function needsOwnScan(opportunities: RankedOpportunityDto[], traderType: TraderType | null | undefined, now: Date = new Date()): boolean {
  if (!traderType) return false;
  return !TRADER_RULES[traderType].shortTermReadGates || needsLongerExpiry(opportunities, traderType, now);
}

export function needsLongerExpiry(opportunities: RankedOpportunityDto[], traderType: TraderType | null | undefined, now: Date = new Date()): boolean {
  const minDays = traderType ? TRADER_RULES[traderType].minDaysToExpiry : null;
  return minDays !== null && opportunities.some((opp) => opp.expiry !== undefined && daysToExpiry(opp.expiry, now) < minDays);
}

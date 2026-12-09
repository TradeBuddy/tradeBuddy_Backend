import type { StrategyType } from "../models/strategy.model.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import * as userRepository from "../repositories/user.repository.js";
import { evaluatePnLAtPrice } from "./payoff.service.js";
import { getRiskContext } from "./portfolioRisk.service.js";
import { consolidatedPortfolioView, viewPositionFromTrade, type PortfolioView } from "./portfolioView.js";

/**
 * V2.3 VAL-05: the user's consolidated portfolio risk view (GET /api/portfolio/risk) - the same calculation that gates
 * new entries in strategy.service, over the user's open tracked positions, plus the Greek exposure context.
 */
export async function getConsolidatedRisk(userId: string, now = new Date()): Promise<PortfolioView & { exposure: { status: string; portfolioDeltaNotional: number | null; portfolioVega: number | null; reasons: string[] } }> {
  const [user, open, context] = await Promise.all([userRepository.findById(userId), trackedTradeRepository.findOpenByUser(userId), getRiskContext(userId, now.getTime())]);
  const intraday = user?.traderType === "INTRADAY_TRADER" || user?.traderType === "SCALPER";
  const positions = open.map((trade) => viewPositionFromTrade(trade as never, (legs, spot, units) => evaluatePnLAtPrice(trade.strategy as StrategyType, legs, spot, units), { intraday }));
  const view = consolidatedPortfolioView(positions, null, { availableMargin: context.availableMargin, now });
  return { ...view, exposure: { status: context.status, portfolioDeltaNotional: context.portfolioDeltaNotional, portfolioVega: context.portfolioVega ?? null, reasons: context.reasons } };
}

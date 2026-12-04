import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";
import { NotFoundError } from "../utils/errors.js";
import type {
  ChatOpportunityInput,
  ExplainOpportunityInput,
} from "../models/strategy.model.js";
import * as strategyService from "../services/strategy.service.js";
import * as userRepository from "../repositories/user.repository.js";
import { holdDetailForTimeframe } from "../services/timeframeSignal.service.js";
import { holdingOutlook } from "../services/holdingOutlook.js";
import {
  chatAboutOpportunities,
  explainOpportunityGrounded,
} from "../services/aiExplanation.service.js";

export async function getOpportunity(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const { symbol } = req.params;
    const [evaluated, user] = await Promise.all([
      strategyService.findOpportunity(symbol, req.user!.userId),
      userRepository.findById(req.user!.userId),
    ]);
    // Held at Watch against the user's own timeframe signal - the same as their radar list.
    const held = await holdDetailForTimeframe(evaluated, symbol, user?.traderType, evaluated.regime.indicators.ltp ?? null);
    // ...and read over the user's holding period, not only to expiry.
    const traderType = user?.traderType;
    const { ltp, averageIv } = evaluated.regime.indicators;
    const result = traderType
      ? { ...held, opportunities: held.opportunities.map((opp) => ({ ...opp, holdingOutlook: holdingOutlook(traderType, { strategy: opp.strategy, legs: opp.legs, spot: ltp, atmIv: averageIv }) })) }
      : held;

    return sendSuccess(res, result, "Opportunity evaluated successfully");
  } catch (error) {
    next(error);
    return;
  }
}

/**
 * QuantPilot.AI explanation for one specific opportunity. Re-fetches the
 * live opportunity list rather than trusting a client-supplied payoff/score
 * - prices move, and the explanation must describe the current real
 * numbers, not whatever the client happened to cache.
 */
export async function explainOpportunityHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const { symbol } = req.params;
    const { strategy, question } = req.body as ExplainOpportunityInput;

    const [result, user] = await Promise.all([
      strategyService.findOpportunity(symbol, req.user!.userId),
      userRepository.findById(req.user!.userId),
    ]);
    const opportunity = result.opportunities.find(
      (item) => item.strategy === strategy,
    );

    if (!opportunity) {
      throw new NotFoundError(
        `No current ${strategy} opportunity for '${symbol}' to explain - it may no longer be available.`,
      );
    }

    const { explanation, sources } = await explainOpportunityGrounded(
      symbol,
      result.regime,
      opportunity,
      question,
      user?.explanationDetail,
      { prediction: result.prediction, advice: result.advice },
    );

    return sendSuccess(
      res,
      { explanation, sources },
      "Explanation generated successfully",
    );
  } catch (error) {
    next(error);
    return;
  }
}

/**
 * QuantPilot.AI conversational Q&A over the live opportunity list (PRD
 * §24, §25, §32). Re-fetches opportunity data on every call rather than
 * trusting client-supplied history/data, so answers always reflect current
 * prices even mid-conversation.
 */
export async function chatOpportunityHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const { symbol, strategy, message, history } =
      req.body as ChatOpportunityInput;

    const [result, user] = await Promise.all([
      strategyService.findOpportunity(symbol, req.user!.userId),
      userRepository.findById(req.user!.userId),
    ]);

    let opportunities = result.opportunities;

    if (strategy) {
      const match = opportunities.find((item) => item.strategy === strategy);

      if (!match) {
        throw new NotFoundError(
          `No current ${strategy} opportunity for '${symbol}' to discuss - it may no longer be available.`,
        );
      }

      opportunities = [match];
    }

    const { reply, sources } = await chatAboutOpportunities(
      symbol,
      result.regime,
      opportunities,
      result.noOpportunityReason,
      (history ?? []).map(({ role, content }) => ({ role, content })),
      message,
      user?.explanationDetail,
      { prediction: result.prediction, advice: result.advice },
    );

    return sendSuccess(
      res,
      { reply, sources },
      "Chat response generated successfully",
    );
  } catch (error) {
    next(error);
    return;
  }
}

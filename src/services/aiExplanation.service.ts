import { logger } from "../utils/logger.js";
import { ExternalServiceError } from "../utils/errors.js";
import type { MarketRegimeDto } from "../models/marketRegime.model.js";
import type { AdviceDto, PredictionDto } from "../models/prediction.model.js";
import type { ScoredOpportunityDto } from "../models/strategy.model.js";
import { generateLlmResponse, type LlmChatMessage } from "./llmProvider.service.js";
import { retrieve, type RetrievedChunk } from "./retrieval.service.js";
import { enforceSafeLanguage } from "./radarOutput.js";
import { STRATEGY_LABELS } from "./strategyCatalog.js";

/**
 * QuantPilot.AI - retrieval-augmented explanations.
 *
 * Every answer is grounded in three kinds of retrieved context, each with
 * citable ids:
 *   [D]  the live computed data for this underlying (regime, opportunities,
 *        the engine's prediction and advice) - the ONLY source of numbers;
 *   [H#] how the most similar settled setups of each strategy turned out
 *        (case retrieval, similarCases.service.ts);
 *   [K#] playbook sections relevant to the question and strategies
 *        (knowledge retrieval, retrieval.service.ts) - concepts only.
 * The model explains; the engine decides. It never issues its own advice.
 */
const GROUNDING_RULES = `Grounding rules (always apply):
- Every number you mention (prices, strikes, premiums, max loss/profit,
  breakevens, Greeks, scores, probabilities, expected ranges, win rates)
  MUST come from the live data [D] or the similar-case history [H#]. Never
  invent, estimate, or adjust any figure yourself - if a figure isn't in
  the context, say plainly that it isn't available.
- Use the playbook [K#] only for concepts: how a strategy works, when it
  fits, what breaks it. Never take numbers from it.
- Cite what you rely on inline with its id, e.g. "... unlimited upside risk [K2]", "... 62% of similar setups won [H1]", "... max loss Rs 4,200 [D]".
- The engine's own prediction and advice (TRADE / WATCH / NO_TRADE, why
  this, why not others) are in [D]. You may explain them exactly as
  computed. Never give a recommendation of your own, never contradict the
  engine's action, and never predict where the market will move beyond
  what the prediction in [D] states.
- Past outcomes [H#] describe what happened in those cases, not what will
  happen. Always state their sample size, and call a small sample weak evidence.
- If the context doesn't answer the question, say so instead of guessing.`;

const EXPLAIN_SYSTEM_PROMPT = `You are QuantPilot.AI, an assistant inside TradeBuddy that explains
already-computed options trading opportunities to retail users in plain,
simple English. Keep the tone calm, factual and educational, not hype.
Mention the real risk (max loss) as clearly as the potential reward.
Never invent, estimate, or adjust any figure yourself.

${GROUNDING_RULES}`;

const CHAT_SYSTEM_PROMPT = `You are QuantPilot.AI, a conversational assistant inside TradeBuddy that
answers user questions about already-computed options trading opportunities.
Keep answers short (2-6 sentences unless the question needs a list),
factual, and balanced - mention real risk alongside reward. Conversation
history gives context for follow-ups, but every factual claim in every turn
must be traceable to the context given with that turn.

${GROUNDING_RULES}`;

export type ExplanationDetailLevel = "SIMPLE" | "STANDARD" | "DETAILED";

/**
 * PRD §32's "personalize explanation complexity" - appended to whichever
 * system prompt is in use, without touching the grounding rules.
 */
const DETAIL_LEVEL_INSTRUCTIONS: Record<ExplanationDetailLevel, string> = {
  SIMPLE: `This user is new to options trading. Avoid jargon - the first
time you use a term like "strike," "premium," "breakeven," or a Greek
(delta/theta/vega), briefly explain what it means in plain words. Keep
sentences short and concrete; prefer rupee amounts over ratios.`,
  STANDARD: `Assume the user understands basic options terminology (strikes,
premium, expiry, buy/sell) but briefly clarify less common terms (Greeks,
IV, probability of profit) when you mention them.`,
  DETAILED: `This user is experienced with options. You may use standard
terminology freely (delta, theta, vega, IV, breakeven) without re-explaining
it, and can go into more depth on the reasoning behind the score and Greeks.`,
};

function withDetailLevel(systemPrompt: string, detailLevel: ExplanationDetailLevel = "STANDARD"): string {
  return `${systemPrompt}\n\n${DETAIL_LEVEL_INSTRUCTIONS[detailLevel]}`;
}

/** The engine's own prediction/advice, passed through so the model can explain them. */
export interface EngineContext {
  prediction?: PredictionDto | null;
  advice?: AdviceDto;
}

export interface Source {
  id: string;
  kind: "LIVE_DATA" | "HISTORY" | "PLAYBOOK";
  title: string;
}

export interface GroundedContext {
  prompt: string;
  sources: Source[];
}

const DEFAULT_EXPLAIN_QUERY = "why this strategy fits when it fits what breaks it risk max loss breakeven";

/**
 * Assembles the retrieval context for one question. Exported for tests and
 * the admin retrieval preview - it's the whole "R" of the RAG.
 */
export function buildGroundedContext(
  underlyingSymbol: string,
  regime: MarketRegimeDto,
  opportunities: ScoredOpportunityDto[],
  noOpportunityReason: string | null,
  question: string | undefined,
  engine: EngineContext = {}
): GroundedContext {
  const strategies = opportunities.map((opp) => opp.strategy);
  const conceptTags = [
    ...(opportunities.some((opp) => opp.eventRisk) ? ["event"] : []),
    ...(regime.dataQuality && regime.dataQuality.status !== "GOOD" ? ["data quality"] : []),
    ...(engine.advice?.action === "NO_TRADE" ? ["no trade"] : []),
    ...(opportunities.some((opp) => opp.similarCases) ? ["history"] : []),
    "prediction",
  ];
  // A user's question is searched as asked - the live strategy already
  // gets its own reserved slots via contextTags, so appending it here would
  // let it out-rank what the user actually asked about. With no question,
  // search for the standard explanation topics around the live setup.
  const query = question
    ? question
    : [DEFAULT_EXPLAIN_QUERY, ...strategies.map((strategy) => STRATEGY_LABELS[strategy]), regime.condition.replace(/_/g, " "), engine.advice?.action === "NO_TRADE" ? "no trade" : ""].join(" ");

  const knowledge: RetrievedChunk[] = retrieve(query, { k: 5, contextTags: [...strategies, ...conceptTags] });

  const history = opportunities
    .filter((opp) => opp.similarCases)
    .map((opp, i) => ({
      id: `H${i + 1}`,
      strategy: opp.strategy,
      cases: opp.similarCases!,
    }));

  // Live data, trimmed of bulky fields the model doesn't need (payoff curve points).
  const liveData = {
    underlyingSymbol,
    regime: { condition: regime.condition, sentiment: regime.sentiment, indicators: regime.indicators, dataQuality: regime.dataQuality },
    prediction: engine.prediction ?? null,
    advice: engine.advice ?? null,
    noOpportunityReason,
    opportunities: opportunities.map((opp) => ({ ...opp, payoff: { ...opp.payoff, curvePoints: undefined }, similarCases: undefined })),
  };

  const prompt = [
    `[D] LIVE COMPUTED DATA (the only source of numbers):\n${JSON.stringify(liveData, null, 2)}`,
    history.length
      ? `SIMILAR PAST SETUPS (settled outcomes, retrieved):\n${history
          .map((item) => `[${item.id}] ${STRATEGY_LABELS[item.strategy]}: ${item.cases.summary} Reliability ${item.cases.reliability}. ${JSON.stringify({ winRate: item.cases.winRate, avgReturnOnRisk: item.cases.avgReturnOnRisk, worstReturnOnRisk: item.cases.worstReturnOnRisk, examples: item.cases.examples })}`)
          .join("\n")}`
      : "SIMILAR PAST SETUPS: none retrieved.",
    knowledge.length
      ? `PLAYBOOK (concepts only):\n${knowledge.map((chunk, i) => `[K${i + 1}] ${chunk.title} - ${chunk.heading}: ${chunk.text}`).join("\n\n")}`
      : "PLAYBOOK: nothing relevant retrieved.",
  ].join("\n\n");

  return {
    prompt,
    sources: [
      { id: "D", kind: "LIVE_DATA", title: `Live computed data for ${underlyingSymbol}` },
      ...history.map((item) => ({ id: item.id, kind: "HISTORY" as const, title: `Similar past ${STRATEGY_LABELS[item.strategy]} setups` })),
      ...knowledge.map((chunk, i) => ({ id: `K${i + 1}`, kind: "PLAYBOOK" as const, title: `${chunk.title} - ${chunk.heading}` })),
    ],
  };
}

export interface GroundedExplanation {
  explanation: string;
  sources: Source[];
}

export async function explainOpportunityGrounded(
  underlyingSymbol: string,
  regime: MarketRegimeDto,
  opportunity: ScoredOpportunityDto,
  question?: string,
  detailLevel?: ExplanationDetailLevel,
  engine: EngineContext = {}
): Promise<GroundedExplanation> {
  const context = buildGroundedContext(underlyingSymbol, regime, [opportunity], null, question, engine);

  const userPrompt = question
    ? `${context.prompt}\n\nThe user asks: "${question}"\n\nAnswer using only the context above, citing sources.`
    : `${context.prompt}\n\nExplain in 3-6 short sentences, citing sources: why this strategy was selected for this market setup, what the real risk (max loss) and reward (max profit/breakeven) are, what the score and the engine's advice reflect, what would invalidate it, and what similar past setups show (with their sample size).`;

  try {
    const explanation = await generateLlmResponse(withDetailLevel(EXPLAIN_SYSTEM_PROMPT, detailLevel), [{ role: "user", content: userPrompt }], 700);
    return { explanation: enforceSafeLanguage(explanation), sources: context.sources };
  } catch (error) {
    logger.error({ error, underlyingSymbol, strategy: opportunity.strategy }, "Failed to generate AI explanation");
    if (error instanceof ExternalServiceError) throw error;
    throw new ExternalServiceError("Failed to generate AI explanation");
  }
}

/** String-only form kept for existing callers. */
export async function explainOpportunity(
  underlyingSymbol: string,
  regime: MarketRegimeDto,
  opportunity: ScoredOpportunityDto,
  question?: string,
  detailLevel?: ExplanationDetailLevel,
  engine: EngineContext = {}
): Promise<string> {
  return (await explainOpportunityGrounded(underlyingSymbol, regime, opportunity, question, detailLevel, engine)).explanation;
}

export interface ChatOpportunityResult {
  reply: string;
  sources: Source[];
}

/**
 * Conversational counterpart - grounded the same way, re-retrieved for
 * every turn (the question changes what's relevant), and callers re-fetch
 * live opportunity data every turn so the numbers are never stale.
 */
export async function chatAboutOpportunities(
  underlyingSymbol: string,
  regime: MarketRegimeDto,
  opportunities: ScoredOpportunityDto[],
  noOpportunityReason: string | null,
  history: LlmChatMessage[],
  message: string,
  detailLevel?: ExplanationDetailLevel,
  engine: EngineContext = {}
): Promise<ChatOpportunityResult> {
  const context = buildGroundedContext(underlyingSymbol, regime, opportunities, noOpportunityReason, message, engine);

  const turns: LlmChatMessage[] = [
    ...history,
    { role: "user", content: `${context.prompt}\n\nUser question: "${message}"\n\nAnswer using only the context above and the prior conversation for context, citing sources.` },
  ];

  try {
    const reply = await generateLlmResponse(withDetailLevel(CHAT_SYSTEM_PROMPT, detailLevel), turns, 600);
    return { reply: enforceSafeLanguage(reply), sources: context.sources };
  } catch (error) {
    logger.error({ error, underlyingSymbol }, "Failed to generate AI chat response");
    if (error instanceof ExternalServiceError) throw error;
    throw new ExternalServiceError("Failed to generate AI chat response");
  }
}

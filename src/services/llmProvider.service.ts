import OpenAI from "openai";
import { env } from "../config/env.js";
import { ExternalServiceError } from "../utils/errors.js";

export interface LlmChatMessage {
  role: "user" | "assistant";
  content: string;
}

let openaiClient: OpenAI | null = null;

function getOpenAIClient(): OpenAI {
  if (!openaiClient) {
    openaiClient = new OpenAI({ apiKey: env.openai.apiKey });
  }

  return openaiClient;
}

/**
 * QuantPilot.AI's LLM transport - OpenAI only. A pure pass-through: it holds
 * no domain logic, only the request/response plumbing for callers that
 * supply their own system prompt and message history.
 */
export async function generateLlmResponse(
  systemPrompt: string,
  messages: LlmChatMessage[],
  maxTokens = 500,
): Promise<string> {
  if (!env.openai.apiKey) {
    throw new ExternalServiceError(
      "OpenAI API key not configured - set OPENAI_API_KEY to enable AI explanations.",
    );
  }

  const client = getOpenAIClient();

  try {
    const response = await client.chat.completions.create({
      model: env.openai.model,
      max_tokens: maxTokens,
      temperature: 0.3,
      messages: [
        { role: "system", content: systemPrompt },
        ...messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      ],
    });

    const text = response.choices[0]?.message?.content?.trim();

    if (!text) {
      throw new ExternalServiceError("OpenAI returned an empty response");
    }

    return text;
  } catch (error) {
    if (error instanceof ExternalServiceError) {
      throw error;
    }

    if (error instanceof OpenAI.APIError) {
      throw new ExternalServiceError(`OpenAI request failed: ${error.message}`);
    }

    throw new ExternalServiceError("Failed to reach OpenAI");
  }
}

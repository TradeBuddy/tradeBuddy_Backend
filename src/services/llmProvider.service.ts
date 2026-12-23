import OpenAI from "openai";
import { ExternalServiceError } from "../utils/errors.js";
import { getAiSettings } from "./aiSettings.service.js";

export interface LlmChatMessage {
  role: "user" | "assistant";
  content: string;
}
export interface LlmOptions {
  /** Ask for a single JSON object. */
  json?: boolean;
  timeoutMs?: number;
}

/** `status`: the provider's HTTP status, null when it wasn't reached. */
export class LlmRequestError extends ExternalServiceError {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}

let cached: { apiKey: string; client: OpenAI } | null = null;

function clientFor(apiKey: string): OpenAI {
  if (cached?.apiKey !== apiKey) cached = { apiKey, client: new OpenAI({ apiKey, maxRetries: 1 }) };
  return cached.client;
}

/** Reasoning models take no temperature and count their thinking in the output limit. */
const isReasoningModel = (model: string) => /^(o\d|gpt-5)/.test(model);
const REASONING_HEADROOM = 2_000;

/** Plain words per failure - the provider's own text can carry part of the key, and users see these. */
function messageFor(status: number | undefined, model: string): string {
  if (status === 401 || status === 403) return "The AI key was refused - an admin needs to check it in AI settings";
  if (status === 404) return `The AI model "${model}" isn't available for this key`;
  if (status === 429) return "The AI account is out of credit or over its limit";
  if (status === 400) return `The AI model "${model}" refused the request`;
  return "The AI service didn't answer - try again in a moment";
}

/**
 * QuantPilot.AI's LLM transport - OpenAI only. A pure pass-through: it holds
 * no domain logic, only the request/response plumbing for callers that
 * supply their own system prompt and message history. Key and model come from
 * Admin > AI settings (aiSettings.service.ts).
 */
export async function generateLlmResponse(systemPrompt: string, messages: LlmChatMessage[], maxTokens = 500, options: LlmOptions = {}): Promise<string> {
  const { apiKey, model } = getAiSettings();
  if (!apiKey) throw new ExternalServiceError("AI is not set up yet - an admin can add the key in AI settings");

  try {
    const response = await clientFor(apiKey).chat.completions.create(
      {
        model,
        ...(isReasoningModel(model) ? { max_completion_tokens: maxTokens + REASONING_HEADROOM } : { max_tokens: maxTokens, temperature: 0.3 }),
        ...(options.json ? { response_format: { type: "json_object" as const } } : {}),
        messages: [{ role: "system", content: systemPrompt }, ...messages.map(({ role, content }) => ({ role, content }))],
      },
      { timeout: options.timeoutMs ?? 60_000 }
    );
    const text = response.choices[0]?.message?.content?.trim();
    if (!text) throw new ExternalServiceError("The AI returned an empty answer");
    return text;
  } catch (error) {
    if (error instanceof ExternalServiceError) throw error;
    const status = error instanceof OpenAI.APIError ? error.status : undefined;
    throw new LlmRequestError(messageFor(status, model), status ?? null);
  }
}

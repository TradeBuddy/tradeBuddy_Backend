import axios from "axios";
import { env } from "../../config/env.js";

/**
 * Minimal Telegram Bot API wrapper for the two-way bot (upstoxAutoLogin.service.ts).
 * One-way alert delivery lives in alertChannels.service.ts and is untouched.
 */

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  text?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

function apiUrl(method: string): string {
  if (!env.notifications.telegramBotToken) throw new Error("TELEGRAM_BOT_TOKEN is not set");
  return `https://api.telegram.org/bot${env.notifications.telegramBotToken}/${method}`;
}

export async function sendMessage(chatId: string, text: string): Promise<void> {
  await axios.post(apiUrl("sendMessage"), { chat_id: chatId, text, disable_web_page_preview: true }, { timeout: 15_000 });
}

/** Best effort - removes the user's message (e.g. the OTP) from the chat once used. */
export async function deleteMessage(chatId: string, messageId: number): Promise<void> {
  await axios.post(apiUrl("deleteMessage"), { chat_id: chatId, message_id: messageId }, { timeout: 15_000 }).catch(() => undefined);
}

/** Long poll: resolves after up to `timeoutSeconds` with any updates after `offset`. */
export async function getUpdates(offset: number, timeoutSeconds: number): Promise<TelegramUpdate[]> {
  const response = await axios.get<{ ok: boolean; result: TelegramUpdate[] }>(apiUrl("getUpdates"), {
    params: { offset, timeout: timeoutSeconds, allowed_updates: JSON.stringify(["message"]) },
    timeout: (timeoutSeconds + 10) * 1000,
  });
  return response.data.result ?? [];
}

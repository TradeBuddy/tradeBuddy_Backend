import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import * as repo from "../../repositories/subscription.repository.js";
import * as telegram from "../../integrations/telegram/telegram.client.js";

/**
 * Subscription notices: stored in-app (the dashboard and My Subscription read them) and pushed to the user's
 * Telegram chat when they've set one in their alert settings. Each notice has a dedupeKey, so a reminder or an
 * activation is never sent twice - however many times the sweep or a payment callback runs.
 */

export type NoticeKind = "TRIAL_STARTED" | "TRIAL_ENDING" | "RENEWAL_REMINDER" | "ACTIVATED" | "RENEWED" | "CANCELLED" | "PAYMENT_FAILED" | "EXPIRED" | "ACCESS_GRANTED";

/** Indian date, e.g. "27 Nov 2026". */
export const istDate = (at: Date) => at.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });

function telegramChatOf(prefs: unknown): string | null {
  const chat = (prefs as { channels?: { telegramChatId?: unknown } } | null)?.channels?.telegramChatId;
  return typeof chat === "string" && chat.trim() ? chat.trim() : null;
}

export async function notify(userId: string, kind: NoticeKind, dedupeKey: string, title: string, message: string): Promise<boolean> {
  try {
    const created = await repo.createNotice(repo.client(), { userId, kind, dedupeKey, title, message });
    if (!created) return false;
    if (env.notifications.telegramBotToken) {
      const user = await repo.findUser(repo.client(), userId);
      const chat = telegramChatOf(user?.tradeAlertPrefs);
      if (chat) await telegram.sendMessage(chat, `TradeBuddy - ${title}\n${message}`).catch((error) => logger.warn({ error, userId, kind }, "Subscription notice: Telegram delivery failed"));
    }
    return true;
  } catch (error) {
    // A notice must never break the payment or sweep that raised it.
    logger.warn({ error, userId, kind }, "Subscription notice could not be recorded");
    return false;
  }
}

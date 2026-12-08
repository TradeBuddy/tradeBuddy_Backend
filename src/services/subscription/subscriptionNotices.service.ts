import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import * as repo from "../../repositories/subscription.repository.js";
import * as telegram from "../../integrations/telegram/telegram.client.js";
import { appLink, deliver } from "../notifications/userNotifier.js";

/**
 * Subscription notices: stored in-app (the dashboard and My Subscription read them), emailed, sent on WhatsApp to the
 * user's verified number, and pushed to their Telegram chat when they've set one. Each notice has a dedupeKey, so a
 * reminder or an activation is never sent twice - however many times the sweep or a payment callback runs.
 */

export type NoticeKind = "TRIAL_STARTED" | "TRIAL_ENDING" | "RENEWAL_REMINDER" | "ACTIVATED" | "RENEWED" | "CANCELLED" | "PAYMENT_FAILED" | "EXPIRED" | "ACCESS_GRANTED";

/** Indian date, e.g. "27 Nov 2026". */
export const istDate = (at: Date) => at.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
/** Indian time, e.g. "6:30 pm". */
export const istTime = (at: Date) => at.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });

export interface NoticeLink {
  label: string;
  url: string;
}

/** Straight to checkout with this plan picked (renewing "the same plan"); the plan list when it's no longer sold. */
export function renewLink(plan: { id: string; name: string; isActive: boolean; isTrial: boolean }): NoticeLink {
  return plan.isActive && !plan.isTrial
    ? { label: `Renew ${plan.name}`, url: appLink(`/pricing?plan=${encodeURIComponent(plan.id)}`) }
    : { label: "Choose a plan", url: appLink("/pricing") };
}
export const choosePlanLink = (): NoticeLink => ({ label: "Choose a plan", url: appLink("/pricing") });
export const mySubscriptionLink = (label = "View your subscription"): NoticeLink => ({ label, url: appLink("/subscription") });

function telegramChatOf(prefs: unknown): string | null {
  const chat = (prefs as { channels?: { telegramChatId?: unknown } } | null)?.channels?.telegramChatId;
  return typeof chat === "string" && chat.trim() ? chat.trim() : null;
}

export async function notify(userId: string, kind: NoticeKind, dedupeKey: string, title: string, message: string, link?: NoticeLink): Promise<boolean> {
  try {
    const created = await repo.createNotice(repo.client(), { userId, kind, dedupeKey, title, message });
    if (!created) return false;
    const user = await repo.findUser(repo.client(), userId);
    if (!user) return true;
    // Email + WhatsApp in the background: a payment callback or the sweep doesn't wait on SMTP or WhatsApp.
    void deliver(user, { event: kind, subject: title, lines: [message], cta: link });
    if (env.notifications.telegramBotToken) {
      const chat = telegramChatOf(user.tradeAlertPrefs);
      if (chat) await telegram.sendMessage(chat, `TradeBuddy - ${title}\n${message}${link ? `\n${link.label}: ${link.url}` : ""}`).catch((error) => logger.warn({ error, userId, kind }, "Subscription notice: Telegram delivery failed"));
    }
    return true;
  } catch (error) {
    // A notice must never break the payment or sweep that raised it.
    logger.warn({ error, userId, kind }, "Subscription notice could not be recorded");
    return false;
  }
}

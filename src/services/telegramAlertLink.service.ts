import { randomBytes } from "node:crypto";
import { prisma } from "../config/database.js";
import { env } from "../config/env.js";
import * as userRepository from "../repositories/user.repository.js";
import { alertPrefsFor, type AlertPrefs } from "./lockedTradeRules.js";

/**
 * One-tap Telegram for alerts: the app gives a t.me/<bot>?start=a_<code> link; when the user taps Start, the bot
 * (upstoxAutoLogin.service's message loop) calls linkAlertChat, which saves that chat as the user's Telegram alert
 * channel and switches on the Radar's BUY / SELL messages - no chat id to look up. Needs the bot's message loop, which
 * runs when UPSTOX_AUTO_LOGIN_ENABLED is on; otherwise the app shows the manual steps.
 */
const LINK_TTL_MS = 15 * 60_000;
export const ALERT_LINK_PREFIX = "a_";

export function telegramAlertLinkAvailable(): boolean {
  return Boolean(env.notifications.telegramBotToken && env.notifications.telegramBotUsername && env.upstoxAutoLogin.enabled);
}

export async function createAlertLink(userId: string, now = Date.now()): Promise<{ available: boolean; url: string | null; expiresAt: string | null; botUsername: string | null }> {
  const botUsername = env.notifications.telegramBotUsername || null;
  if (!telegramAlertLinkAvailable()) return { available: false, url: null, expiresAt: null, botUsername };
  const code = `${ALERT_LINK_PREFIX}${randomBytes(12).toString("base64url")}`;
  const expiresAt = new Date(now + LINK_TTL_MS).toISOString();
  await userRepository.patchTradeAlertPrefs(userId, { telegramAlertLink: { code, expiresAt } });
  return { available: true, url: `https://t.me/${botUsername}?start=${code}`, expiresAt, botUsername };
}

/** Links the chat that sent /start <code>; returns the reply to send. */
export async function linkAlertChat(code: string, chatId: string, now = Date.now()): Promise<string> {
  const user = await prisma.user.findFirst({ where: { tradeAlertPrefs: { path: ["telegramAlertLink", "code"], equals: code } }, select: { id: true, riskLevel: true, tradeAlertPrefs: true } });
  const stored = (user?.tradeAlertPrefs ?? {}) as Partial<AlertPrefs> & { telegramAlertLink?: { code: string; expiresAt: string } };
  if (!user || !stored.telegramAlertLink || Date.parse(stored.telegramAlertLink.expiresAt) < now) {
    return "That link has expired. Open the Options Radar in TradeBuddy and tap \"Connect Telegram\" again.";
  }
  const channels = { ...alertPrefsFor(user.riskLevel, stored).channels, telegramChatId: chatId };
  await userRepository.patchTradeAlertPrefs(user.id, { channels, radarSignalAlerts: true, telegramAlertLink: null });
  return "✅ Connected. You'll get the Options Radar's BUY and SELL messages here (\"What to buy now\"). TradeBuddy never places orders. To stop, switch alerts off on the Radar.";
}

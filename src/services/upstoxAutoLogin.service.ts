import { randomBytes } from "node:crypto";
import type { UpstoxAutoLogin } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import { decryptSecret, encryptSecret, parseKey } from "../utils/secretBox.js";
import { isIstWeekday, isNseHoliday, isSameIstDay } from "../utils/marketHours.js";
import { startDailyIstJob } from "../utils/dailySchedule.js";
import * as repository from "../repositories/upstoxAutoLogin.repository.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import * as telegram from "../integrations/telegram/telegram.client.js";
import type { TelegramMessage } from "../integrations/telegram/telegram.client.js";
import { closeBrowser, startUpstoxLogin } from "../integrations/upstox/upstox.browserLogin.js";
import type { UpstoxLoginSession } from "../integrations/upstox/upstox.browserLogin.js";
import * as connectionService from "./connection.service.js";
import { ALERT_LINK_PREFIX, linkAlertChat } from "./telegramAlertLink.service.js";

/**
 * Morning Upstox login over Telegram, no approval tap:
 *  1. At UPSTOX_AUTO_LOGIN_AT (IST, trading days) - or when the user sends /login -
 *     the server opens Upstox's login page headlessly and enters the user's mobile,
 *     so Upstox texts them an OTP.
 *  2. The bot asks for it; the user replies with the OTP in Telegram.
 *  3. The server enters the OTP and the stored PIN, catches the OAuth redirect and
 *     finishes through connectionService.handleCallback - the same path as a normal login.
 * Users who are set up here are skipped by the Access Token Request job
 * (connectionRepository.findSchedulableConnections), so they get no approval prompt.
 */

const MAX_OTP_TRIES = 3;
const LINK_TTL_MS = 30 * 60_000;
const IST_OFFSET_MS = 330 * 60_000;
const MARKET_CLOSE_MINUTES = 15 * 60 + 30;

const HELP =
  "Commands:\n/login - start an Upstox login now\n/status - today's connection\n/pause - stop the morning login\n/resume - turn it back on\n/cancel - abandon a login waiting for an OTP";

interface ActiveLogin {
  userId: string;
  chatId: string;
  session: UpstoxLoginSession;
  tries: number;
  busy: boolean;
  timer: NodeJS.Timeout;
}

/** userId -> the login currently waiting for an OTP. In memory: a restart drops it and the user sends /login. */
const active = new Map<string, ActiveLogin>();

function key(): Buffer {
  return parseKey(env.upstoxAutoLogin.credentialsKey);
}

async function reply(chatId: string, text: string): Promise<void> {
  try {
    await telegram.sendMessage(chatId, text);
  } catch (error) {
    logger.error({ error, chatId }, "Telegram sendMessage failed");
  }
}

// ---------------------------------------------------------------- settings API

export interface AutoLoginStatusDto {
  configured: boolean;
  enabled: boolean;
  mobileLast4: string | null;
  telegramLinked: boolean;
  /** Present while not linked: open it (or send `/start <code>` to the bot) to link this account's chat. */
  telegramLink: string | null;
  telegramLinkCode: string | null;
  /** The bot's @username (no @), or null when TELEGRAM_BOT_USERNAME is unset. */
  telegramBot: string | null;
  lastAttemptAt: string | null;
  lastResult: string | null;
  lastError: string | null;
  /** Server-side switch and time - so the app can say when (or that) the morning message comes. */
  serverEnabled: boolean;
  loginAtIst: string;
}

function linkFor(code: string | null): string | null {
  return code && env.notifications.telegramBotUsername ? `https://t.me/${env.notifications.telegramBotUsername}?start=${code}` : null;
}

function toDto(row: UpstoxAutoLogin | null): AutoLoginStatusDto {
  const linkLive = Boolean(row?.telegramLinkCode && row.telegramLinkExpiresAt && row.telegramLinkExpiresAt > new Date());
  const code = !row?.telegramChatId && linkLive ? row!.telegramLinkCode : null;
  return {
    configured: Boolean(row),
    enabled: row?.enabled ?? false,
    mobileLast4: row?.mobileLast4 ?? null,
    telegramLinked: Boolean(row?.telegramChatId),
    telegramLink: linkFor(code),
    telegramLinkCode: code,
    telegramBot: env.notifications.telegramBotUsername || null,
    lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
    lastResult: row?.lastResult ?? null,
    lastError: row?.lastError ?? null,
    serverEnabled: env.upstoxAutoLogin.enabled,
    loginAtIst: env.upstoxAutoLogin.at,
  };
}

export async function getStatus(userId: string): Promise<AutoLoginStatusDto> {
  return toDto(await repository.findByUserId(userId));
}

export async function saveCredentials(userId: string, input: { mobile: string; pin: string }): Promise<AutoLoginStatusDto> {
  let k: Buffer;
  try {
    k = key();
  } catch {
    throw new BadRequestError("Auto-login is not available: the server has no CREDENTIALS_ENCRYPTION_KEY");
  }
  let row = await repository.saveCredentials({
    userId,
    mobileEnc: encryptSecret(input.mobile, k),
    pinEnc: encryptSecret(input.pin, k),
    mobileLast4: input.mobile.slice(-4),
  });
  if (!row.telegramChatId) row = await issueLinkCode(userId);
  return toDto(row);
}

async function issueLinkCode(userId: string): Promise<UpstoxAutoLogin> {
  return repository.setLinkCode(userId, randomBytes(12).toString("base64url"), new Date(Date.now() + LINK_TTL_MS));
}

export async function createTelegramLink(userId: string): Promise<AutoLoginStatusDto> {
  if (!(await repository.findByUserId(userId))) throw new NotFoundError("Save your Upstox mobile and PIN first");
  return toDto(await issueLinkCode(userId));
}

export async function setEnabled(userId: string, enabled: boolean): Promise<AutoLoginStatusDto> {
  if (!(await repository.findByUserId(userId))) throw new NotFoundError("Auto-login is not set up");
  if (!enabled) await abort(userId);
  return toDto(await repository.setEnabled(userId, enabled));
}

export async function removeCredentials(userId: string): Promise<void> {
  await abort(userId);
  await repository.remove(userId);
}

// ---------------------------------------------------------------- login flow

async function finish(login: ActiveLogin): Promise<void> {
  clearTimeout(login.timer);
  if (active.get(login.userId) === login) active.delete(login.userId);
  await login.session.close();
}

async function abort(userId: string): Promise<boolean> {
  const login = active.get(userId);
  if (!login) return false;
  await finish(login);
  return true;
}

async function expire(login: ActiveLogin): Promise<void> {
  if (login.busy) {
    // An OTP is being checked right now - let that attempt decide.
    login.timer = setTimeout(() => void expire(login), 30_000);
    return;
  }
  await finish(login);
  await repository.recordResult(login.userId, "OTP_TIMEOUT", null).catch(() => undefined);
  await reply(login.chatId, "⌛ No OTP received in time, so this login was dropped. Send /login when you're ready.");
}

/** Opens the Upstox page and gets the OTP sent. Messages the user either way. */
export async function startLogin(row: UpstoxAutoLogin, trigger: "scheduled" | "manual"): Promise<void> {
  const chatId = row.telegramChatId;
  if (!chatId) return;
  if (active.has(row.userId)) {
    await reply(chatId, "A login is already waiting for your OTP - reply with it, or send /cancel.");
    return;
  }

  let session: UpstoxLoginSession;
  try {
    const mobile = decryptSecret(row.mobileEnc, key());
    const { loginUrl } = await connectionService.getLoginUrl(row.userId);
    if (trigger === "manual") await reply(chatId, "⏳ Opening Upstox login…");
    session = await startUpstoxLogin(loginUrl, mobile, row.userId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ error, userId: row.userId }, "Upstox auto-login could not start");
    await repository.recordResult(row.userId, "FAILED", message).catch(() => undefined);
    await reply(chatId, `⚠️ Couldn't start the Upstox login: ${message}\nSend /login to try again.`);
    return;
  }

  const minutes = Math.round(env.upstoxAutoLogin.otpTimeoutMs / 60_000);
  const login: ActiveLogin = { userId: row.userId, chatId, session, tries: 0, busy: false, timer: undefined as unknown as NodeJS.Timeout };
  login.timer = setTimeout(() => void expire(login), env.upstoxAutoLogin.otpTimeoutMs);
  active.set(row.userId, login);

  const opener = trigger === "scheduled" ? "☀️ Good morning! Time to connect Upstox for today.\n" : "";
  await reply(chatId, `${opener}Upstox has sent an OTP to ******${row.mobileLast4}. Reply here with the OTP within ${minutes} minutes.`);
}

async function submitOtp(login: ActiveLogin, otp: string): Promise<void> {
  if (login.busy) {
    await reply(login.chatId, "Still checking the previous OTP - one moment.");
    return;
  }
  login.busy = true;
  try {
    const row = await repository.findByUserId(login.userId);
    if (!row) {
      await finish(login);
      return;
    }
    await reply(login.chatId, "⏳ Logging in…");
    const result = await login.session.submitOtp(otp, decryptSecret(row.pinEnc, key()));

    if (result.ok) {
      await finish(login);
      try {
        await connectionService.handleCallback(result.code, result.state);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await repository.recordResult(login.userId, "FAILED", message);
        await reply(login.chatId, `⚠️ Upstox logged in, but saving the token failed: ${message}\nSend /login to try again.`);
        return;
      }
      await repository.recordResult(login.userId, "CONNECTED", null);
      await reply(login.chatId, "✅ Upstox connected - TradeBuddy is live for today.");
      return;
    }

    if (result.reason === "OTP_REJECTED") {
      login.tries += 1;
      if (login.tries < MAX_OTP_TRIES) {
        await reply(login.chatId, `❌ ${result.message}. Check the OTP and send it again (${MAX_OTP_TRIES - login.tries} tries left).`);
        return;
      }
      await finish(login);
      await repository.recordResult(login.userId, "OTP_REJECTED", result.message);
      await reply(login.chatId, "❌ Too many wrong OTPs, so this login was dropped. Send /login for a fresh OTP.");
      return;
    }

    await finish(login);
    if (result.reason === "PIN_REJECTED") {
      // Retrying a wrong PIN every morning could lock the Upstox account - pause until it is re-saved.
      await repository.recordResult(login.userId, "PIN_REJECTED", result.message, { enabled: false });
      await reply(
        login.chatId,
        `❌ Upstox didn't accept the saved PIN (${result.message}). Morning login is paused so the account isn't locked - update your PIN in TradeBuddy to turn it back on.`
      );
      return;
    }
    await repository.recordResult(login.userId, "FAILED", result.message);
    await reply(login.chatId, `⚠️ Upstox login failed: ${result.message}\nSend /login to try again.`);
  } catch (error) {
    logger.error({ error, userId: login.userId }, "Upstox auto-login OTP step failed");
    await finish(login);
    await reply(login.chatId, "⚠️ Something went wrong during the login. Send /login to try again.");
  } finally {
    login.busy = false;
  }
}

async function connectedToday(userId: string, now: Date): Promise<boolean> {
  const connection = await connectionRepository.findActiveByUserId(userId);
  return connection?.status === "CONNECTED" && isSameIstDay(connection.lastTokenUpdatedAt, now);
}

// ---------------------------------------------------------------- bot

/** One incoming Telegram message. Private chats only - an OTP never belongs in a group. */
export async function handleIncomingMessage(message: TelegramMessage): Promise<void> {
  if (message.chat.type !== "private" || !message.text) return;
  const chatId = String(message.chat.id);
  const text = message.text.trim();
  const [command, arg] = text.split(/\s+/, 2);

  if (command === "/start" && arg?.startsWith(ALERT_LINK_PREFIX)) {
    await reply(chatId, await linkAlertChat(arg, chatId));
    return;
  }
  if (command === "/start" && arg) {
    const row = await repository.findByLinkCode(arg);
    if (!row || !row.telegramLinkExpiresAt || row.telegramLinkExpiresAt < new Date()) {
      await reply(chatId, "That link has expired. Open TradeBuddy's Upstox auto-login settings and link Telegram again.");
      return;
    }
    await repository.linkChat(row.userId, chatId);
    await reply(
      chatId,
      `✅ Linked. Every trading day at ${env.upstoxAutoLogin.at} IST I'll start your Upstox login and ask for the OTP here.\n\n${HELP}`
    );
    return;
  }

  const row = await repository.findByChatId(chatId);
  if (!row) {
    await reply(chatId, "This chat isn't linked to a TradeBuddy account yet. Open TradeBuddy's Upstox auto-login settings and tap Link Telegram.");
    return;
  }

  const otp = text.replace(/[\s-]/g, "");
  if (/^\d{4,8}$/.test(otp)) {
    const login = active.get(row.userId);
    // The OTP is single-use, but there's no reason to leave it in the chat history.
    void telegram.deleteMessage(chatId, message.message_id);
    if (!login) {
      await reply(chatId, "No login is waiting for an OTP. Send /login to start one.");
      return;
    }
    await submitOtp(login, otp);
    return;
  }

  switch (command) {
    case "/login":
      if (!row.enabled) {
        await reply(chatId, "Auto-login is paused. Send /resume first (or update your PIN in TradeBuddy if it was rejected).");
        return;
      }
      await startLogin(row, "manual");
      return;
    case "/cancel":
      await reply(chatId, (await abort(row.userId)) ? "Cancelled." : "Nothing to cancel.");
      return;
    case "/pause":
      await setEnabled(row.userId, false);
      await reply(chatId, "⏸ Morning login paused. Send /resume to turn it back on.");
      return;
    case "/resume":
      await repository.setEnabled(row.userId, true);
      await reply(chatId, `▶️ Morning login is on - next one at ${env.upstoxAutoLogin.at} IST on the next trading day.`);
      return;
    case "/status": {
      const connected = await connectedToday(row.userId, new Date());
      await reply(
        chatId,
        `Upstox today: ${connected ? "✅ connected" : "❌ not connected"}\nMorning login: ${row.enabled ? `on (${env.upstoxAutoLogin.at} IST)` : "paused"}${
          row.lastResult ? `\nLast attempt: ${row.lastResult}` : ""
        }`
      );
      return;
    }
    default:
      await reply(chatId, HELP);
  }
}

/** The daily job: every ready user without today's token gets an OTP and a Telegram prompt. */
export async function runMorningLogins(now: Date = new Date()): Promise<{ prompted: number; skippedConnected: number; skippedDay: boolean }> {
  const istMinutes = Math.floor(((now.getTime() + IST_OFFSET_MS) % 86_400_000) / 60_000);
  // A restart after the close doesn't prompt anyone - tomorrow's run will.
  if (!isIstWeekday(now) || isNseHoliday(now) || istMinutes >= MARKET_CLOSE_MINUTES) {
    return { prompted: 0, skippedConnected: 0, skippedDay: true };
  }
  const summary = { prompted: 0, skippedConnected: 0, skippedDay: false };
  for (const row of await repository.findReady()) {
    try {
      if (await connectedToday(row.userId, now)) {
        summary.skippedConnected++;
        continue;
      }
      await startLogin(row, "scheduled");
      summary.prompted++;
    } catch (error) {
      logger.error({ error, userId: row.userId }, "Morning Upstox auto-login failed for user");
    }
  }
  logger.info(summary, "Morning Upstox auto-login run");
  return summary;
}

let polling = false;
let stopDailyJob: (() => void) | null = null;

async function pollLoop(): Promise<void> {
  let offset = 0;
  while (polling) {
    try {
      const updates = await telegram.getUpdates(offset, 30);
      for (const update of updates) {
        offset = update.update_id + 1;
        if (update.message) {
          // Not awaited: one user's 20-second OTP check must not hold up everyone else's messages.
          void handleIncomingMessage(update.message).catch((error) => logger.error({ error }, "Telegram message handling failed"));
        }
      }
    } catch (error) {
      // 409 = another instance (or a webhook) is consuming this bot's updates.
      logger.error({ error: error instanceof Error ? error.message : error }, "Telegram getUpdates failed - retrying in 5s");
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

export function startUpstoxAutoLogin(): void {
  if (!env.upstoxAutoLogin.enabled || polling) return;
  if (!env.notifications.telegramBotToken) {
    logger.warn("UPSTOX_AUTO_LOGIN_ENABLED is set but TELEGRAM_BOT_TOKEN is not - auto-login stays off");
    return;
  }
  try {
    key();
  } catch (error) {
    logger.warn({ error: (error as Error).message }, "Upstox auto-login stays off - fix CREDENTIALS_ENCRYPTION_KEY");
    return;
  }
  polling = true;
  void pollLoop();
  stopDailyJob = startDailyIstJob("upstox-auto-login", env.upstoxAutoLogin.at, async () => {
    await runMorningLogins();
    return true;
  });
  logger.info({ at: env.upstoxAutoLogin.at }, "Upstox Telegram auto-login started");
}

export async function stopUpstoxAutoLogin(): Promise<void> {
  polling = false;
  stopDailyJob?.();
  stopDailyJob = null;
  await Promise.all([...active.values()].map(finish));
  await closeBrowser();
}

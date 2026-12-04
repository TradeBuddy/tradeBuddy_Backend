import type { AlertPrefs, AlertSeverity } from "./lockedTradeRules.js";
import { SEVERITY_ORDER } from "./lockedTradeRules.js";

/**
 * External alert channels - next to the in-app popup, which is always on.
 *  - TELEGRAM: the platform's Telegram bot (TELEGRAM_BOT_TOKEN) messages the user's chat - a push to the phone.
 *  - WEBHOOK: an HTTPS POST of the alert to the user's own endpoint - for an email relay, Slack, ntfy and the like.
 * One event id (the alert id) across every channel. Each channel's outcome is returned for recording (status,
 * attempts, error, delay); failures are retried with backoff and never hold up the in-app alert.
 * I/O (fetch, sleep, clock) is injected, so the rules here are testable.
 */

export type ChannelName = "TELEGRAM" | "WEBHOOK";

export interface ChannelPrefs {
  telegramChatId?: string | null;
  webhookUrl?: string | null;
  /** Lowest severity sent outside the app (default HIGH - external channels are for what needs attention now). */
  externalMinSeverity?: AlertSeverity;
}

/** What a channel sends - the alert as the app shows it. */
export interface ChannelAlert {
  id: string;
  severity: AlertSeverity;
  title: string;
  message: string;
  suggestedAction: string;
  link: string;
  createdAt: string;
  dataTimestamp: string | null;
  recommendation: string | null;
}

export interface DeliveryResult {
  alertId: string;
  channel: ChannelName;
  status: "SENT" | "FAILED";
  attempts: number;
  error: string | null;
  /** Event time to delivery (ms). */
  delayMs: number;
}

export interface ChannelDeps {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  telegramBotToken: string | null;
  frontendUrl: string;
}

/** Later than this after its event, a delivery says it is late. */
export const LATE_DELIVERY_MS = 2 * 60_000;
const BACKOFF_MS = [0, 1_000, 3_000];

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::1\]?|\[?f[cd][0-9a-f]{2}:.*|\[?fe80:.*)$/i;

/** Null when the webhook URL is acceptable; otherwise why not. HTTPS only, no credentials, no private or loopback hosts. */
export function webhookUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "not a valid URL";
  }
  if (parsed.protocol !== "https:") return "must use https://";
  if (parsed.username || parsed.password) return "must not contain a username or password";
  if (PRIVATE_HOST.test(parsed.hostname)) return "must be a public internet address";
  if (url.length > 500) return "is too long";
  return null;
}

export function channelTargets(channels: ChannelPrefs | undefined, deps: Pick<ChannelDeps, "telegramBotToken">): Array<{ channel: ChannelName; address: string }> {
  const out: Array<{ channel: ChannelName; address: string }> = [];
  if (channels?.telegramChatId && deps.telegramBotToken) out.push({ channel: "TELEGRAM", address: channels.telegramChatId });
  if (channels?.webhookUrl && webhookUrlProblem(channels.webhookUrl) === null) out.push({ channel: "WEBHOOK", address: channels.webhookUrl });
  return out;
}

const istTime = (ms: number) => `${new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false })} IST`;

/** The message text: what happened, what to do, when it happened and how old the data was - and a warning if it arrives late. */
export function formatAlertMessage(alert: ChannelAlert, now: number, frontendUrl: string): string {
  const event = Date.parse(alert.createdAt);
  const late = now - event > LATE_DELIVERY_MS;
  return [
    late ? `⚠ Delivered late - this alert is from ${istTime(event)}; check the app for the current state before acting.` : null,
    `${alert.severity}: ${alert.title}`,
    alert.message,
    `What to do: ${alert.suggestedAction}`,
    `Event ${istTime(event)}${alert.dataTimestamp ? ` · prices from ${istTime(Date.parse(alert.dataTimestamp))}` : ""}`,
    "TradeBuddy never places orders - nothing has been bought or sold.",
    `${frontendUrl}${alert.link}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function sendOnce(target: { channel: ChannelName; address: string }, alert: ChannelAlert, text: string, deps: ChannelDeps): Promise<void> {
  const response =
    target.channel === "TELEGRAM"
      ? await deps.fetch(`https://api.telegram.org/bot${deps.telegramBotToken}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: target.address, text, disable_web_page_preview: true }) })
      : await deps.fetch(target.address, { method: "POST", headers: { "Content-Type": "application/json", "X-TradeBuddy-Event-Id": alert.id }, body: JSON.stringify({ eventId: alert.id, text, alert }) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

/** Sends these alerts to the user's external channels (severity at or above their threshold), retrying failures. */
export async function deliverExternally(alerts: ChannelAlert[], channels: ChannelPrefs | undefined, deps: ChannelDeps): Promise<DeliveryResult[]> {
  const targets = channelTargets(channels, deps);
  if (!targets.length) return [];
  const min = SEVERITY_ORDER.indexOf(channels?.externalMinSeverity ?? "HIGH");
  const results: DeliveryResult[] = [];
  for (const alert of alerts.filter((a) => SEVERITY_ORDER.indexOf(a.severity) >= min)) {
    for (const target of targets) {
      let attempts = 0;
      let error: string | null = null;
      for (const wait of BACKOFF_MS) {
        if (wait) await deps.sleep(wait);
        attempts++;
        try {
          await sendOnce(target, alert, formatAlertMessage(alert, deps.now(), deps.frontendUrl), deps);
          error = null;
          break;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
      }
      results.push({ alertId: alert.id, channel: target.channel, status: error ? "FAILED" : "SENT", attempts, error, delayMs: Math.max(0, deps.now() - Date.parse(alert.createdAt)) });
    }
  }
  return results;
}

/** Prefs helper for callers holding full AlertPrefs. */
export const channelPrefsOf = (prefs: AlertPrefs): ChannelPrefs => prefs.channels as ChannelPrefs;

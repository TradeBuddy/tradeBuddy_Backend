import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import * as userRepository from "../../repositories/user.repository.js";
import { sendMail } from "../mail.service.js";
import { sendWhatsAppText } from "../whatsapp.service.js";

/**
 * Messages to a user about their account, billing and trades - sent by email (SMTP_URL) and on WhatsApp (the linked
 * whatsapp-web.js account, only to a number the user verified at sign-up). One message, written once, rendered for
 * both. Delivery never throws: a message that can't go out is logged, and whatever raised it carries on.
 *
 * NOTIFY_EMAIL / NOTIFY_WHATSAPP switch a channel off for everything.
 */

export interface UserMessage {
  /** What happened, for logs and tests - e.g. "WELCOME", "RENEWAL_REMINDER". */
  event: string;
  /** Email subject, and the bold first line on WhatsApp. */
  subject: string;
  /** Paragraphs, in order. */
  lines: string[];
  /** The one thing to do next, as a button in the email and a link on WhatsApp. */
  cta?: { label: string; url: string };
  /** Small print under everything (e.g. "If this wasn't you…"). */
  footnote?: string;
}

export interface Recipient {
  id: string;
  email: string;
  name: string | null;
  phone: string | null;
  phoneVerifiedAt: Date | null;
}

export interface Channels {
  email?: boolean;
  whatsapp?: boolean;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const hello = (name: string | null) => (name?.trim() ? `Hi ${name.trim().split(/\s+/)[0]},` : "Hi,");

export function renderEmail(recipient: Pick<Recipient, "name">, message: UserMessage): { subject: string; text: string; html: string } {
  const text = [
    hello(recipient.name),
    "",
    ...message.lines.flatMap((line) => [line, ""]),
    ...(message.cta ? [`${message.cta.label}: ${message.cta.url}`, ""] : []),
    ...(message.footnote ? [message.footnote, ""] : []),
    "- TradeBuddy",
  ].join("\n");

  const paragraph = (line: string) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1f2937">${escapeHtml(line)}</p>`;
  const button = message.cta
    ? `<p style="margin:22px 0"><a href="${escapeHtml(message.cta.url)}" style="display:inline-block;padding:11px 20px;background:#2962ff;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px">${escapeHtml(message.cta.label)}</a></p>
<p style="margin:0 0 14px;font-size:12px;color:#6b7280">Or open: ${escapeHtml(message.cta.url)}</p>`
    : "";
  const html = `<!doctype html><html><body style="margin:0;background:#f3f6fb;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f6fb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;border:1px solid #e3e8f0">
<tr><td style="padding:18px 28px;border-bottom:1px solid #eef1f6;font-weight:800;font-size:16px;color:#0b1f4d">TradeBuddy</td></tr>
<tr><td style="padding:26px 28px 10px">
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#0b1f4d">${escapeHtml(message.subject)}</h1>
${paragraph(hello(recipient.name))}
${message.lines.map(paragraph).join("\n")}
${button}
${message.footnote ? `<p style="margin:8px 0 14px;font-size:12px;line-height:1.5;color:#6b7280">${escapeHtml(message.footnote)}</p>` : ""}
</td></tr>
<tr><td style="padding:14px 28px 22px;font-size:11px;color:#9ca3af">You're receiving this because you have a TradeBuddy account. Trading involves risk.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject: message.subject, text, html };
}

/** WhatsApp formatting: *bold* heading, plain paragraphs, the link on its own line (WhatsApp makes it tappable). */
export function renderWhatsApp(recipient: Pick<Recipient, "name">, message: UserMessage): string {
  return [
    `*${message.subject}*`,
    hello(recipient.name),
    ...message.lines,
    ...(message.cta ? [`${message.cta.label}:\n${message.cta.url}`] : []),
    ...(message.footnote ? [`_${message.footnote}_`] : []),
    "- TradeBuddy",
  ].join("\n\n");
}

/** Where a message can go: email always; WhatsApp only to a verified number. */
export const whatsappNumberOf = (recipient: Pick<Recipient, "phone" | "phoneVerifiedAt">) => (recipient.phone && recipient.phoneVerifiedAt ? recipient.phone : null);

/**
 * Sends one message on every channel that is on and reachable. Never throws; says which channels went out.
 * `channels` narrows it (e.g. { email: false } when the caller already emailed).
 */
export async function deliver(recipient: Recipient, message: UserMessage, channels: Channels = {}): Promise<{ email: boolean; whatsapp: boolean }> {
  const sent = { email: false, whatsapp: false };
  const jobs: Promise<void>[] = [];

  if (env.notifications.email && channels.email !== false && recipient.email) {
    jobs.push(
      sendMail({ to: recipient.email, ...renderEmail(recipient, message) })
        .then(() => void (sent.email = true))
        .catch((error: unknown) => logger.warn({ error: error instanceof Error ? error.message : String(error), userId: recipient.id, event: message.event }, "Notification email not sent")),
    );
  }
  const number = whatsappNumberOf(recipient);
  if (env.notifications.whatsapp && channels.whatsapp !== false && number) {
    jobs.push(
      sendWhatsAppText({ to: number, text: renderWhatsApp(recipient, message) })
        .then(() => void (sent.whatsapp = true))
        .catch((error: unknown) => logger.warn({ error: error instanceof Error ? error.message : String(error), userId: recipient.id, event: message.event }, "Notification WhatsApp message not sent")),
    );
  }
  await Promise.all(jobs);
  return sent;
}

/** Looks the user up and delivers. Never throws. */
export async function notifyUser(userId: string, message: UserMessage, channels: Channels = {}): Promise<{ email: boolean; whatsapp: boolean }> {
  try {
    const user = await userRepository.findById(userId);
    if (!user) return { email: false, whatsapp: false };
    return await deliver(user, message, channels);
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error), userId, event: message.event }, "Notification not sent");
    return { email: false, whatsapp: false };
  }
}

/** Fire and forget - for request handlers that shouldn't wait on SMTP or WhatsApp. */
export function notifyUserLater(userId: string, message: UserMessage, channels: Channels = {}): void {
  void notifyUser(userId, message, channels);
}

/** A link into the app. */
export const appLink = (path: string) => `${env.frontendUrl}${path.startsWith("/") ? path : `/${path}`}`;

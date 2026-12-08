import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { AppError } from "../utils/errors.js";

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export type MailSender = (mail: OutgoingMail) => Promise<void>;

let transport: Transporter | null = null;

/** The From address: MAIL_FROM, else the SMTP login when it is an email address. */
export function senderAddress(smtpUrl = env.mail.smtpUrl, from = env.mail.from): string {
  if (from) return from;
  try {
    const user = decodeURIComponent(new URL(smtpUrl).username);
    if (user.includes("@")) return `TradeBuddy <${user}>`;
  } catch {
    // not a URL - fall through
  }
  return "TradeBuddy <no-reply@localhost>";
}

export const mailConfigured = () => Boolean(env.mail.smtpUrl);

/**
 * Sends one email over SMTP_URL. Without it, development builds write the email to the server log (so the reset flow
 * can be tried locally) and production refuses - the message would contain a sign-in link, which must not go to logs.
 */
const smtpSender: MailSender = async (mail) => {
  if (!env.mail.smtpUrl) {
    if (env.isProduction) throw new AppError("Email isn't configured on the server (SMTP_URL)", 503, "MAIL_NOT_CONFIGURED");
    logger.info({ to: mail.to, subject: mail.subject, text: mail.text }, "Email not sent - SMTP_URL is not set; here it is instead (development only)");
    return;
  }
  transport ??= nodemailer.createTransport(env.mail.smtpUrl);
  await transport.sendMail({ from: senderAddress(), to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
};

let sender: MailSender = smtpSender;

export const sendMail: MailSender = (mail) => sender(mail);

/** Tests swap in a recorder; pass nothing to restore SMTP. */
export function setMailSender(next?: MailSender) {
  sender = next ?? smtpSender;
}

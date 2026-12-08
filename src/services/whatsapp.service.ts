import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { AppError } from "../utils/errors.js";
import { readyTransport } from "../integrations/whatsappWeb/whatsappWeb.client.js";

/**
 * Sends sign-up codes as WhatsApp chat messages from the linked WhatsApp account (whatsapp-web.js - see
 * whatsappWeb.client.ts). No SMS provider and no Meta Cloud API are involved.
 */

export interface WhatsAppOtp {
  /** E.164, e.g. +919876543210. */
  to: string;
  code: string;
}

export type WhatsAppSender = (message: WhatsAppOtp) => Promise<void>;

/** Codes really go out on WhatsApp (otherwise development writes them to the log). */
export const whatsappConfigured = () => env.whatsapp.enabled;

/** The number has no WhatsApp account. */
export class WhatsAppRecipientError extends AppError {
  constructor() {
    super("This number doesn't seem to be on WhatsApp. Check it, or use a number that has WhatsApp.", 422, "WHATSAPP_UNDELIVERABLE");
  }
}

export class WhatsAppUnavailableError extends AppError {
  constructor() {
    super("We couldn't send the WhatsApp code right now. Please try again in a few minutes.", 502, "WHATSAPP_SEND_FAILED");
  }
}

/** The linked account isn't connected (starting up, waiting for its QR scan, or the phone is offline). */
export class WhatsAppNotConnectedError extends AppError {
  constructor() {
    super("WhatsApp verification isn't available right now. Please try again in a few minutes.", 503, "WHATSAPP_NOT_CONNECTED");
  }
}

/** The message. Bold code first, so it reads in the chat list and notification preview. */
export const otpMessage = (code: string) =>
  `*${code}* is your TradeBuddy verification code. It expires in 5 minutes.\n\nDon't share this code with anyone - TradeBuddy will never ask you for it.`;

const SEND_TIMEOUT_MS = 20_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const whatsappWebSender: WhatsAppSender = async (message) => {
  if (!env.whatsapp.enabled) {
    if (env.isProduction) throw new WhatsAppNotConnectedError();
    logger.info({ to: message.to, code: message.code }, "WhatsApp code not sent - WHATSAPP_WEB_ENABLED is off; here it is instead (development only)");
    return;
  }
  const transport = readyTransport();
  if (!transport) throw new WhatsAppNotConnectedError();

  let chat: { _serialized: string } | null;
  try {
    // Asks WhatsApp whether the number has an account - so a wrong number is caught here, not left waiting.
    chat = await withTimeout(transport.getNumberId(message.to.replace(/^\+/, "")), SEND_TIMEOUT_MS);
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, "WhatsApp number lookup failed");
    throw new WhatsAppUnavailableError();
  }
  if (!chat) throw new WhatsAppRecipientError();

  try {
    await withTimeout(transport.sendMessage(chat._serialized, otpMessage(message.code)), SEND_TIMEOUT_MS);
  } catch (error) {
    // Never log the message itself: it holds the code.
    logger.error({ error: error instanceof Error ? error.message : String(error) }, "WhatsApp code message failed");
    throw new WhatsAppUnavailableError();
  }
};

let sender: WhatsAppSender = whatsappWebSender;

export const sendWhatsAppOtp: WhatsAppSender = (message) => sender(message);

/** Tests swap in a recorder; pass nothing to restore WhatsApp Web. */
export function setWhatsAppSender(next?: WhatsAppSender) {
  sender = next ?? whatsappWebSender;
}

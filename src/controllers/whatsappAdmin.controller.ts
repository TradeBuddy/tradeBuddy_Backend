import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as whatsappWeb from "../integrations/whatsappWeb/whatsappWeb.client.js";

/** Admin > WhatsApp: the account that sends sign-up codes - its state, and the QR code to link it. */
async function view() {
  const { qr, ...status } = whatsappWeb.whatsappWebStatus();
  let qrDataUrl: string | null = null;
  if (qr) {
    const { default: qrcode } = await import("qrcode");
    qrDataUrl = await qrcode.toDataURL(qr, { margin: 1, width: 280 });
  }
  return { ...status, qrDataUrl };
}

export async function getWhatsAppStatus(_req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await view(), "WhatsApp status");
  } catch (error) {
    next(error);
    return;
  }
}

export async function restartWhatsApp(_req: Request, res: Response, next: NextFunction) {
  try {
    await whatsappWeb.restartWhatsAppWeb();
    return sendSuccess(res, await view(), "Reconnecting WhatsApp");
  } catch (error) {
    next(error);
    return;
  }
}

export async function relinkWhatsApp(_req: Request, res: Response, next: NextFunction) {
  try {
    await whatsappWeb.relinkWhatsAppWeb();
    return sendSuccess(res, await view(), "WhatsApp unlinked - scan the new QR code to link an account");
  } catch (error) {
    next(error);
    return;
  }
}

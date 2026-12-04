import { createHmac, timingSafeEqual } from "node:crypto";
import axios from "axios";
import { env } from "../../config/env.js";
import { ExternalServiceError } from "../../utils/errors.js";

/**
 * Razorpay over its REST API - orders are created here on the server (the amount never comes from the browser), and
 * every payment is confirmed by signature before anything is activated. No card data ever passes through us.
 */

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt: string | null;
  status: string;
}

export function isConfigured(): boolean {
  return Boolean(env.subscriptions.razorpayKeyId && env.subscriptions.razorpayKeySecret);
}
export function publicKeyId(): string {
  return env.subscriptions.razorpayKeyId;
}

export async function createOrder(input: { amountPaise: number; receipt: string; notes: Record<string, string> }): Promise<RazorpayOrder> {
  try {
    const { data } = await axios.post<RazorpayOrder>(
      `${env.subscriptions.razorpayApiBaseUrl}/orders`,
      { amount: input.amountPaise, currency: "INR", receipt: input.receipt.slice(0, 40), notes: input.notes, payment_capture: 1 },
      { auth: { username: env.subscriptions.razorpayKeyId, password: env.subscriptions.razorpayKeySecret }, timeout: 15_000 }
    );
    return data;
  } catch (error) {
    const reason = axios.isAxiosError(error) ? ((error.response?.data as { error?: { description?: string } } | undefined)?.error?.description ?? error.message) : String(error);
    throw new ExternalServiceError(`Couldn't start the payment with Razorpay: ${reason}`);
  }
}

const sameHex = (expected: string, given: string) => {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Checkout's handler signature: HMAC-SHA256(order_id|payment_id) with the key secret. */
export function verifyPaymentSignature(orderId: string, paymentId: string, signature: string, secret = env.subscriptions.razorpayKeySecret): boolean {
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  return sameHex(expected, signature);
}

/** Webhook signature: HMAC-SHA256 of the exact raw body with the webhook secret. */
export function verifyWebhookSignature(rawBody: Buffer | string, signature: string, secret = env.subscriptions.razorpayWebhookSecret): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return sameHex(expected, signature);
}

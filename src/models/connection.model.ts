import { z } from "zod";

export type BrokerConnectionStatus = "CONNECTED" | "DISCONNECTED" | "EXPIRED";
export type TokenRequestStatus = "NONE" | "PENDING" | "RECEIVED" | "FAILED";

export interface BrokerConnectionDto {
  id: string;
  broker: string;
  status: BrokerConnectionStatus;
  connectedAt: string;
  tokenExpiresAt: string | null;
}

export interface LoginUrlResponseDto {
  loginUrl: string;
}

export interface OAuthCallbackQuery {
  code: string;
}

/**
 * Access Token Request webhook - Upstox's Notifier webhook endpoint payload
 * (https://upstox.com/developer/api-documentation/appendix/notifier-webhook-endpoint/).
 * Their docs don't publish a formal schema, so only the fields their own
 * documentation names are required; everything else is optional and never
 * assumed.
 */
export const upstoxAccessTokenWebhookSchema = z.object({
  client_id: z.string().min(1),
  user_id: z.string().min(1),
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_at: z.string().optional(),
  issued_at: z.string().optional(),
  message_type: z.string().optional(),
});

export type UpstoxAccessTokenWebhookInput = z.infer<typeof upstoxAccessTokenWebhookSchema>;

/** PUT /connection/upstox/auto-login - the Upstox login mobile (10 digits, +91/0 prefix and spaces allowed) and 6-digit PIN. */
export const upstoxAutoLoginCredentialsSchema = z.object({
  mobile: z
    .string()
    .transform((value) => value.replace(/[\s-]/g, "").replace(/^(\+?91|0)(?=\d{10}$)/, ""))
    .pipe(z.string().regex(/^[6-9]\d{9}$/, "a 10-digit Indian mobile number")),
  pin: z.string().regex(/^\d{6}$/, "the 6-digit Upstox PIN"),
});

export type UpstoxAutoLoginCredentialsInput = z.infer<typeof upstoxAutoLoginCredentialsSchema>;

export const upstoxAutoLoginEnabledSchema = z.object({ enabled: z.boolean() });

/** PUT /connection/upstox/app - the user's own Upstox API app (developer console: API Key and API Secret). */
export const upstoxAppSchema = z.object({
  apiKey: z.string().trim().regex(/^[A-Za-z0-9-]{8,64}$/, "the API Key from your Upstox app"),
  apiSecret: z.string().trim().regex(/^\S{4,128}$/, "the API Secret from your Upstox app"),
});

export type UpstoxAppInput = z.infer<typeof upstoxAppSchema>;

export interface UpstoxAppStatusDto {
  /** True once the user saved their own app; false = the server's default app is used. */
  configured: boolean;
  apiKey: string | null;
  updatedAt: string | null;
  /** What the user enters as their app's Redirect URL - must match exactly. */
  redirectUri: string;
  /** Optional "Notifier webhook URL" for the app - lets the morning token request work. */
  webhookUrl: string | null;
}

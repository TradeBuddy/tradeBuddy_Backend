import { z } from "zod";

/**
 * A mobile number in international form. Spaces, dashes, dots and brackets are dropped; the result must be E.164
 * (+, country code, up to 15 digits). Indian numbers (+91) must be 10 digits starting 6-9.
 */
export const mobileNumber = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s\-().]/g, "").replace(/^00/, "+"))
  .superRefine((value, ctx) => {
    if (value.startsWith("+91")) {
      if (!/^\+91[6-9]\d{9}$/.test(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Enter a valid 10-digit Indian mobile number" });
    } else if (!/^\+[1-9]\d{7,14}$/.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Enter a valid mobile number with its country code" });
    }
  });

export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, "Password must be at least 8 characters").max(200),
  name: z.string().trim().max(100).optional().transform((value) => value || undefined),
  phone: mobileNumber,
});

const verificationId = z.string().min(16).max(64);
export const registerVerifySchema = z.object({
  verificationId,
  code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code"),
});
export const registerResendSchema = z.object({ verificationId });

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const pinDigits = z.string().regex(/^\d{4}$/, "The PIN is 4 digits");
export const pinLoginSchema = z.object({ pinToken: z.string().min(20).max(2000), pin: pinDigits });
export const setPinSchema = z.object({ pin: pinDigits, currentPin: pinDigits.optional() });

const newPassword = z.string().min(8, "Password must be at least 8 characters").max(200);
const resetToken = z.string().min(20).max(200);

export const forgotPasswordSchema = z.object({ email: z.string().trim().email() });
export const resetCheckSchema = z.object({ token: resetToken });
export const resetPasswordSchema = z.object({ token: resetToken, password: newPassword });
export const changePasswordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword });

export const strategyTypes = [
  "LONG_CALL",
  "LONG_PUT",
  "BULL_CALL_SPREAD",
  "BEAR_PUT_SPREAD",
  "BULL_PUT_SPREAD",
  "BEAR_CALL_SPREAD",
  "LONG_STRADDLE",
  "LONG_STRANGLE",
  "SHORT_STRADDLE",
  "SHORT_STRANGLE",
  "IRON_CONDOR",
  "IRON_BUTTERFLY",
  "BUTTERFLY",
  "CALENDAR_SPREAD",
  "PUT_BUTTERFLY",
  "DIAGONAL_SPREAD",
  "CALL_RATIO_SPREAD",
  "PUT_RATIO_SPREAD",
  "CALL_BACKSPREAD",
  "PUT_BACKSPREAD",
  "COVERED_CALL",
  "PROTECTIVE_PUT",
  "COLLAR",
] as const;
export const explanationDetailLevels = ["SIMPLE", "STANDARD", "DETAILED"] as const;
/** Holding horizon + style - see traderProfile.ts. */
export const traderTypes = [
  "LONG_TERM_INVESTOR",
  "SHORT_TERM_INVESTOR",
  "SWING_TRADER",
  "INTRADAY_TRADER",
  "SCALPER",
  "OPTIONS_TRADER",
  "CONSERVATIVE_INVESTOR",
  "POSITIONAL_TRADER",
] as const;

export const updatePreferencesSchema = z.object({
  riskLevel: z.enum(["CONSERVATIVE", "MODERATE", "AGGRESSIVE"]).optional(),
  /** Null clears it (no trader-type rules). */
  traderType: z.enum(traderTypes).nullable().optional(),
  preferredStrategies: z.array(z.enum(strategyTypes)).max(strategyTypes.length).optional(),
  preferredMarkets: z.array(z.enum(["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "STOCKS"])).max(5).optional(),
  minConfidence: z.number().int().min(0).max(100).optional(),
  maxRisk: z.enum(["CONSERVATIVE", "MODERATE", "AGGRESSIVE"]).optional(),
  /** Radar spec §9 - account capital in ₹ (null clears it) and max loss per trade as % of it. */
  accountCapital: z.number().positive().max(1e11).nullable().optional(),
  maxRiskPerTradePercent: z.number().min(0.1).max(5).optional(),
  /** PRD §32's "personalize explanation complexity" - read by aiExplanation.service.ts. */
  explanationDetail: z.enum(explanationDetailLevels).optional(),
  notifications: z.object({
    readyOpportunity: z.boolean(),
    statusChanged: z.boolean(),
    confidenceDropped: z.boolean(),
    highEventRisk: z.boolean(),
  }).partial().optional(),
}).refine((value) => Object.values(value).some((item) => item !== undefined), "At least one preference is required");

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type UpdatePreferencesInput = z.infer<typeof updatePreferencesSchema>;

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string | null;
  role?: string;
  /** PRD §33 - has this user accepted the "decision-support, not investment advice" disclaimer? */
  hasAcknowledgedRisk: boolean;
}

export interface AuthResponse {
  token: string;
  user: AuthenticatedUser;
}

import { z } from "zod";
import { ALL_FEATURES } from "../services/subscription/periods.js";

/** Request bodies for the subscription APIs. Money is always integer paise. */

const paise = z.number().int().min(0).max(100_000_000);
const couponCode = z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9_-]+$/, "Letters, digits, - and _ only");
const isoDate = z.coerce.date();

export const planIdSchema = z.object({ planId: z.string().min(1).max(64) });
export const quoteSchema = z.object({ planId: z.string().min(1).max(64), couponCode: couponCode.optional().nullable() });
export const checkoutOffersQuerySchema = z.object({ planId: z.string().min(1).max(64) });
export const verifyCheckoutSchema = z.object({
  razorpayOrderId: z.string().min(1).max(100),
  razorpayPaymentId: z.string().min(1).max(100),
  razorpaySignature: z.string().min(1).max(200),
});
export const paymentFailureSchema = z.object({ reason: z.string().trim().max(200).default("Payment failed") });
export const cancelSchema = z.object({ mode: z.enum(["END_OF_PERIOD", "IMMEDIATE"]), reason: z.string().trim().max(500).optional().nullable() });

// --- admin ---------------------------------------------------------------------------------------------------------------

const planFields = {
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).nullable(),
  durationDays: z.number().int().min(1).max(3660),
  pricePaise: paise,
  discountPercent: z.number().int().min(0).max(100),
  features: z.array(z.enum(ALL_FEATURES as [string, ...string[]])).max(20),
  displayOrder: z.number().int().min(0).max(100),
  isActive: z.boolean(),
  highlight: z.string().trim().max(30).nullable(),
};

export const updatePlanSchema = z.object(planFields).partial();

/** A new paid plan. The code is the plan's permanent key (MONTH_6, PRO_YEAR…) and can't be changed later. */
export const createPlanSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .transform((value) => value.toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9_]+$/, "Capital letters, digits and _ only")),
  name: planFields.name,
  description: planFields.description.optional().default(null),
  durationDays: planFields.durationDays,
  pricePaise: paise.refine((value) => value > 0, "A paid plan needs a price"),
  discountPercent: planFields.discountPercent.default(0),
  features: planFields.features.min(1, "Pick at least one feature"),
  displayOrder: planFields.displayOrder.default(0),
  isActive: planFields.isActive.default(true),
  highlight: planFields.highlight.optional().default(null),
});

const discountFields = {
  discountType: z.enum(["PERCENT", "FLAT"]),
  discountValue: z.number().int().min(1).max(100_000_000),
  maxDiscountPaise: paise.nullable().optional(),
  planIds: z.array(z.string().min(1)).max(20).default([]),
};
const percentWithinRange = (value: { discountType?: string; discountValue?: number }) => value.discountType !== "PERCENT" || (value.discountValue ?? 0) <= 100;
const windowInOrder = (value: { startsAt?: Date | null; endsAt?: Date | null }) => !value.startsAt || !value.endsAt || value.startsAt < value.endsAt;

export const couponSchema = z
  .object({
    code: couponCode,
    description: z.string().trim().max(200).nullable().optional(),
    ...discountFields,
    minOrderPaise: paise.nullable().optional(),
    startsAt: isoDate.nullable().optional(),
    endsAt: isoDate.nullable().optional(),
    totalUsageLimit: z.number().int().min(1).nullable().optional(),
    perUserLimit: z.number().int().min(1).nullable().optional(),
    firstPurchaseOnly: z.boolean().default(false),
    stackable: z.boolean().default(false),
    showInCheckout: z.boolean().default(false),
    isActive: z.boolean().default(true),
  })
  .refine(percentWithinRange, { message: "A percentage discount is at most 100", path: ["discountValue"] })
  .refine(windowInOrder, { message: "The end must be after the start", path: ["endsAt"] });
export const couponUpdateSchema = z
  .object({
    description: z.string().trim().max(200).nullable(),
    discountType: z.enum(["PERCENT", "FLAT"]),
    discountValue: z.number().int().min(1).max(100_000_000),
    maxDiscountPaise: paise.nullable(),
    planIds: z.array(z.string().min(1)).max(20),
    minOrderPaise: paise.nullable(),
    startsAt: isoDate.nullable(),
    endsAt: isoDate.nullable(),
    totalUsageLimit: z.number().int().min(1).nullable(),
    perUserLimit: z.number().int().min(1).nullable(),
    firstPurchaseOnly: z.boolean(),
    stackable: z.boolean(),
    showInCheckout: z.boolean(),
    isActive: z.boolean(),
  })
  .partial()
  .refine(percentWithinRange, { message: "A percentage discount is at most 100", path: ["discountValue"] })
  .refine(windowInOrder, { message: "The end must be after the start", path: ["endsAt"] });

export const offerSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).nullable().optional(),
    ...discountFields,
    startsAt: isoDate,
    endsAt: isoDate,
    firstPurchaseOnly: z.boolean().default(false),
    stackableWithCoupons: z.boolean().default(false),
    isActive: z.boolean().default(true),
  })
  .refine(percentWithinRange, { message: "A percentage discount is at most 100", path: ["discountValue"] })
  .refine(windowInOrder, { message: "The end must be after the start", path: ["endsAt"] });
export const offerUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).nullable(),
    discountType: z.enum(["PERCENT", "FLAT"]),
    discountValue: z.number().int().min(1).max(100_000_000),
    maxDiscountPaise: paise.nullable(),
    planIds: z.array(z.string().min(1)).max(20),
    startsAt: isoDate,
    endsAt: isoDate,
    firstPurchaseOnly: z.boolean(),
    stackableWithCoupons: z.boolean(),
    isActive: z.boolean(),
  })
  .partial()
  .refine(percentWithinRange, { message: "A percentage discount is at most 100", path: ["discountValue"] })
  .refine(windowInOrder, { message: "The end must be after the start", path: ["endsAt"] });

export const settingsSchema = z
  .object({
    trialDays: z.number().int().min(1).max(90),
    taxBps: z.number().int().min(0).max(5000),
    taxLabel: z.string().trim().min(1).max(20),
    allowStacking: z.boolean(),
    /** Days before the trial's expiry date to remind on; 0 = on the expiry date. */
    trialReminderDays: z.array(z.number().int().min(0).max(30)).max(5),
    /** Days before a paid plan's expiry date to remind on; 0 = on the expiry date. */
    paidReminderDays: z.array(z.number().int().min(0).max(60)).max(5),
    businessName: z.string().trim().min(1).max(100),
    businessGstin: z.string().trim().max(20).nullable(),
  })
  .partial();

export const grantSchema = z.object({ planId: z.string().min(1), days: z.number().int().min(1).max(3660), reason: z.string().trim().min(3).max(300) });
export const extendSchema = z.object({ days: z.number().int().min(1).max(3660), reason: z.string().trim().min(3).max(300) });
export const revokeSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export const adminPaymentsQuerySchema = z.object({
  status: z.enum(["CREATED", "PAID", "FAILED"]).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export const userSearchQuerySchema = z.object({ q: z.string().trim().max(100).default("") });

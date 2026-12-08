/**
 * Subscription pricing - pure functions, integer paise only (never floating rupees).
 *
 * Order of discounts: the plan's own discount on its list price, then the best automatic offer, then a coupon.
 * A coupon and an offer combine only when stacking is switched on in settings AND the coupon is stackable AND the
 * offer allows it; otherwise the single larger discount applies. Tax (GST) is added on the discounted amount.
 * Nothing here can produce a negative amount.
 */

export type DiscountKind = "PERCENT" | "FLAT";

export interface PlanPriceInput {
  id: string;
  isTrial: boolean;
  pricePaise: number;
  discountPercent: number;
}

export interface DiscountRule {
  discountType: DiscountKind;
  /** PERCENT: 1-100. FLAT: paise. */
  discountValue: number;
  maxDiscountPaise: number | null;
}

export interface OfferInput extends DiscountRule {
  id: string;
  name: string;
  planIds: string[];
  startsAt: Date;
  endsAt: Date;
  firstPurchaseOnly: boolean;
  stackableWithCoupons: boolean;
  isActive: boolean;
}

export interface CouponInput extends DiscountRule {
  id: string;
  code: string;
  planIds: string[];
  startsAt: Date | null;
  endsAt: Date | null;
  minOrderPaise: number | null;
  totalUsageLimit: number | null;
  perUserLimit: number | null;
  firstPurchaseOnly: boolean;
  stackable: boolean;
  isActive: boolean;
  usedCount: number;
}

export interface Quote {
  planId: string;
  /** List price. */
  basePaise: number;
  planDiscountPaise: number;
  /** basePaise - planDiscountPaise: what offers and coupons apply to (and minimum order values are checked on). */
  subtotalPaise: number;
  offer: { id: string; name: string; discountPaise: number } | null;
  coupon: { id: string; code: string; discountPaise: number } | null;
  /** Every discount together: plan + offer + coupon. */
  discountPaise: number;
  taxablePaise: number;
  taxBps: number;
  taxLabel: string;
  taxPaise: number;
  totalPaise: number;
  /** Plain-language notes about what applied and why (e.g. a coupon that replaced a smaller offer). */
  notes: string[];
}

const nonNegativeInt = (value: number) => Math.max(0, Math.round(value));

/** The discount a rule gives on `amountPaise` - capped by its maximum and never more than the amount itself. */
export function discountOn(rule: DiscountRule, amountPaise: number): number {
  const amount = nonNegativeInt(amountPaise);
  let discount = rule.discountType === "PERCENT" ? Math.floor((amount * Math.min(100, Math.max(0, rule.discountValue))) / 100) : nonNegativeInt(rule.discountValue);
  if (rule.maxDiscountPaise !== null && rule.maxDiscountPaise !== undefined) discount = Math.min(discount, nonNegativeInt(rule.maxDiscountPaise));
  return Math.min(discount, amount);
}

export function planSubtotal(plan: PlanPriceInput): { basePaise: number; planDiscountPaise: number; subtotalPaise: number } {
  const basePaise = plan.isTrial ? 0 : nonNegativeInt(plan.pricePaise);
  const planDiscountPaise = Math.min(basePaise, Math.floor((basePaise * Math.min(100, Math.max(0, plan.discountPercent))) / 100));
  return { basePaise, planDiscountPaise, subtotalPaise: basePaise - planDiscountPaise };
}

const appliesToPlan = (planIds: string[], planId: string) => planIds.length === 0 || planIds.includes(planId);
const inWindow = (now: Date, startsAt: Date | null, endsAt: Date | null) => (!startsAt || startsAt <= now) && (!endsAt || now < endsAt);

/** The automatic offer worth the most on this plan right now, if any. */
export function bestOffer(offers: OfferInput[], plan: PlanPriceInput, ctx: { now: Date; isFirstPurchase: boolean }): OfferInput | null {
  if (plan.isTrial) return null;
  const { subtotalPaise } = planSubtotal(plan);
  let best: OfferInput | null = null;
  let bestValue = 0;
  for (const offer of offers) {
    if (!offer.isActive || !inWindow(ctx.now, offer.startsAt, offer.endsAt) || !appliesToPlan(offer.planIds, plan.id)) continue;
    if (offer.firstPurchaseOnly && !ctx.isFirstPurchase) continue;
    const value = discountOn(offer, subtotalPaise);
    if (value > bestValue) {
      best = offer;
      bestValue = value;
    }
  }
  return best;
}

/** Why a coupon can't be used, or null when it can. Checked on the server for every quote and order. */
export function couponProblem(
  coupon: CouponInput,
  plan: PlanPriceInput,
  ctx: { now: Date; isFirstPurchase: boolean; userRedemptions: number }
): string | null {
  if (!coupon.isActive) return "This coupon is no longer active";
  if (plan.isTrial) return "Coupons apply to paid plans only";
  if (coupon.startsAt && ctx.now < coupon.startsAt) return "This coupon isn't valid yet";
  if (coupon.endsAt && ctx.now >= coupon.endsAt) return "This coupon has expired";
  if (!appliesToPlan(coupon.planIds, plan.id)) return "This coupon doesn't apply to the selected plan";
  if (coupon.totalUsageLimit !== null && coupon.usedCount >= coupon.totalUsageLimit) return "This coupon has reached its usage limit";
  if (coupon.perUserLimit !== null && ctx.userRedemptions >= coupon.perUserLimit) return "You've already used this coupon the maximum number of times";
  if (coupon.firstPurchaseOnly && !ctx.isFirstPurchase) return "This coupon is for a first purchase only";
  const { subtotalPaise } = planSubtotal(plan);
  if (coupon.minOrderPaise !== null && subtotalPaise < coupon.minOrderPaise) return `This coupon needs an order of at least ${formatInr(coupon.minOrderPaise)}`;
  return null;
}

/**
 * The full price of a plan for this buyer. `coupon` must already have passed couponProblem - this only prices it.
 */
export function priceQuote(input: {
  plan: PlanPriceInput;
  offer: OfferInput | null;
  coupon: CouponInput | null;
  taxBps: number;
  taxLabel?: string;
  allowStacking: boolean;
}): Quote {
  const { plan, offer, coupon } = input;
  const { basePaise, planDiscountPaise, subtotalPaise } = planSubtotal(plan);
  const notes: string[] = [];
  let offerPart: Quote["offer"] = null;
  let couponPart: Quote["coupon"] = null;

  const offerValue = offer ? discountOn(offer, subtotalPaise) : 0;
  if (coupon) {
    const stack = Boolean(offer) && input.allowStacking && coupon.stackable && Boolean(offer?.stackableWithCoupons);
    if (stack && offer) {
      offerPart = { id: offer.id, name: offer.name, discountPaise: offerValue };
      couponPart = { id: coupon.id, code: coupon.code, discountPaise: discountOn(coupon, subtotalPaise - offerValue) };
    } else {
      const couponValue = discountOn(coupon, subtotalPaise);
      if (offer && offerValue > couponValue) {
        offerPart = { id: offer.id, name: offer.name, discountPaise: offerValue };
        notes.push(`The "${offer.name}" offer saves more than coupon ${coupon.code}, so the offer applies instead (they don't combine).`);
      } else {
        couponPart = { id: coupon.id, code: coupon.code, discountPaise: couponValue };
        if (offer && offerValue > 0) notes.push(`Coupon ${coupon.code} replaces the "${offer.name}" offer (they don't combine).`);
      }
    }
  } else if (offer && offerValue > 0) {
    offerPart = { id: offer.id, name: offer.name, discountPaise: offerValue };
  }

  const discountPaise = planDiscountPaise + (offerPart?.discountPaise ?? 0) + (couponPart?.discountPaise ?? 0);
  const taxablePaise = Math.max(0, basePaise - discountPaise);
  const taxBps = Math.max(0, Math.round(input.taxBps));
  const taxPaise = Math.round((taxablePaise * taxBps) / 10_000);
  return {
    planId: plan.id,
    basePaise,
    planDiscountPaise,
    subtotalPaise,
    offer: offerPart,
    coupon: couponPart,
    discountPaise,
    taxablePaise,
    taxBps,
    taxLabel: input.taxLabel ?? "GST",
    taxPaise,
    totalPaise: taxablePaise + taxPaise,
    notes,
  };
}

// --- coupons to pick from at checkout --------------------------------------------------------------------------------

export interface CheckoutCouponInput {
  coupon: CouponInput & { description: string | null };
  /** How many times this buyer has already used it. */
  userRedemptions: number;
}

export interface CheckoutCouponChoice {
  code: string;
  description: string | null;
  discountType: DiscountKind;
  discountValue: number;
  maxDiscountPaise: number | null;
  minOrderPaise: number | null;
  firstPurchaseOnly: boolean;
  endsAt: Date | null;
  /** Empty = every paid plan. */
  planIds: string[];
  /** Uses this buyer has left, when the coupon limits them. */
  usesLeftForYou: number | null;
  /** It adds to the automatic offer on this plan instead of replacing it. */
  stacksWithOffer: boolean;
  /** Can be applied to this plan now. */
  eligible: boolean;
  /** Why not, when it can't. */
  reason: string | null;
  /** The coupon's own line on this plan's bill. */
  couponDiscountPaise: number;
  /** How much less the buyer pays with it than without it (tax included) - what picking it is worth. */
  savingsPaise: number;
  /** What the buyer pays with it. */
  totalPaise: number;
  /** E.g. that the automatic offer already saves more, so this coupon wouldn't lower the price. */
  note: string | null;
  /** The one that saves the most on this plan. */
  best: boolean;
}

/**
 * Coupons to offer a buyer for one plan, each priced exactly as /quote and checkout would price it. Coupons this buyer
 * can never use (used up, already redeemed, first purchase only after buying before) are left out; those that would
 * work on another plan or a bigger order are kept, marked not eligible, with the reason.
 * Order: the biggest saving first, then eligible ones that wouldn't lower this price, then the rest.
 */
export function checkoutCouponChoices(input: {
  plan: PlanPriceInput;
  offer: OfferInput | null;
  coupons: CheckoutCouponInput[];
  now: Date;
  isFirstPurchase: boolean;
  taxBps: number;
  taxLabel?: string;
  allowStacking: boolean;
}): { baseline: Quote; choices: CheckoutCouponChoice[] } {
  const { plan, offer, now, isFirstPurchase } = input;
  const price = (coupon: CouponInput | null) =>
    priceQuote({ plan, offer, coupon, taxBps: input.taxBps, taxLabel: input.taxLabel, allowStacking: input.allowStacking });
  const baseline = price(null);

  const choices: CheckoutCouponChoice[] = [];
  for (const { coupon, userRedemptions } of input.coupons) {
    const usedUp = coupon.totalUsageLimit !== null && coupon.usedCount >= coupon.totalUsageLimit;
    const usedByYou = coupon.perUserLimit !== null && userRedemptions >= coupon.perUserLimit;
    if (!coupon.isActive || usedUp || usedByYou || (coupon.firstPurchaseOnly && !isFirstPurchase)) continue;

    const reason = couponProblem(coupon, plan, { now, isFirstPurchase, userRedemptions });
    const quote = reason ? null : price(coupon);
    choices.push({
      code: coupon.code,
      description: coupon.description,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      maxDiscountPaise: coupon.maxDiscountPaise,
      minOrderPaise: coupon.minOrderPaise,
      firstPurchaseOnly: coupon.firstPurchaseOnly,
      endsAt: coupon.endsAt,
      planIds: coupon.planIds,
      usesLeftForYou: coupon.perUserLimit === null ? null : coupon.perUserLimit - userRedemptions,
      stacksWithOffer: Boolean(offer) && input.allowStacking && coupon.stackable && Boolean(offer?.stackableWithCoupons),
      eligible: reason === null,
      reason,
      couponDiscountPaise: quote?.coupon?.discountPaise ?? 0,
      savingsPaise: quote ? Math.max(0, baseline.totalPaise - quote.totalPaise) : 0,
      totalPaise: quote?.totalPaise ?? baseline.totalPaise,
      note: quote && !quote.coupon ? quote.notes[0] ?? null : null,
      best: false,
    });
  }

  const rank = (choice: CheckoutCouponChoice) => (!choice.eligible ? 2 : choice.savingsPaise > 0 ? 0 : 1);
  choices.sort((a, b) => rank(a) - rank(b) || b.savingsPaise - a.savingsPaise || a.code.localeCompare(b.code));
  if (choices[0]?.eligible && choices[0].savingsPaise > 0) choices[0].best = true;
  return { baseline, choices };
}

/** ₹1,234.50 - for messages; the UI formats on its own. */
export function formatInr(paise: number): string {
  const rupees = paise / 100;
  return `₹${rupees.toLocaleString("en-IN", { minimumFractionDigits: paise % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

-- Coupons an admin lists to buyers at checkout (off by default: existing codes stay private).
ALTER TABLE "Coupon" ADD COLUMN "showInCheckout" BOOLEAN NOT NULL DEFAULT false;

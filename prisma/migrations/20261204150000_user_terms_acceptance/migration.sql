-- Terms of Use + Privacy Policy acceptance, recorded when a user starts onboarding.
ALTER TABLE "User" ADD COLUMN "termsAcceptedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "termsVersion" TEXT;

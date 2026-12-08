-- Free-trial reminders on several days (3 days before, 1 day before and on the expiry date) instead of one.
ALTER TABLE "SubscriptionSettings" ALTER COLUMN "trialReminderDays" DROP DEFAULT;
ALTER TABLE "SubscriptionSettings" ALTER COLUMN "trialReminderDays" TYPE INTEGER[] USING ARRAY[3, 1, 0];
ALTER TABLE "SubscriptionSettings" ALTER COLUMN "trialReminderDays" SET DEFAULT ARRAY[3, 1, 0]::INTEGER[];

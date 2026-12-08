-- Signal-quality log (E2): signals a rule hid are recorded and followed like shown ones, with the reason;
-- the bid / ask at signal time is kept for tuning the spread gate. Additive only.
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "hiddenReason" TEXT;
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "bidAtEntry" DOUBLE PRECISION;
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "askAtEntry" DOUBLE PRECISION;
CREATE INDEX "OptionsRadarSignal_hidden_idx" ON "OptionsRadarSignal"("hidden");

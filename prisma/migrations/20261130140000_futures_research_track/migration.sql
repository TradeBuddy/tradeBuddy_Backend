-- Research setups (every live check passed, strategy not yet validated) are tracked as automatic forward paper trades,
-- kept apart from published signals. Existing rows are signals.
ALTER TABLE "FuturesPrediction" ADD COLUMN "track" TEXT NOT NULL DEFAULT 'SIGNAL';
CREATE INDEX "FuturesPrediction_track_predictedAt_idx" ON "FuturesPrediction"("track", "predictedAt");

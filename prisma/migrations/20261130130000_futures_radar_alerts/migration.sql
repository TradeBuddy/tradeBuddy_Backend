-- Futures Radar "alert me": a user's watched contracts and the notifications raised when one moves up to
-- Almost ready / Research / Ready. Additive only.
CREATE TABLE "FuturesRadarWatch" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "instrument" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "lastLevel" INTEGER,
    "lastStatus" TEXT,
    "lastNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FuturesRadarWatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FuturesRadarWatch_userId_instrument_profile_key" ON "FuturesRadarWatch"("userId", "instrument", "profile");
CREATE INDEX "FuturesRadarWatch_instrument_profile_idx" ON "FuturesRadarWatch"("instrument", "profile");
ALTER TABLE "FuturesRadarWatch" ADD CONSTRAINT "FuturesRadarWatch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "FuturesRadarNotification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "watchId" TEXT NOT NULL,
    "instrument" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),
    CONSTRAINT "FuturesRadarNotification_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FuturesRadarNotification_userId_createdAt_idx" ON "FuturesRadarNotification"("userId", "createdAt");
CREATE INDEX "FuturesRadarNotification_userId_readAt_idx" ON "FuturesRadarNotification"("userId", "readAt");
ALTER TABLE "FuturesRadarNotification" ADD CONSTRAINT "FuturesRadarNotification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FuturesRadarNotification" ADD CONSTRAINT "FuturesRadarNotification_watchId_fkey" FOREIGN KEY ("watchId") REFERENCES "FuturesRadarWatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

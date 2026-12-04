-- CreateTable
CREATE TABLE "CentralBrokerAccount" (
    "id" TEXT NOT NULL,
    "slot" INTEGER NOT NULL,
    "broker" TEXT NOT NULL DEFAULT 'UPSTOX',
    "accessToken" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "status" "BrokerConnectionStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "upstoxUserId" TEXT,
    "apiKey" TEXT,
    "apiSecretEnc" TEXT,
    "connectedAt" TIMESTAMP(3),
    "lastTokenUpdatedAt" TIMESTAMP(3),
    "lastFailureAt" TIMESTAMP(3),
    "lastFailureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CentralBrokerAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CentralBrokerAccount_slot_key" ON "CentralBrokerAccount"("slot");

-- CreateIndex
CREATE INDEX "CentralBrokerAccount_upstoxUserId_idx" ON "CentralBrokerAccount"("upstoxUserId");


-- Keep live data running after deploy: the admin connection that was the
-- central account until now becomes slot 1 (with its Upstox app, if any).
INSERT INTO "CentralBrokerAccount" ("id", "slot", "broker", "accessToken", "tokenExpiresAt", "status", "upstoxUserId", "apiKey", "apiSecretEnc", "connectedAt", "lastTokenUpdatedAt", "updatedAt")
SELECT 'central-slot-1', 1, bc."broker", bc."accessToken", bc."tokenExpiresAt", bc."status", bc."upstoxUserId", app."apiKey", app."apiSecretEnc", bc."connectedAt", bc."lastTokenUpdatedAt", CURRENT_TIMESTAMP
FROM "BrokerConnection" bc
JOIN "User" u ON u."id" = bc."userId"
LEFT JOIN "UpstoxApp" app ON app."userId" = bc."userId"
WHERE u."role" = 'ADMIN' AND bc."broker" = 'UPSTOX' AND bc."status" = 'CONNECTED'
ORDER BY bc."updatedAt" DESC
LIMIT 1;

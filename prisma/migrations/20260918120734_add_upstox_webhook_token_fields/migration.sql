-- AlterTable
ALTER TABLE "BrokerConnection" ADD COLUMN     "lastTokenUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "upstoxUserId" TEXT;

-- CreateIndex
CREATE INDEX "BrokerConnection_upstoxUserId_idx" ON "BrokerConnection"("upstoxUserId");

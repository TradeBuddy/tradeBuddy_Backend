-- AlterTable
ALTER TABLE "User" ADD COLUMN     "hasAcknowledgedRisk" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "riskAcknowledgedAt" TIMESTAMP(3);


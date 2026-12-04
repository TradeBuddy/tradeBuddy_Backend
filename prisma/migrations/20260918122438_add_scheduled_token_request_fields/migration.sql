-- CreateEnum
CREATE TYPE "TokenRequestStatus" AS ENUM ('NONE', 'PENDING', 'RECEIVED', 'FAILED');

-- AlterTable
ALTER TABLE "BrokerConnection" ADD COLUMN     "lastTokenRequestAt" TIMESTAMP(3),
ADD COLUMN     "tokenRequestStatus" "TokenRequestStatus" NOT NULL DEFAULT 'NONE';


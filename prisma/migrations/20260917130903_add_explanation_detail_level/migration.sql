-- CreateEnum
CREATE TYPE "ExplanationDetailLevel" AS ENUM ('SIMPLE', 'STANDARD', 'DETAILED');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "explanationDetail" "ExplanationDetailLevel" NOT NULL DEFAULT 'STANDARD';


-- CreateTable
CREATE TABLE "UpstoxApp" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "apiKey" TEXT NOT NULL,
    "apiSecretEnc" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UpstoxApp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UpstoxApp_userId_key" ON "UpstoxApp"("userId");

-- CreateIndex
CREATE INDEX "UpstoxApp_apiKey_idx" ON "UpstoxApp"("apiKey");

-- AddForeignKey
ALTER TABLE "UpstoxApp" ADD CONSTRAINT "UpstoxApp_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


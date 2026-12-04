-- CreateTable
CREATE TABLE "UpstoxAutoLogin" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "mobileEnc" TEXT NOT NULL,
    "pinEnc" TEXT NOT NULL,
    "mobileLast4" TEXT NOT NULL,
    "telegramChatId" TEXT,
    "telegramLinkCode" TEXT,
    "telegramLinkExpiresAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "lastResult" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UpstoxAutoLogin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UpstoxAutoLogin_userId_key" ON "UpstoxAutoLogin"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "UpstoxAutoLogin_telegramChatId_key" ON "UpstoxAutoLogin"("telegramChatId");

-- CreateIndex
CREATE UNIQUE INDEX "UpstoxAutoLogin_telegramLinkCode_key" ON "UpstoxAutoLogin"("telegramLinkCode");

-- AddForeignKey
ALTER TABLE "UpstoxAutoLogin" ADD CONSTRAINT "UpstoxAutoLogin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

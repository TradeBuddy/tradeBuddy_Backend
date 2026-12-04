/**
 * Creates (or updates) six paper auto-pilot accounts that trade one index each - NIFTY, BANKNIFTY and SENSEX, a
 * MODERATE and an AGGRESSIVE account per index. Each account's auto-pilot buys only its own index
 * (tradeAlertPrefs.autoPilotSymbols) and its radar scans only that index (preferredMarkets). Re-running is safe: an
 * existing account keeps its password and trades, and only its settings are brought back to these values.
 *
 * Run on the server AFTER deploying the build that reads autoPilotSymbols - older code ignores it and would let these
 * accounts trade every stock.
 *
 *   npm run index-accounts
 */
import { randomBytes } from "node:crypto";
import type { Prisma, RiskLevel } from "@prisma/client";
import { prisma } from "../src/config/database.js";
import { hashPassword } from "../src/utils/password.js";

const INDICES = ["NIFTY", "BANKNIFTY", "SENSEX"] as const;
const PROFILES: Array<{ risk: RiskLevel; label: string; maxRiskPerTradePercent: number }> = [
  { risk: "MODERATE", label: "moderate", maxRiskPerTradePercent: 1 },
  { risk: "AGGRESSIVE", label: "aggressive", maxRiskPerTradePercent: 2 },
];
const ACCOUNT_CAPITAL = 500_000;

async function main(): Promise<void> {
  const created: Array<{ email: string; password: string }> = [];
  for (const index of INDICES) {
    for (const profile of PROFILES) {
      const email = `${index.toLowerCase()}.${profile.label}@techrabbit.io`;
      const settings = {
        name: `${index} ${profile.label}`,
        riskLevel: profile.risk,
        maxRisk: profile.risk,
        traderType: "OPTIONS_TRADER" as const,
        preferredMarkets: [index],
        accountCapital: ACCOUNT_CAPITAL,
        maxRiskPerTradePercent: profile.maxRiskPerTradePercent,
        hasAcknowledgedRisk: true,
        onboardingStatus: "COMPLETED" as const,
        onboardingStep: "COMPLETED" as const,
        settingsCompleted: true,
      };
      const existing = await prisma.user.findUnique({ where: { email } });
      const prefs = { ...((existing?.tradeAlertPrefs ?? {}) as Record<string, unknown>), autoPilotEnabled: true, autoPilotSymbols: [index] };
      if (existing) {
        await prisma.user.update({ where: { email }, data: { ...settings, tradeAlertPrefs: prefs as Prisma.InputJsonValue } });
        console.log(`✓ updated ${email}`);
      } else {
        const password = randomBytes(9).toString("base64url");
        await prisma.user.create({ data: { email, passwordHash: await hashPassword(password), riskAcknowledgedAt: new Date(), ...settings, tradeAlertPrefs: prefs as Prisma.InputJsonValue } });
        created.push({ email, password });
        console.log(`✓ created ${email}`);
      }
    }
  }
  if (created.length) {
    console.log("\nNew logins (shown once - save them now):");
    for (const { email, password } of created) console.log(`  ${email.padEnd(36)} ${password}`);
  }
  console.log("\nEach account's auto-pilot trades only its own index. Check them on /admin/users.");
}

main()
  .catch((error) => {
    console.error("index-accounts failed:", error);
    process.exit(1);
  })
  .finally(() => void prisma.$disconnect());

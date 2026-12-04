/**
 * Manual entry point for MarketEvent rows - these are NOT auto-detected
 * from a live calendar/news feed (that's a distinct, later integration
 * that needs a paid market-data/news subscription); an admin enters known
 * high-risk windows (RBI policy, budget, major global events) here, or
 * uses the equivalent authenticated POST /api/v1/market-events endpoint.
 *
 * Usage:
 *   npm run seed:market-events -- --name="RBI Monetary Policy" --start=2026-10-01 --end=2026-10-02 --risk=HIGH --category=RBI_POLICY --markets=NIFTY,BANKNIFTY
 */
import { disconnectDatabase } from "../src/config/database.js";
import * as marketEventRepository from "../src/repositories/marketEvent.repository.js";
import { marketEventCategories, type MarketEventCategory } from "../src/models/marketEvent.model.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, ...rest] = arg.slice(2).split("=");
    args[key] = rest.length > 0 ? rest.join("=") : true;
  }
  return args;
}

function usage(): void {
  console.error(
    'Usage: npm run seed:market-events -- --name="..." --start=YYYY-MM-DD --end=YYYY-MM-DD --risk=LOW|MEDIUM|HIGH [--category=' +
      marketEventCategories.join("|") +
      '] [--markets=NIFTY,BANKNIFTY] [--description="..."]'
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  try {
    const name = typeof args.name === "string" ? args.name : undefined;
    const start = typeof args.start === "string" ? args.start : undefined;
    const end = typeof args.end === "string" ? args.end : undefined;
    const risk = typeof args.risk === "string" ? args.risk : undefined;
    const category = typeof args.category === "string" ? args.category : "OTHER";
    const markets = typeof args.markets === "string" ? args.markets.split(",").map((m) => m.trim()).filter(Boolean) : [];

    if (!name || !start || !end || !risk || !["LOW", "MEDIUM", "HIGH"].includes(risk)) {
      usage();
      process.exitCode = 1;
      return;
    }

    if (!marketEventCategories.includes(category as MarketEventCategory)) {
      console.error(`Invalid --category "${category}". Must be one of: ${marketEventCategories.join(", ")}`);
      process.exitCode = 1;
      return;
    }

    const created = await marketEventRepository.create({
      name,
      category: category as MarketEventCategory,
      startDate: new Date(start).toISOString(),
      endDate: new Date(end).toISOString(),
      riskLevel: risk as "LOW" | "MEDIUM" | "HIGH",
      marketsAffected: markets,
      description: typeof args.description === "string" ? args.description : undefined,
    });

    console.log(`Created event: ${created.name} (${created.startDate.toDateString()} - ${created.endDate.toDateString()}, ${created.riskLevel})`);
  } finally {
    await disconnectDatabase();
  }
}

void main();

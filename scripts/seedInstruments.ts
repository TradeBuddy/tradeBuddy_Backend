/**
 * CLI entry point for a one-off instrument sync: `npm run seed:instruments`.
 * The actual logic lives in src/services/instrumentSync.service.ts, which
 * server.ts also runs periodically - see that file for details.
 */
import { syncInstruments } from "../src/services/instrumentSync.service.js";
import { disconnectDatabase } from "../src/config/database.js";

async function main(): Promise<void> {
  try {
    const result = await syncInstruments();
    console.log(
      `Instrument sync complete: ${result.matchedCount} matched out of ${result.fetchedTotal} fetched.`
    );
  } catch (error) {
    console.error("Instrument sync failed:", error);
    process.exitCode = 1;
  } finally {
    await disconnectDatabase();
  }
}

void main();

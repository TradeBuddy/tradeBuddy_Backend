/**
 * CLI entry point for the daily Upstox Access Token Request: `npm run token:request`.
 * Meant to be triggered by the server's own cron as a safety net alongside the
 * in-process scheduler in server.ts - both call the same
 * connection.service.runScheduledTokenRequests, which decides what to do purely
 * from each connection's persisted timestamps (already has a token today /
 * already requested this slot => skipped), so running both never double-sends.
 *
 * Outside the 08:00-09:00 IST weekday window it does nothing and exits 0.
 * Exits 1 if any connection's request failed, so cron/monitoring can flag it.
 */
import { disconnectDatabase } from "../src/config/database.js";
import * as connectionService from "../src/services/connection.service.js";

async function main(): Promise<void> {
  try {
    const summary = await connectionService.runScheduledTokenRequests();
    console.log(`[${new Date().toISOString()}] token request run:`, JSON.stringify(summary));

    if (summary.failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await disconnectDatabase();
  }
}

main()
  .catch((error) => {
    console.error("Upstox token request run failed:", error);
    process.exitCode = 1;
  })
  // The market/websocket modules pulled in by connection.service can keep
  // handles open, so exit explicitly once the run is done.
  .finally(() => process.exit());

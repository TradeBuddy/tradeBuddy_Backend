import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { syncEconomicCalendar } from "../src/services/economicCalendar.service.js";

async function main(): Promise<void> {
  await connectDatabase();
  try {
    const count = await syncEconomicCalendar();
    console.log(`Synchronized ${count} dynamic market events.`);
  } finally {
    await disconnectDatabase();
  }
}

void main();

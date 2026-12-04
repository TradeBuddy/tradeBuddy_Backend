/**
 * Generate a user's end-of-day report (spec §11) from recorded activity and
 * print it as Markdown, optionally saving it. Read-only; PAPER mode (no broker
 * orders exist). Scheduled delivery (§12) is a separate, not-yet-built job.
 *
 *   npm run report:eod -- --user=<userId>            print to stdout
 *   npm run report:eod -- --user=<userId> --out=path.md
 */
import { writeFileSync } from "node:fs";
import { disconnectDatabase } from "../src/config/database.js";
import { buildEndOfDayReport, renderEndOfDayMarkdown } from "../src/services/endOfDayReport.service.js";

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, value] = arg.slice(2).split("=");
    args[key] = value ?? "";
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.user) {
    console.error("Usage: npm run report:eod -- --user=<userId> [--out=file.md]");
    process.exitCode = 1;
    return;
  }
  const report = await buildEndOfDayReport(args.user);
  const md = renderEndOfDayMarkdown(report);
  if (args.out) {
    writeFileSync(args.out, md);
    console.log(`Saved ${args.out}`);
  } else {
    console.log(md);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());

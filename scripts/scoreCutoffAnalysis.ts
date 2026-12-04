/**
 * Is the READY score cutoff (default 80) too strict? Answer it from the setups the
 * platform has already recorded and settled, not a synthetic backtest.
 *
 * Every recommendation is stored as an OpportunitySnapshot with the score it was given
 * and, once it settles, an outcome (WIN / LOSS / EXPIRED), its realized P&L, and its
 * best/worst excursions. This groups those settled snapshots by score and then sweeps
 * candidate cutoffs, so you can see - per cutoff - how many trades qualify, their win
 * rate, and their total realized P&L. Lowering the cutoff is worth it only where total
 * profit holds or grows as more trades qualify.
 *
 *   npm run analyze:score-cutoff                         (all settled snapshots)
 *   npm run analyze:score-cutoff -- --from=2026-01-01    (settled on/after a date)
 *   npm run analyze:score-cutoff -- --symbol=NIFTY --json
 *
 * Read-only: it never writes to the database.
 */
import { PrismaClient, type Prisma } from "@prisma/client";

const prisma = new PrismaClient();

/** Candidate READY cutoffs to sweep, and the score bins used for the per-bucket breakdown. */
const CUTOFFS = [60, 65, 70, 72, 75, 78, 80, 85];
const BINS = [55, 60, 65, 70, 75, 80, 85, 90, 95, 100];

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const [key, ...rest] = arg.slice(2).split("=");
    args[key] = rest.length > 0 ? rest.join("=") : true;
  }
  return args;
}

const num = (d: Prisma.Decimal | null): number | null => (d === null ? null : Number(d));
const inr = (x: number) => `${x < 0 ? "-" : ""}INR ${Math.round(Math.abs(x)).toLocaleString("en-IN")}`;
const pct = (x: number) => `${x.toFixed(1)}%`;

interface Settled {
  score: number;
  win: boolean;
  closed: boolean; // WIN or LOSS (an actual trade decision), vs EXPIRED worthless/neutral
  pnl: number | null;
}

/** Win rate, trade count and total/mean realized P&L for a set of settled snapshots. */
function summarize(rows: Settled[]) {
  const withPnl = rows.filter((r) => r.pnl !== null);
  const decided = rows.filter((r) => r.closed);
  const wins = decided.filter((r) => r.win).length;
  const totalPnl = withPnl.reduce((sum, r) => sum + (r.pnl ?? 0), 0);
  return {
    n: rows.length,
    decided: decided.length,
    winRate: decided.length ? (wins / decided.length) * 100 : null,
    totalPnl: withPnl.length ? totalPnl : null,
    meanPnl: withPnl.length ? totalPnl / withPnl.length : null,
    pnlSamples: withPnl.length,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const where: Prisma.OpportunitySnapshotWhereInput = {
    // Settled only: a PENDING snapshot has no outcome yet, so it cannot judge a cutoff.
    outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] },
  };
  if (typeof args.symbol === "string") where.underlyingSymbol = args.symbol.toUpperCase();
  if (typeof args.from === "string" || typeof args.to === "string") {
    where.closedAt = {};
    if (typeof args.from === "string") (where.closedAt as Prisma.DateTimeFilter).gte = new Date(args.from);
    if (typeof args.to === "string") (where.closedAt as Prisma.DateTimeFilter).lte = new Date(args.to);
  }

  const snapshots = await prisma.opportunitySnapshot.findMany({
    where,
    select: { score: true, outcomeStatus: true, realizedPnl: true },
  });

  const rows: Settled[] = snapshots.map((s) => ({
    score: s.score,
    win: s.outcomeStatus === "WIN",
    closed: s.outcomeStatus === "WIN" || s.outcomeStatus === "LOSS",
    pnl: num(s.realizedPnl),
  }));

  if (!rows.length) {
    console.log("No settled snapshots match the filter - nothing to analyse. (Outcomes are recorded as setups close/expire.)");
    return;
  }

  // Per-bin breakdown (each score band on its own).
  const bins = BINS.slice(0, -1).map((lo, i) => {
    const hi = BINS[i + 1];
    const band = rows.filter((r) => r.score >= lo && r.score < hi);
    return { label: `${lo}-${hi}`, ...summarize(band) };
  });

  // Cutoff sweep (score >= cutoff): what each READY threshold would admit, and how it paid.
  const sweep = CUTOFFS.map((cut) => ({ cutoff: cut, ...summarize(rows.filter((r) => r.score >= cut)) }));

  if (args.json) {
    console.log(JSON.stringify({ total: rows.length, bins, sweep }, null, 2));
    return;
  }

  const row = (label: string, s: ReturnType<typeof summarize>) =>
    `  ${label.padEnd(10)} n=${String(s.n).padStart(5)}  decided=${String(s.decided).padStart(5)}  ` +
    `winRate ${(s.winRate === null ? "   -  " : pct(s.winRate)).padStart(7)}  ` +
    `totalP&L ${(s.totalPnl === null ? "      -     " : inr(s.totalPnl)).padStart(16)}  ` +
    `meanP&L ${(s.meanPnl === null ? "    -   " : inr(s.meanPnl)).padStart(12)} (n=${s.pnlSamples})`;

  console.log(`\nSettled snapshots analysed: ${rows.length}${where.underlyingSymbol ? ` (${where.underlyingSymbol})` : ""}`);
  console.log("\nBy score band:");
  for (const b of bins) if (b.n) console.log(row(b.label, b));
  console.log("\nCutoff sweep (admit score >= cutoff):");
  for (const s of sweep) console.log(row(`>= ${s.cutoff}`, s));
  console.log(
    "\nRead: the lowest cutoff whose total P&L still holds (or grows) is the least-strict setting that keeps overall profit.\n" +
      "winRate is over decided trades (WIN/LOSS); totalP&L/meanP&L use rows that recorded realized P&L.\n"
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

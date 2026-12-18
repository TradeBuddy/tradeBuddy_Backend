import { prisma } from "../config/database.js";

/**
 * Bytes (table + indexes) and approximate rows of a big table. On TimescaleDB "Candle" and "MarketSnapshot" are
 * hypertables: the named table itself is empty and the data sits in chunks, so PostgreSQL's own size functions read 0.
 */
export async function tableStats(table: "Candle" | "MarketSnapshot"): Promise<{ bytes: number; rows: number }> {
  const name = `"${table}"`;
  const [{ timescale }] = await prisma.$queryRaw<Array<{ timescale: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS timescale`;
  const [row] = timescale
    ? await prisma.$queryRaw<Array<{ bytes: bigint | null; rows: bigint | null }>>`SELECT hypertable_size(${name}::regclass) AS bytes, approximate_row_count(${name}::regclass) AS rows`
    : await prisma.$queryRaw<Array<{ bytes: bigint | null; rows: bigint | null }>>`
        SELECT pg_total_relation_size(oid) AS bytes, GREATEST(reltuples, 0)::bigint AS rows FROM pg_class WHERE oid = ${name}::regclass`;
  return { bytes: Number(row?.bytes ?? 0), rows: Number(row?.rows ?? 0) };
}

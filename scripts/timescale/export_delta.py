#!/usr/bin/env python3
"""Exports what the local TimescaleDB has that an older copy of it (the server's) lacks, plus an import.sql that merges it in.

    python3 scripts/timescale/export_delta.py [--candles-updated-since T] [--snapshots-after T] [--server-must-have T]

Writes storage/tmp/tb-sync-<name>.tar.gz. On the server:  tar xzf it in /tmp, cd tb-sync, then
    sudo -u postgres psql -p 5433 -d tradebuddy -P pager=off -f import.sql

What import.sql does - all in ONE transaction (any error = nothing changed), and it refuses to run twice:
  - Instrument: adds the instruments the server lacks. Both sides create instruments with their own random ids, so every
    instrumentId in the export is re-pointed to the server's id for the same instrumentKey.
  - Candle (rows written since --candles-updated-since): new rows added; a row the server already has is replaced only
    when the exported one is newer ("updatedAt"), so the server's own later candles always win.
  - MarketSnapshot (captured after --snapshots-after, i.e. after the server copy ends): appended.
  - DataBackfillItem: added, or updated when the exported one is newer (so the server does not download it again).
  - Every other table: whole table exported, rows the server lacks are added (ON CONFLICT DO NOTHING); rows the server
    already has are never changed. Rows whose parent row is missing on the server are skipped, and counted.
Nothing on the server is ever deleted. The local database is only read.
"""
import argparse, collections, datetime as dt, os, subprocess, sys, tarfile

ap = argparse.ArgumentParser()
ap.add_argument("--db", default="central_tradeBuddy")
# Defaults: the server copy (2026-12-21 check) ends with the 17 Dec evening candle rewrite (last write 13:49:30.41 UTC)
# and the 17 Dec 09:59:56.861 UTC snapshot. Everything local after that is 18 Dec.
ap.add_argument("--candles-updated-since", default="2026-12-18 00:00:00")
ap.add_argument("--snapshots-after", default="2026-12-17 09:59:56.861")
ap.add_argument("--server-must-have", default="2026-12-17 13:49:30.41",
                help='the server\'s newest Candle."updatedAt" before the gap must be at least this, or import.sql stops')
ap.add_argument("--name", default="mac-delta-2026-12-18")
args = ap.parse_args()

PSQL = ["/opt/homebrew/opt/postgresql@18/bin/psql", "-p", "5433", "-d", args.db, "-v", "ON_ERROR_STOP=1", "-qAt"]
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
OUT = os.path.abspath(os.path.join(ROOT, "storage", "tmp", "tb-sync"))
SKIP = {"_prisma_migrations"}
SPECIAL = {"Candle", "MarketSnapshot"}


def query(sql):
    return subprocess.run(PSQL + ["-F", "\t", "-c", sql], check=True, capture_output=True, text=True).stdout.splitlines()


def q(name):
    return '"' + name.replace('"', '""') + '"'


def lit(value):
    return "'" + str(value).replace("'", "''") + "'"


tables = [r for r in query("SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') ORDER BY 1") if r not in SKIP]
cols = collections.defaultdict(list)
for row in query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position"):
    t, c = row.split("\t")
    cols[t].append(c)
fks = collections.defaultdict(list)  # child -> [(column, parent, parent column)]
for row in query("""SELECT conrelid::regclass::text, (SELECT string_agg(attname, ',') FROM pg_attribute WHERE attrelid = conrelid AND attnum = ANY(conkey)),
                           confrelid::regclass::text, (SELECT string_agg(attname, ',') FROM pg_attribute WHERE attrelid = confrelid AND attnum = ANY(confkey))
                    FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace"""):
    child, col, parent, pcol = (x.strip('"') for x in row.split("\t"))
    assert "," not in col, f"multi-column foreign key on {child} is not handled"
    fks[child].append((col, parent, pcol))

# Parents before children.
order, done = [], set()
def visit(t, path=()):
    if t in done: return
    assert t not in path, f"foreign-key cycle through {t}"
    for _, parent, _ in fks[t]:
        if parent != t and parent in tables: visit(parent, path + (t,))
    done.add(t); order.append(t)
for t in tables: visit(t)
instrument_children = [t for t in order if any(p == "Instrument" for _, p, _ in fks[t])]

os.makedirs(OUT, exist_ok=True)
for f in os.listdir(OUT): os.remove(os.path.join(OUT, f))
where = {"Candle": f'WHERE "updatedAt" >= {lit(args.candles_updated_since)}',
         "MarketSnapshot": f'WHERE "capturedAt" > {lit(args.snapshots_after)}'}
counts = {}
for t in order:
    collist = ", ".join(q(c) for c in cols[t])
    path = os.path.join(OUT, f"{t}.csv")
    sql = f"SELECT {collist} FROM public.{q(t)} {where.get(t, '')}"
    subprocess.run(PSQL + ["-c", f"\\copy ({sql}) TO {lit(path)} WITH (FORMAT csv)"], check=True)
    with open(path, "rb") as fh: counts[t] = sum(1 for _ in fh)  # CSV rows can hold newlines; this is only a size hint
    if counts[t] == 0: os.remove(path)
    print(f"  {t:28s} {counts[t]:>10,} lines")
present = [t for t in order if counts[t] > 0]

S = []  # import.sql
S.append(f"""-- Generated {dt.datetime.now().isoformat(timespec='seconds')} by scripts/timescale/export_delta.py ({args.name}). Run from this folder:
--   sudo -u postgres psql -p 5433 -d tradebuddy -P pager=off -f import.sql
\\set ON_ERROR_STOP 1
\\pset footer off
SET timescaledb.max_tuples_decompressed_per_dml_transaction = 0;
BEGIN;
CREATE SCHEMA IF NOT EXISTS sync;
CREATE TABLE IF NOT EXISTS sync.log (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), report jsonb);
\\echo 'checking the server copy...'
DO $$ DECLARE have timestamp; BEGIN
  IF EXISTS (SELECT 1 FROM sync.log WHERE name = {lit(args.name)}) THEN
    RAISE EXCEPTION 'this export ({args.name}) was already imported on % - nothing changed', (SELECT applied_at FROM sync.log WHERE name = {lit(args.name)});
  END IF;
  SELECT max("updatedAt") INTO have FROM public."Candle" WHERE "updatedAt" < {lit(args.candles_updated_since)};
  IF have IS NULL OR have < {lit(args.server_must_have)} THEN
    RAISE EXCEPTION 'the server copy ends at % but this export expects at least {args.server_must_have} - nothing changed; send this message to Claude', have;
  END IF;
END $$;
CREATE TEMP TABLE report (tbl text, exported bigint, applied bigint, skipped_no_parent bigint);
""")
for t in present:
    collist = ", ".join(q(c) for c in cols[t])
    S.append(f"\\echo 'loading {t}'")
    S.append(f'CREATE TEMP TABLE {q("s_" + t)} (LIKE public.{q(t)} INCLUDING DEFAULTS);')
    S.append(f"\\copy {q('s_' + t)} ({collist}) FROM '{t}.csv' WITH (FORMAT csv)")
    if t == "Instrument":
        S.append(f'WITH ins AS (INSERT INTO public."Instrument" ({collist}) SELECT {collist} FROM "s_Instrument" ON CONFLICT DO NOTHING RETURNING 1)\n'
                 f"INSERT INTO report SELECT 'Instrument', (SELECT count(*) FROM \"s_Instrument\"), (SELECT count(*) FROM ins), 0;")
        S.append('CREATE TEMP TABLE inst_map AS SELECT s.id AS mac_id, p.id AS srv_id FROM "s_Instrument" s JOIN public."Instrument" p ON p."instrumentKey" = s."instrumentKey" WHERE p.id <> s.id;')
        S.append("CREATE INDEX ON inst_map (mac_id);")
        continue
    for col, parent, _ in fks[t]:
        if parent == "Instrument":
            S.append(f'UPDATE {q("s_" + t)} s SET {q(col)} = m.srv_id FROM inst_map m WHERE s.{q(col)} = m.mac_id;')
    ok = " AND ".join(f"(s.{q(c)} IS NULL OR EXISTS (SELECT 1 FROM public.{q(p)} p WHERE p.{q(pc)} = s.{q(c)}))" for c, p, pc in fks[t]) or "true"
    sel = ", ".join("s." + q(c) for c in cols[t])
    if t == "Candle":
        upd = [c for c in cols[t] if c not in ("id", "instrumentId", "interval", "timestamp")]
        conflict = ('ON CONFLICT ("instrumentId", "interval", "timestamp") DO UPDATE SET ' + ", ".join(f"{q(c)} = EXCLUDED.{q(c)}" for c in upd) +
                    ' WHERE public."Candle"."updatedAt" < EXCLUDED."updatedAt"')
    elif t == "MarketSnapshot":
        conflict = ""  # no unique key; the sync.log guard keeps it from being appended twice
    elif t == "DataBackfillItem":
        upd = [c for c in cols[t] if c not in ("id", "key", "createdAt")]
        conflict = ('ON CONFLICT ("key") DO UPDATE SET ' + ", ".join(f"{q(c)} = EXCLUDED.{q(c)}" for c in upd) +
                    ' WHERE public."DataBackfillItem"."updatedAt" < EXCLUDED."updatedAt"')
    else:
        conflict = "ON CONFLICT DO NOTHING"
    S.append(f"WITH ins AS (INSERT INTO public.{q(t)} ({collist}) SELECT {sel} FROM {q('s_' + t)} s WHERE {ok} {conflict} RETURNING 1)\n"
             f"INSERT INTO report SELECT {lit(t)}, (SELECT count(*) FROM {q('s_' + t)}), (SELECT count(*) FROM ins), "
             f"(SELECT count(*) FROM {q('s_' + t)} s WHERE NOT ({ok}));")
S.append(f"""INSERT INTO sync.log (name, report) SELECT {lit(args.name)}, jsonb_object_agg(tbl, jsonb_build_object('exported', exported, 'applied', applied, 'skipped_no_parent', skipped_no_parent)) FROM report;
\\echo ''
\\echo '== result (applied = rows added, or for Candle/DataBackfillItem also replaced by a newer version)'
SELECT tbl AS "table", exported, applied, exported - applied - skipped_no_parent AS already_there, skipped_no_parent FROM report ORDER BY tbl;
COMMIT;
\\echo 'COMMITTED. Refreshing planner statistics...'
ANALYZE public."Candle";
ANALYZE public."MarketSnapshot";
\\echo '== server now'
SELECT interval, count(*) AS rows, max(timestamp) AS last FROM public."Candle" WHERE timestamp >= '2026-12-01' GROUP BY 1 ORDER BY 1;
SELECT count(*) AS snapshots, max("capturedAt") AS last_snapshot FROM public."MarketSnapshot";
""")
with open(os.path.join(OUT, "import.sql"), "w") as fh: fh.write("\n".join(S))

for f in os.listdir(OUT): os.chmod(os.path.join(OUT, f), 0o644)
tgz = os.path.join(ROOT, "storage", "tmp", f"tb-sync-{args.name}.tar.gz")
with tarfile.open(tgz, "w:gz") as tar: tar.add(OUT, arcname="tb-sync")
print(f"\nwrote {os.path.abspath(tgz)} ({os.path.getsize(tgz) / 1e6:.1f} MB), {len(present)} tables")

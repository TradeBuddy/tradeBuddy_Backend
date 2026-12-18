#!/usr/bin/env python3
"""Loads the market-history files under storage/ into the archive.* tables of the local TimescaleDB (port 5433).

    python3 scripts/timescale/import_archives.py [database]      default: central_tradeBuddy

Safe to run again: a file already in archive.import_log with the same size is skipped, each file is one transaction, and
the files themselves are only read. Today's tick file is skipped - the app is still writing it.
"""
import csv, datetime as dt, glob, gzip, io, json, os, subprocess, sys, zipfile

DB = sys.argv[1] if len(sys.argv) > 1 else "central_tradeBuddy"
PSQL = ["/opt/homebrew/opt/postgresql@18/bin/psql", "-p", "5433", "-d", DB, "-v", "ON_ERROR_STOP=1", "-qAt"]
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..", "storage")
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))


def query(sql):
    return subprocess.run(PSQL + ["-c", sql], check=True, capture_output=True, text=True).stdout.strip()


def lit(value):
    return "'" + str(value).replace("'", "''") + "'"


def iso(ms):
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).isoformat()


def snapshots(path):
    with gzip.open(path, "rt") as f:
        for line in f:
            r = json.loads(line)
            yield [r["minute"], r["instrumentKey"], r.get("instrumentId"), r.get("capturedAt"), r["ltp"], r["bid"], r["ask"], r["bidQty"], r["askQty"], r["volume"],
                   r["oi"], r["changeInOi"], r["iv"], r["delta"], r["gamma"], r["theta"], r["vega"], r["rho"], r["underlyingPrice"]]


def ticks(path):
    with gzip.open(path, "rt") as f:
        for line in f:
            r = json.loads(line)
            yield [iso(r[0])] + (r[1:] + [None, None])[:9]


def nse(path):
    with zipfile.ZipFile(path) as z:
        for name in z.namelist():
            for r in csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8")):
                yield [r["TradDt"], r["TckrSymb"], r["FinInstrmTp"], r["XpryDt"], r["StrkPric"] or 0, r["OptnTp"] or "-", r["FinInstrmNm"], r["OpnPric"], r["HghPric"], r["LwPric"],
                       r["ClsPric"], r["LastPric"], r["PrvsClsgPric"], r["UndrlygPric"], r["SttlmPric"], r["OpnIntrst"], r["ChngInOpnIntrst"], r["TtlTradgVol"], r["TtlTrfVal"], r["TtlNbOfTxsExctd"], r["NewBrdLotQty"]]


def option_quotes(path):
    with open(path) as f:
        data = json.load(f)
    assert data["fields"] == ["t", "bid", "ask", "ltp", "iv", "delta", "oi", "volume"], data["fields"]
    for key, c in data["contracts"].items():
        for q in c["q"]:
            yield [iso(q[0]), key, c["u"], c["k"], c["t"], c["e"]] + q[1:]


def peers(path):
    with open(path) as f:
        data = json.load(f)
    for c in data["candles"]:
        yield [c[0], data["symbol"], data["instrumentKey"]] + c[1:7]


def load(path, table, rows):
    """One file, one transaction. Returns (rows read, rows added)."""
    name, size = os.path.relpath(path, ROOT), os.path.getsize(path)
    p = subprocess.Popen(PSQL, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    count = 0
    try:
        p.stdin.write(f"BEGIN; CREATE TEMP TABLE s (LIKE archive.{table}) ON COMMIT DROP;\nCOPY s FROM STDIN (FORMAT csv);\n")
        out = csv.writer(p.stdin, lineterminator="\n")
        for row in rows:
            out.writerow(row)
            count += 1
        p.stdin.write("\\.\n" + f"WITH added AS (INSERT INTO archive.{table} SELECT * FROM s ON CONFLICT DO NOTHING RETURNING 1) "
                      f"INSERT INTO archive.import_log (file, bytes, rows_read, rows_added) SELECT {lit(name)}, {size}, {count}, count(*) FROM added RETURNING rows_added;\nCOMMIT;\n")
        result, error = p.communicate()
    except BaseException:
        p.kill()  # no COMMIT was sent: nothing of this file is kept
        raise
    if p.returncode != 0:
        raise RuntimeError(f"{name}: {error.strip()[:500]}")
    return count, int(result.strip().splitlines()[-1])


today = dt.datetime.now(IST).date().isoformat()
SOURCES = [
    ("snapshot_1m", "snapshot-archive/*/*.ndjson.gz", snapshots),
    ("option_quote", "momentum-v2/options.json", option_quotes),
    ("peer_candle_1m", "upstox-sector-peers/*.json", peers),
    ("nse_fo_daily", "nse-fo-bhavcopy/raw/*.zip", nse),
    ("tick", "ticks/*.jsonl.gz", ticks),
]

subprocess.run(PSQL + ["-f", os.path.join(HERE, "3-archive-tables.sql")], check=True, capture_output=True)
done = dict(line.split("|") for line in query("SELECT file, bytes FROM archive.import_log").splitlines())
failed = 0
for table, pattern, reader in SOURCES:
    files = read = added = 0
    for path in sorted(glob.glob(os.path.join(ROOT, pattern))):
        name = os.path.relpath(path, ROOT)
        if name in done:
            if done[name] != str(os.path.getsize(path)):
                print(f"  CHANGED since it was imported, skipped: {name}", flush=True)
            continue
        if table == "tick" and os.path.basename(path)[:10] >= today:
            continue
        try:
            r, a = load(path, table, reader(path))
            files, read, added = files + 1, read + r, added + a
        except Exception as error:
            failed += 1
            print(f"  FAILED {name}: {error}", flush=True)
    if files:
        for chunk in query(f"SELECT c FROM show_chunks('archive.{table}') c").splitlines():
            query(f"CALL convert_to_columnstore({lit(chunk)}, if_not_columnstore => true)")
        query(f"VACUUM ANALYZE archive.{table}")
    size = query(f"SELECT pg_size_pretty(hypertable_size('archive.{table}'))")
    print(f"{dt.datetime.now():%H:%M:%S} {table}: {files} files, {read:,} rows read, {added:,} added, table now {size}", flush=True)
sys.exit(1 if failed else 0)

#!/usr/bin/env python3
"""Loads every other data file under storage/ into archive.file and archive.file_row (local TimescaleDB, port 5433).

    python3 scripts/timescale/import_results.py [database]      default: central_tradeBuddy

CSV and JSON-lines files, and JSON lists, become one row per record; other JSON becomes one document; txt / md become
text. Safe to run again: a path already stored is skipped, each file is one transaction, the files are only read.
Not loaded: what import_archives.py loads, database backups, the WhatsApp login, tmp, server logs, xlsx (the same sheets
as the CSVs beside them) and pdf.
"""
import csv, datetime as dt, gzip, hashlib, json, math, os, shutil, subprocess, sys

DB = sys.argv[1] if len(sys.argv) > 1 else "central_tradeBuddy"
PSQL = ["/opt/homebrew/opt/postgresql@18/bin/psql", "-p", "5433", "-d", DB, "-v", "ON_ERROR_STOP=1", "-qAt"]
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.realpath(os.path.join(HERE, "..", "..", "storage"))
SKIP_DIRS = {"backups", "whatsapp-web", "tmp", "logs", "upstox-login", "ticks", "snapshot-archive", "upstox-sector-peers", "nse-fo-bhavcopy/raw"}
SKIP_FILES = {"momentum-v2/options.json", "playbook-paper.json"}  # already in archive.option_quote / still being written
MIN_FREE_GB = 20
csv.field_size_limit(1 << 30)


def query(sql):
    return subprocess.run(PSQL, input=sql, check=True, capture_output=True, text=True).stdout.strip()


def lit(value):
    return "'" + str(value).replace("'", "''") + "'"


def clean(value):
    """PostgreSQL's jsonb has no NaN, Infinity or NUL character."""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, str):
        return value.replace("\0", "")
    if isinstance(value, list):
        return [clean(v) for v in value]
    if isinstance(value, dict):
        return {clean(k): clean(v) for k, v in value.items()}
    return value


def dump(value):
    return json.dumps(clean(value), ensure_ascii=False, separators=(",", ":"))


def text_of(path):
    return gzip.open(path, "rt", encoding="utf-8", errors="replace") if path.endswith(".gz") else open(path, encoding="utf-8-sig", errors="replace", newline="")


class Source:
    """rows: iterator of JSON strings; document / content: the whole file. cut_off is known once the rows are read."""

    def __init__(self, path):
        self.cut_off, self.document, self.content, self.rows = False, None, None, iter(())
        name = path[:-3] if path.endswith(".gz") else path
        if name.endswith(".csv"):
            self.kind, self.rows = "csv", self.csv_rows(path)
        elif name.endswith((".jsonl", ".ndjson")):
            self.kind, self.rows = "jsonl", self.json_lines(path)
        elif name.endswith(".json"):
            self.kind = "json"
            with text_of(path) as f:
                data = json.load(f)
            if isinstance(data, list) and data and all(isinstance(x, dict) for x in data):
                self.rows = (dump(x) for x in data)
            else:
                self.document = dump(data)
        elif name.endswith((".txt", ".md")):
            self.kind = "text"
            with text_of(path) as f:
                self.content = f.read().replace("\0", "")
        else:
            self.kind = None

    def csv_rows(self, path):
        with text_of(path) as f:
            reader = csv.reader(f)
            header = next(reader, None)
            if header is None:
                return
            named = len(header) > 1 and len(set(header)) == len(header) and "" not in header
            if not named:
                yield dump(header)
            for row in reader:
                if not row:
                    continue
                # A row that does not fit the header is kept as a plain list rather than mislabelled.
                yield dump(dict(zip(header, row)) if named and len(row) == len(header) else row)

    def json_lines(self, path):
        with text_of(path) as f:
            try:
                for line in f:
                    if not line.endswith("\n"):
                        try:
                            json.loads(line)
                        except ValueError:
                            self.cut_off = True
                            return
                    if line.strip():
                        yield line.rstrip("\n") if "\\u0000" not in line and "NaN" not in line and "Infinity" not in line else dump(json.loads(line))
            except EOFError:
                self.cut_off = True


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def store(file_id, path, rel, digest, same_as):
    stat = os.stat(path)
    source = Source(path)
    if source.kind is None:
        return None
    folder = rel.split("/")[0] if "/" in rel else "."
    p = subprocess.Popen(PSQL, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
    count = 0
    try:
        p.stdin.write("BEGIN;\n")
        if same_as is None:
            p.stdin.write("COPY archive.file_row FROM STDIN (FORMAT csv);\n")
            out = csv.writer(p.stdin, lineterminator="\n")
            for row in source.rows:
                count += 1
                out.writerow((file_id, count, row))
            p.stdin.write("\\.\n")
        out = csv.writer(p.stdin, lineterminator="\n")
        p.stdin.write("COPY archive.file (file_id, path, folder, kind, bytes, md5, modified_at, same_as, cut_off, row_count, document, content) FROM STDIN (FORMAT csv);\n")
        out.writerow((file_id, rel, folder, source.kind, stat.st_size, digest, dt.datetime.fromtimestamp(stat.st_mtime, dt.timezone.utc).isoformat(), same_as, source.cut_off, count,
                      source.document if same_as is None else None, source.content if same_as is None else None))
        p.stdin.write("\\.\nCOMMIT;\n")
        _, error = p.communicate()
    except BaseException:
        p.kill()  # no COMMIT was sent: nothing of this file is kept
        p.wait()
        raise
    if p.returncode != 0:
        raise RuntimeError(error.strip()[:400])
    return count


def compress(below):
    """Chunks hold 10 file ids; every chunk whose ids are all used is finished and can be compressed."""
    chunks = query(f"SELECT format('%I.%I', chunk_schema, chunk_name) FROM timescaledb_information.chunks WHERE hypertable_schema = 'archive' AND hypertable_name = 'file_row' "
                   f"AND NOT is_compressed AND range_end_integer <= {below};")
    for chunk in chunks.splitlines():
        query(f"CALL convert_to_columnstore({lit(chunk)});")


subprocess.run(PSQL + ["-f", os.path.join(HERE, "4-result-tables.sql")], check=True, capture_output=True)
stored, originals, next_id = set(), {}, 1
for line in query("SELECT file_id, md5, coalesce(same_as::text, ''), path FROM archive.file;").splitlines():
    file_id, digest, same_as, rel = line.split("|", 3)
    stored.add(rel)
    next_id = max(next_id, int(file_id) + 1)
    if not same_as:
        originals[digest] = int(file_id)

files = rows = copies = failed = 0
for folder, dirs, names in os.walk(ROOT):
    rel_dir = os.path.relpath(folder, ROOT)
    dirs[:] = sorted(d for d in dirs if os.path.normpath(os.path.join(rel_dir, d)) not in SKIP_DIRS)
    for name in sorted(names):
        path = os.path.join(folder, name)
        rel = os.path.relpath(path, ROOT)
        if rel in stored or rel in SKIP_FILES or name.startswith("."):
            continue
        if shutil.disk_usage(ROOT).free < MIN_FREE_GB * 1e9:
            sys.exit(f"stopped: less than {MIN_FREE_GB} GB free on the disk")
        try:
            digest = md5(path)
            same_as = originals.get(digest)
            count = store(next_id, path, rel, digest, same_as)
        except Exception as error:
            failed += 1
            print(f"  FAILED {rel}: {error}", flush=True)
            continue
        if count is None:
            continue
        if same_as is None:
            originals[digest] = next_id
        files, rows, copies = files + 1, rows + count, copies + (same_as is not None)
        next_id += 1
        if next_id % 10 == 0:
            compress(next_id)
        if files % 200 == 0:
            print(f"{dt.datetime.now():%H:%M:%S} {files} files, {rows:,} rows", flush=True)
compress(next_id + 10)
query("VACUUM ANALYZE archive.file_row; ANALYZE archive.file;")
print(f"{dt.datetime.now():%H:%M:%S} done: {files} files ({copies} exact copies), {rows:,} rows, {failed} failed, rows table {query(chr(83)+'ELECT pg_size_pretty(hypertable_size(' + lit('archive.file_row') + '));')}", flush=True)
sys.exit(1 if failed else 0)

#!/usr/bin/env bash
# Dumps the database a backend .env points at (DATABASE_URL) into docker/backups/, ready for restore-db.sh.
# Works on the Mac and on the old server. Read-only on the source.
#   ./dump-db.sh                      # uses ../.env
#   ./dump-db.sh /path/to/.env name   # another .env, custom file name
set -euo pipefail
cd "$(dirname "$0")"
ENV_FILE=${1:-../.env}
NAME=${2:-tradebuddy-$(date +%Y-%m-%d-%H%M)}
mkdir -p backups

# Split DATABASE_URL in Python: passwords may contain '@' or other characters a URL would need escaped.
eval "$(python3 - "$ENV_FILE" <<'PY'
import shlex, sys, urllib.parse
line = next(l for l in open(sys.argv[1]) if l.startswith("DATABASE_URL="))
url = line.split("=", 1)[1].strip().strip('"').strip("'")
rest = url.split("://", 1)[1]
cred, host = rest.rsplit("@", 1)
user, pw = cred.split(":", 1)
hostport, db = host.split("/", 1)
h, p = (hostport.split(":") + ["5432"])[:2]
print("export PGUSER=%s PGPASSWORD=%s PGHOST=%s PGPORT=%s PGDATABASE=%s" % (
    shlex.quote(urllib.parse.unquote(user)), shlex.quote(urllib.parse.unquote(pw)), h, p, shlex.quote(db.split("?")[0])))
PY
)"

PG_DUMP=pg_dump
for c in /opt/homebrew/opt/postgresql@18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_dump; do [ -x "$c" ] && PG_DUMP=$c && break; done
"$PG_DUMP" --version | grep -q " 18\." || { echo "Need pg_dump 18 (found: $("$PG_DUMP" --version))"; exit 1; }

echo "Dumping $PGDATABASE on $PGHOST:$PGPORT -> docker/backups/$NAME.dump (several minutes for ~7 GB)"
"$PG_DUMP" -Fc -Z 6 --no-owner --no-privileges -f "backups/$NAME.dump" 2> "backups/$NAME.dump.log" || { tail -20 "backups/$NAME.dump.log"; exit 1; }
# TimescaleDB's catalog always triggers circular-foreign-key warnings: expected, not errors.
grep -v "circular foreign-key\|hypertable\|chunk" "backups/$NAME.dump.log" | grep -i "error" && exit 1 || true
# TimescaleDB policies live in its job table, which a restore can't load under another owner: save them as SQL that
# restore-db.sh replays as the new database's own user.
PSQL=${PG_DUMP%pg_dump}psql
"$PSQL" -X -At -v ON_ERROR_STOP=1 > "backups/$NAME.jobs.sql" <<'SQL'
SELECT format('SELECT alter_job(j, schedule_interval => %L::interval) FROM (SELECT add_compression_policy(%L, compress_after => %L::interval, if_not_exists => true) AS j) x WHERE j > 0;',
              schedule_interval, format('%I.%I', hypertable_schema, hypertable_name), config->>'compress_after')
FROM timescaledb_information.jobs WHERE proc_name = 'policy_compression' AND config ? 'compress_after'
UNION ALL
SELECT format('SELECT alter_job(j, schedule_interval => %L::interval) FROM (SELECT add_retention_policy(%L, drop_after => %L::interval, if_not_exists => true) AS j) x WHERE j > 0;',
              schedule_interval, format('%I.%I', hypertable_schema, hypertable_name), config->>'drop_after')
FROM timescaledb_information.jobs WHERE proc_name = 'policy_retention' AND config ? 'drop_after';
SQL
echo "Policies saved: $(wc -l < "backups/$NAME.jobs.sql") (backups/$NAME.jobs.sql)"
ls -lh "backups/$NAME.dump"
echo "Restore with: ./restore-db.sh backups/$NAME.dump"

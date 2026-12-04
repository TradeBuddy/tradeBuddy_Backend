#!/usr/bin/env bash
# Full TradeBuddy backup (Postgres database + whole project folder).
# Run on the server BEFORE inserting data:
#
#   bash scripts/server-backup.sh                 # saves to ~/backups
#   bash scripts/server-backup.sh /mnt/backups    # custom location
#
# Output: <root>/tradebuddy_<timestamp>/
#   db.dump           - pg_dump custom format (restore with scripts/server-restore.sh)
#   project.tar.gz    - project folder incl. .env and storage/ (no node_modules/dist)
#   git-commit.txt    - commit + uncommitted changes at backup time
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_NAME="$(basename "$PROJECT_DIR")"
BACKUP_ROOT="${1:-$HOME/backups}"
DEST="$BACKUP_ROOT/tradebuddy_$(date +%Y-%m-%d_%H-%M-%S)"

# DATABASE_URL: from the environment, else from the project's .env
if [ -z "${DATABASE_URL:-}" ] && [ -f "$PROJECT_DIR/.env" ]; then
  DATABASE_URL="$(grep -E '^DATABASE_URL=' "$PROJECT_DIR/.env" | tail -1 | cut -d= -f2- | sed -E "s/^[\"']//; s/[\"']\$//")"
fi
[ -n "${DATABASE_URL:-}" ] || { echo "ERROR: DATABASE_URL not set (env or .env)"; exit 1; }
# pg_dump rejects Prisma's ?schema= parameter, so drop it (keeps sslmode etc.)
PG_URL="$(printf '%s' "$DATABASE_URL" | sed -E 's/([?&])schema=[^&]*&?/\1/; s/[?&]$//')"

command -v pg_dump >/dev/null || { echo "ERROR: pg_dump not found. Install: sudo apt install postgresql-client"; exit 1; }

# The backup contains .env secrets and all user data: keep it private.
umask 077
mkdir -p "$DEST"
echo "Backing up to $DEST"

echo "[1/3] Dumping database..."
pg_dump --format=custom --no-owner --no-privileges --file "$DEST/db.dump" "$PG_URL"
pg_restore --list "$DEST/db.dump" > /dev/null   # fails if the dump is unreadable
echo "      tables: $(pg_restore --list "$DEST/db.dump" | grep -c ' TABLE DATA ')"

echo "[2/3] Archiving project files..."
tar -czf "$DEST/project.tar.gz" -C "$(dirname "$PROJECT_DIR")" \
  --exclude="$PROJECT_NAME/node_modules" \
  --exclude="$PROJECT_NAME/dist" \
  "$PROJECT_NAME"

echo "[3/3] Recording git state..."
{
  git -C "$PROJECT_DIR" log -1 --format='%H %ci %s' 2>/dev/null || echo "not a git repo"
  echo "--- uncommitted changes ---"
  git -C "$PROJECT_DIR" status --short 2>/dev/null || true
} > "$DEST/git-commit.txt"

echo
ls -lh "$DEST"
echo "Backup complete: $DEST"

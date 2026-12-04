#!/usr/bin/env bash
# Restore the database from a backup made by scripts/server-backup.sh.
# WARNING: replaces the current database contents with the backup.
#
#   bash scripts/server-restore.sh ~/backups/tradebuddy_2026-11-21_10-00-00
#
# Project files are not touched; to restore them too:
#   tar -xzf <backup>/project.tar.gz -C /some/folder
set -euo pipefail

BACKUP="${1:?Usage: server-restore.sh <backup folder or db.dump>}"
[ -d "$BACKUP" ] && BACKUP="$BACKUP/db.dump"
[ -f "$BACKUP" ] || { echo "ERROR: $BACKUP not found"; exit 1; }

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -z "${DATABASE_URL:-}" ] && [ -f "$PROJECT_DIR/.env" ]; then
  DATABASE_URL="$(grep -E '^DATABASE_URL=' "$PROJECT_DIR/.env" | tail -1 | cut -d= -f2- | sed -E "s/^[\"']//; s/[\"']\$//")"
fi
[ -n "${DATABASE_URL:-}" ] || { echo "ERROR: DATABASE_URL not set (env or .env)"; exit 1; }
PG_URL="$(printf '%s' "$DATABASE_URL" | sed -E 's/([?&])schema=[^&]*&?/\1/; s/[?&]$//')"

echo "This will OVERWRITE database '$(printf '%s' "$PG_URL" | sed -E 's#.*/([^/?]+).*#\1#')' with $BACKUP"
read -r -p "Type 'restore' to continue: " answer
[ "$answer" = "restore" ] || { echo "Cancelled."; exit 1; }

echo "Stop the app first (e.g. pm2 stop all) so nothing writes during the restore."
pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction -d "$PG_URL" "$BACKUP"
echo "Database restored from $BACKUP"

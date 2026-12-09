#!/bin/sh
# Restore drill (P13c, docs/ops/runbook.md §Yedek tatbikatı). Restores a backup taken by pg-backup.sh into a
# temporary database next to the live one, checks it, and drops it. The live database is not touched. Monthly:
#   30 4 1 * * /opt/flexa/infra/backup/restore-check.sh >> /var/backups/flexa/restore-check.log 2>&1
# Usage: restore-check.sh [dump file]   (default: the newest BACKUP_DIR/flexa-*.dump)
# Checks (node dist/cli.js verify-restore): migrations, forced row-level security on every tenant table, nothing
# visible to the application without a tenant, and every tenant key opens with FLEXA_MASTER_KEY. Exit 1 on failure.
set -eu

cd "$(dirname "$0")/../.."
ENV_FILE=.env.production
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE in $(pwd)" >&2; exit 1; }
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
BACKUP_DIR=$(setting BACKUP_DIR); BACKUP_DIR=${BACKUP_DIR:-/var/backups/flexa}
DUMP=${1:-$(ls -1t "$BACKUP_DIR"/flexa-*.dump 2>/dev/null | head -n 1)}
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "no backup found in $BACKUP_DIR" >&2; exit 1; }
DB=flexa_restore_check
DC="docker compose -f docker-compose.prod.yml --env-file $ENV_FILE"

cleanup() { $DC exec -T postgres dropdb -U postgres --if-exists "$DB" > /dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

START=$(date +%s)
echo "$(date -u +%FT%TZ) restoring $DUMP into $DB"
$DC exec -T postgres createdb -U postgres -O flexa_owner "$DB"
$DC exec -T postgres pg_restore -U postgres -d "$DB" --exit-on-error < "$DUMP"
echo "$(date -u +%FT%TZ) restored in $(( $(date +%s) - START )) s"

# Values reach the container through the environment, not the command line (not visible in the process list).
VERIFY_DATABASE_URL="postgres://postgres:$(setting POSTGRES_PASSWORD)@postgres:5432/$DB"
FLEXA_MASTER_KEY=$(setting FLEXA_MASTER_KEY)
FLEXA_MASTER_KEY_PREVIOUS=$(setting FLEXA_MASTER_KEY_PREVIOUS)
export VERIFY_DATABASE_URL FLEXA_MASTER_KEY FLEXA_MASTER_KEY_PREVIOUS
$DC run --rm --no-deps -e VERIFY_DATABASE_URL -e FLEXA_MASTER_KEY -e FLEXA_MASTER_KEY_PREVIOUS migrate \
  node node_modules/@flexa/db/dist/cli.js verify-restore
echo "$(date -u +%FT%TZ) restore drill passed in $(( $(date +%s) - START )) s"

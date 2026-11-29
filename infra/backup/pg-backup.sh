#!/bin/sh
# Daily backup of the production stack (docs/ops/deploy.md §8). Run from cron on the server:
#   15 3 * * * /opt/flexa/infra/backup/pg-backup.sh >> /var/log/flexa-backup.log 2>&1
# Writes BACKUP_DIR/flexa-<UTC time>.dump (pg_dump custom format, whole database incl. grants) and, with
# --with-files, BACKUP_DIR/files-<UTC time>.tar.gz (the attachment volume). Removes files older than
# BACKUP_KEEP_DAYS. Copy BACKUP_DIR off the server (Hetzner Storage Box, another provider): a backup on the
# same disk does not survive the loss of the server.
set -eu

cd "$(dirname "$0")/../.."
ENV_FILE=.env.production
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE in $(pwd)" >&2; exit 1; }

# Read single values without sourcing the file (MAIL_FROM and others contain shell characters).
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
BACKUP_DIR=$(setting BACKUP_DIR); BACKUP_DIR=${BACKUP_DIR:-/var/backups/flexa}
KEEP_DAYS=$(setting BACKUP_KEEP_DAYS); KEEP_DAYS=${KEEP_DAYS:-14}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DC="docker compose -f docker-compose.prod.yml --env-file $ENV_FILE"

umask 077
mkdir -p "$BACKUP_DIR"

DUMP="$BACKUP_DIR/flexa-$STAMP.dump"
$DC exec -T postgres pg_dump -U postgres -d flexa --format=custom --create > "$DUMP.partial"
mv "$DUMP.partial" "$DUMP"
# A dump that pg_restore cannot list is not a backup.
$DC exec -T postgres pg_restore --list < "$DUMP" > /dev/null
echo "$(date -u +%FT%TZ) database: $DUMP ($(du -h "$DUMP" | cut -f1))"

if [ "${1:-}" = "--with-files" ]; then
  FILES="$BACKUP_DIR/files-$STAMP.tar.gz"
  docker run --rm -v flexa_s3data:/data:ro alpine:3.22 tar -czf - -C /data . > "$FILES.partial"
  mv "$FILES.partial" "$FILES"
  echo "$(date -u +%FT%TZ) files: $FILES ($(du -h "$FILES" | cut -f1))"
fi

find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'flexa-*.dump' -o -name 'files-*.tar.gz' \) -mtime +"$KEEP_DAYS" -delete

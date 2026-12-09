#!/bin/sh
# Base backup of the payment database, for point-in-time recovery together
# with the WAL archive (archive-wal.sh).
#
#   BACKUP_DIR        where base backups go: $BACKUP_DIR/base/<UTC timestamp>/
#   WAL_ARCHIVE_DIR   the archive archive-wal.sh writes to (for the cleanup)
#   RETENTION_DAYS    base backups older than this are removed (default 14)
#   MIN_BACKUPS       ...but never fewer than this many are kept (default 2)
#   PGHOST/PGPORT/PGUSER/PGPASSWORD   a role with REPLICATION, and a pg_hba
#                     line allowing it to connect for replication
#
# Steps: pg_basebackup in plain format with a SHA-256 manifest, pg_verifybackup
# against that manifest, tar+gzip, checksum, then retention. WAL older than the
# oldest base backup that is kept is removed from the archive, since nothing
# can be restored from it any more.
#
# Prints the backup directory on success. Any failure exits non-zero and
# leaves no half-written backup behind.
set -eu

: "${BACKUP_DIR:?BACKUP_DIR must be set}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
MIN_BACKUPS="${MIN_BACKUPS:-2}"
WAL_ARCHIVE_DIR="${WAL_ARCHIVE_DIR:-}"

log() { echo "backup: $*" >&2; }

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="$BACKUP_DIR/base"
partial="$base/.$stamp.partial"
target="$base/$stamp"
mkdir -p "$base"
trap 'rm -rf "$partial"' EXIT

log "pg_basebackup into $partial"
pg_basebackup \
  --pgdata="$partial/data" \
  --format=plain \
  --wal-method=stream \
  --checkpoint=fast \
  --label="payment-rail-$stamp" \
  --manifest-checksums=SHA256 \
  --no-password

log "verifying against the backup manifest"
pg_verifybackup --quiet "$partial/data"

start_wal="$(sed -n 's/^START WAL LOCATION: .* (file \([0-9A-F]*\))$/\1/p' "$partial/data/backup_label")"
if [ -z "$start_wal" ]; then
  log "could not read the start WAL file from backup_label"
  exit 1
fi

tar -C "$partial/data" -czf "$partial/base.tar.gz" .
cp "$partial/data/backup_manifest" "$partial/backup_manifest"
rm -rf "$partial/data"
(cd "$partial" && sha256sum base.tar.gz > base.tar.gz.sha256)

server_version="$(psql -X -At -c 'SHOW server_version' 2>/dev/null || echo unknown)"
cat > "$partial/backup.info" <<EOF
label=payment-rail-$stamp
finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
start_wal=$start_wal
server_version=$server_version
size_bytes=$(wc -c < "$partial/base.tar.gz" | tr -d ' ')
EOF

mv "$partial" "$target"
trap - EXIT
log "base backup $target (start WAL $start_wal)"

# --- retention -----------------------------------------------------------------
# Newest first; keep at least MIN_BACKUPS, then everything younger than RETENTION_DAYS.
kept=0
oldest_kept=""
for dir in $(ls -1d "$base"/2* 2>/dev/null | sort -r); do
  kept=$((kept + 1))
  if [ "$kept" -gt "$MIN_BACKUPS" ] && [ -n "$(find "$dir" -maxdepth 0 -mtime +"$RETENTION_DAYS")" ]; then
    log "removing expired base backup $dir"
    rm -rf "$dir"
    continue
  fi
  oldest_kept="$dir"
done

if [ -n "$WAL_ARCHIVE_DIR" ] && [ -n "$oldest_kept" ] && [ -d "$WAL_ARCHIVE_DIR" ]; then
  keep_from="$(sed -n 's/^start_wal=//p' "$oldest_kept/backup.info")"
  if [ -n "$keep_from" ]; then
    log "removing archived WAL older than $keep_from"
    pg_archivecleanup -x .gz "$WAL_ARCHIVE_DIR" "$keep_from"
  fi
fi

echo "$target"

#!/bin/sh
# Restore check: proves a base backup plus the WAL archive gives a working
# database, without touching the real one.
#
#   restore-check.sh [backup dir]     default: the newest under $BACKUP_DIR/base
#
#   BACKUP_DIR, WAL_ARCHIVE_DIR       as for backup.sh
#   RESTORE_PORT                      port of the throwaway server (default 55499)
#   RESTORE_TIMEOUT                   seconds to wait for recovery (default 600)
#   EXPECT_MIGRATIONS                 minimum rows in schema_migrations
#   EXPECT_SQL                        a query that must return exactly "t"
#   KEEP_RESTORE=1                    leave the restored cluster in place
#
# Runs as a non-root user with the Postgres server binaries (e.g. the
# postgres image as user postgres). The backup is unpacked into a temporary
# directory, every archived WAL segment is replayed, the server is promoted,
# and then:
#   - the tarball checksum matches the one written at backup time;
#   - the server leaves recovery;
#   - schema_migrations has at least EXPECT_MIGRATIONS rows;
#   - EXPECT_SQL holds;
# and row counts per table are printed. Exits non-zero on any failure.
set -eu

: "${WAL_ARCHIVE_DIR:?WAL_ARCHIVE_DIR must be set}"
PORT="${RESTORE_PORT:-55499}"
TIMEOUT="${RESTORE_TIMEOUT:-600}"
USER_NAME="${RESTORE_USER:-postgres}"

log() { echo "restore-check: $*" >&2; }
fail() { log "FAILED: $*"; exit 1; }

backup="${1:-}"
if [ -z "$backup" ]; then
  : "${BACKUP_DIR:?BACKUP_DIR or a backup directory argument is required}"
  backup="$(ls -1d "$BACKUP_DIR"/base/2* 2>/dev/null | sort | tail -n 1)"
fi
[ -n "$backup" ] && [ -f "$backup/base.tar.gz" ] || fail "no base backup found"
log "checking $backup"

(cd "$backup" && sha256sum -c base.tar.gz.sha256 >/dev/null) || fail "checksum of base.tar.gz does not match"

work="$(mktemp -d /tmp/restore-check.XXXXXX)"
data="$work/data"
stop() {
  pg_ctl -D "$data" -m fast -w stop >/dev/null 2>&1 || true
  if [ "${KEEP_RESTORE:-0}" != "1" ]; then rm -rf "$work"; else log "kept $work"; fi
}
trap stop EXIT

mkdir -m 700 "$data"
tar -xzf "$backup/base.tar.gz" -C "$data"

# Local socket only, trust: this cluster lives for a minute and nobody else reaches it.
echo "local all all trust" > "$data/pg_hba.conf"
cat >> "$data/postgresql.auto.conf" <<EOF
# --- restore-check ---
restore_command = 'gunzip -c "$WAL_ARCHIVE_DIR/%f.gz" > "%p"'
recovery_target_action = 'promote'
archive_mode = off
listen_addresses = ''
port = $PORT
unix_socket_directories = '$work'
EOF
touch "$data/recovery.signal"

started="$(date +%s)"
pg_ctl -D "$data" -l "$work/server.log" -w -t "$TIMEOUT" start >/dev/null || {
  tail -n 30 "$work/server.log" >&2
  fail "the restored server did not start"
}

q() { psql -X -At -h "$work" -p "$PORT" -U "$USER_NAME" -d "${RESTORE_DB:-payment_db}" -c "$1"; }

while [ "$(psql -X -At -h "$work" -p "$PORT" -U "$USER_NAME" -d postgres -c 'SELECT pg_is_in_recovery()')" != "f" ]; do
  if [ $(( $(date +%s) - started )) -gt "$TIMEOUT" ]; then
    tail -n 30 "$work/server.log" >&2
    fail "still in recovery after ${TIMEOUT}s"
  fi
  sleep 1
done
log "recovered and promoted in $(( $(date +%s) - started ))s"
grep -E "redo done|last completed transaction" "$work/server.log" >&2 || true

if [ -n "${EXPECT_MIGRATIONS:-}" ]; then
  applied="$(q 'SELECT count(*) FROM schema_migrations')" || fail "schema_migrations is not readable"
  [ "$applied" -ge "$EXPECT_MIGRATIONS" ] || fail "$applied migration(s) applied, expected at least $EXPECT_MIGRATIONS"
  log "schema_migrations: $applied"
fi

log "rows per table:"
for table in $(q "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1"); do
  echo "  $table $(q "SELECT count(*) FROM \"$table\"")" >&2
done

if [ -n "${EXPECT_SQL:-}" ]; then
  answer="$(q "$EXPECT_SQL")" || fail "EXPECT_SQL did not run"
  [ "$answer" = "t" ] || fail "EXPECT_SQL returned '$answer': $EXPECT_SQL"
  log "EXPECT_SQL holds"
fi

newest_wal="$(ls -1t "$WAL_ARCHIVE_DIR" | grep -v '^\.' | head -n 1)"
log "newest archived WAL: $newest_wal"
log "OK"

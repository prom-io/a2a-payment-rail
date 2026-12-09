#!/usr/bin/env bash
# End-to-end drill of backup.sh, archive-wal.sh and restore-check.sh with
# throwaway containers. Used by CI (job "backup restore drill") and runnable
# locally with docker:
#
#   npm run build && bash scripts/db/backup-drill.sh
#
#   1. a source Postgres with WAL archiving through archive-wal.sh;
#   2. the schema from the real migrations, and a first escrow row;
#   3. backup.sh takes and verifies a base backup;
#   4. a second row is written after the backup and its WAL archived;
#   5. restore-check.sh restores into a fresh container and must find both
#      rows: the second one only exists in the WAL archive, so this proves
#      point-in-time replay, not just the base backup.
set -euo pipefail

IMAGE="${DRILL_IMAGE:-postgres:16-alpine}"
PORT="${DRILL_PORT:-55498}"
ID="drill-$$"
SRC="pg-$ID"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

cleanup() {
  docker rm -f "$SRC" "restore-$ID" >/dev/null 2>&1 || true
  docker volume rm "wal-$ID" "backups-$ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker volume create "wal-$ID" >/dev/null
docker volume create "backups-$ID" >/dev/null

echo "--- source database with WAL archiving"
docker run -d --name "$SRC" \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=payment_db \
  -p "127.0.0.1:$PORT:5432" \
  -v "$ROOT/scripts/db:/scripts/db:ro" \
  -v "wal-$ID:/wal-archive" \
  -v "backups-$ID:/backups" \
  "$IMAGE" \
  -c wal_level=replica -c archive_mode=on -c archive_timeout=5 \
  -c "archive_command=/scripts/db/archive-wal.sh %p %f /wal-archive" >/dev/null
docker exec "$SRC" sh -c 'chown postgres /wal-archive /backups'
for _ in $(seq 1 60); do
  docker exec "$SRC" pg_isready -U postgres -d payment_db >/dev/null 2>&1 && break
  sleep 1
done
sleep 2

psql_src() { docker exec -i "$SRC" psql -X -v ON_ERROR_STOP=1 -At -U postgres -d payment_db -c "$1"; }

echo "--- schema from the migrations"
if [ -f "$ROOT/dist/common/database/data-source.js" ]; then
  (cd "$ROOT" && DATABASE_HOST=127.0.0.1 DATABASE_PORT="$PORT" DATABASE_USER=postgres \
    DATABASE_PASSWORD=postgres DATABASE_NAME=payment_db \
    npx --no-install typeorm -d dist/common/database/data-source.js migration:run > /tmp/drill-migrate.log 2>&1) \
    || { cat /tmp/drill-migrate.log; exit 1; }
  migrations="$(psql_src 'SELECT count(*) FROM schema_migrations')"
else
  echo "dist/ not built; using a stand-in table"
  psql_src 'CREATE TABLE escrow_sessions ("agentA" varchar, "agentB" varchar, "depositAmount" numeric, "budgetLimit" numeric, ttl int)'
  migrations=""
fi

insert() {
  psql_src "INSERT INTO escrow_sessions (\"agentA\", \"agentB\", \"depositAmount\", \"budgetLimit\", ttl) VALUES ('$1', '0xpayee', 1, 1, 3600)"
}
insert 0xbefore-backup

echo "--- base backup"
docker exec -u postgres -e BACKUP_DIR=/backups -e WAL_ARCHIVE_DIR=/wal-archive "$SRC" \
  sh /scripts/db/backup.sh

echo "--- write after the backup, then archive its WAL"
insert 0xafter-backup
segment="$(psql_src 'SELECT pg_walfile_name(pg_switch_wal())')"
for _ in $(seq 1 60); do
  archived="$(psql_src 'SELECT coalesce(last_archived_wal, '"''"') FROM pg_stat_archiver')"
  [[ "$archived" > "$segment" || "$archived" == "$segment" ]] && break
  sleep 1
done
echo "segment $segment archived (last archived: $archived)"

echo "--- restore into a fresh server"
docker run --rm --name "restore-$ID" -u postgres \
  -v "$ROOT/scripts/db:/scripts/db:ro" \
  -v "wal-$ID:/wal-archive:ro" \
  -v "backups-$ID:/backups:ro" \
  -e BACKUP_DIR=/backups -e WAL_ARCHIVE_DIR=/wal-archive \
  -e EXPECT_MIGRATIONS="$migrations" \
  -e EXPECT_SQL="SELECT count(*) = 2 FROM escrow_sessions WHERE \"agentA\" IN ('0xbefore-backup', '0xafter-backup')" \
  --entrypoint sh "$IMAGE" /scripts/db/restore-check.sh

echo "drill OK"

#!/bin/sh
# WAL archiving for a self-hosted Postgres.
#
#   archive_mode    = on
#   archive_command = '/scripts/db/archive-wal.sh %p %f /wal-archive'
#   archive_timeout = 60        # bounds the RPO on a quiet database
#
# Copies one WAL segment (or a .history / .backup file) into the archive,
# gzip-compressed, atomically: written to a temporary name, flushed, renamed.
# Postgres retries a failed archive_command forever and recycles nothing until
# it succeeds, so this script must only return 0 when the file is safely there.
#
# Archiving the same file twice (a retry after a crash) is fine when the
# content is identical; a different file under an existing name is refused,
# because it means two clusters write into one archive.
set -eu

if [ "$#" -lt 2 ]; then
  echo "usage: archive-wal.sh <path %p> <name %f> [archive dir]" >&2
  exit 2
fi
src="$1"
name="$2"
dir="${3:-${WAL_ARCHIVE_DIR:-/var/lib/postgresql/wal-archive}}"

mkdir -p "$dir"
dest="$dir/$name.gz"

if [ -f "$dest" ]; then
  if gzip -n -c "$src" | cmp -s - "$dest"; then
    exit 0
  fi
  echo "archive-wal: $dest exists with different content; refusing to overwrite" >&2
  exit 1
fi

tmp="$dir/.$name.gz.tmp.$$"
trap 'rm -f "$tmp"' EXIT
gzip -n -c "$src" > "$tmp"
# Make the bytes durable before the rename makes them visible.
sync "$tmp" 2>/dev/null || sync
mv "$tmp" "$dest"
trap - EXIT

#!/usr/bin/env bash
# Puts a Solio backup back into an EMPTY database, to read it or to rebuild after a loss.
#   BACKUP_PASSPHRASE_FILE=... tools/ops/restore.sh <solio-....dump.enc> <connection string>
#
# The target must already have the migrations applied (supabase/migrations, in order) and nothing else:
# this loads the data only. It refuses a database that already holds guests, so it cannot be pointed
# at the live one by mistake.
set -euo pipefail
: "${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE}"
FILE="${1:?which backup file}"; DB="${2:?connection string of the empty database}"
N="$(psql -X -At "$DB" -c 'select (select count(*) from public.profiles) + (select count(*) from public.parties) + (select count(*) from public.positions) + (select count(*) from public.events)')"
[ "$N" = 0 ] || { echo "restore: that database already holds people or data ($N rows). Refusing."; exit 1; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
umask 077
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$BACKUP_PASSPHRASE_FILE" -in "$FILE" | tar -C "$TMP" -xf -
# The sign-in accounts first: every profile points at one.
pg_restore --data-only --no-owner --single-transaction --dbname="$DB" "$TMP/accounts.dump"
# Loading an account makes it a blank guest profile; the backup holds the real ones. The migrations also
# put in the land data and default settings; the backup's copy replaces those too.
psql -X -q -v ON_ERROR_STOP=1 "$DB" -c 'truncate public.profiles, private.road_segments, private.edge_segments, private.places, private.geo, private.settings cascade' 2>/dev/null
pg_restore --data-only --no-owner --single-transaction --dbname="$DB" "$TMP/solio.dump"
echo "restore: $(psql -X -At "$DB" -c "select (select count(*) from public.parties) || ' parties, ' || (select count(*) from public.positions) || ' positions, ' || (select count(*) from public.events) || ' history lines'")"

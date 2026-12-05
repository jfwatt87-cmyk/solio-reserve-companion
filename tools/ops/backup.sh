#!/usr/bin/env bash
# Nightly backup of the Solio database to a folder of our own (the free Supabase plan keeps none).
#
#   SOLIO_DB_URL_FILE        file holding the Postgres connection string (Supabase: Project settings > Database)
#   BACKUP_PASSPHRASE_FILE   file holding the passphrase the backup is encrypted with
#   BACKUP_DIR               where the backups go
#   BACKUP_KEEP_DAYS         how many days to keep (default 30)
#
# Both files stay OUTSIDE any synced or shared folder (for example ~/.config/solio/), mode 600.
# The backup holds guests' names, phone numbers and movements, so it is always encrypted: there is no plain mode.
#
# Each run writes solio-YYYYMMDD-HHMMSS.dump.enc and checks it can be decrypted and read back before
# deleting anything older. Exit 0 = a good backup exists for today.
#
# To read one back:   tools/ops/restore.sh <file.dump.enc> <connection string of an EMPTY database>
set -euo pipefail
: "${SOLIO_DB_URL_FILE:?set SOLIO_DB_URL_FILE}" "${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE}" "${BACKUP_DIR:?set BACKUP_DIR}"
KEEP="${BACKUP_KEEP_DAYS:-30}"
[ -s "$BACKUP_PASSPHRASE_FILE" ] || { echo "backup: the passphrase file is empty"; exit 1; }
mkdir -p "$BACKUP_DIR"
OUT="$BACKUP_DIR/solio-$(date -u +%Y%m%d-%H%M%S).dump.enc"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
umask 077

# Three dumps in one file:
#   solio.dump     the data of our own schemas. Data-only, because then pg_dump puts the tables in an order
#                  that restores cleanly (profiles before what points at them).
#   accounts.dump  the sign-in accounts (Supabase's auth.users): every guest and member of staff hangs off one.
#   schema.dump    the tables and functions as they were, for reference. A restore uses the migrations instead.
mkdir "$TMP/b"
DB="$(cat "$SOLIO_DB_URL_FILE")"
# (pg_dump warns that reports point at other reports. It restores fine: one table loads in one go, and the
#  rehearsal in test_backup.sh includes such a pair. The warning is dropped so a nightly job stays quiet.)
pg_dump "$DB" --format=custom --no-owner --no-privileges --data-only --schema=public --schema=private --file="$TMP/b/solio.dump" 2> >(grep -v -e 'circular foreign-key' -e 'detail: reports' -e 'hint: ' >&2)
pg_dump "$DB" --format=custom --no-owner --no-privileges --data-only --table=auth.users --file="$TMP/b/accounts.dump"
pg_dump "$DB" --format=custom --no-owner --no-privileges --schema-only --schema=public --schema=private --file="$TMP/b/schema.dump"
tar -C "$TMP/b" -cf "$TMP/solio.tar" solio.dump accounts.dump schema.dump
openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$BACKUP_PASSPHRASE_FILE" -in "$TMP/solio.tar" -out "$OUT.part"

# Proof it can be read back, before it counts as a backup.
mkdir "$TMP/c"
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$BACKUP_PASSPHRASE_FILE" -in "$OUT.part" | tar -C "$TMP/c" -xf -
pg_restore --list "$TMP/c/accounts.dump" | grep -q 'TABLE DATA auth users' || { echo "backup: the sign-in accounts are missing from the dump"; rm -f "$OUT.part"; exit 1; }
TABLES="$(pg_restore --list "$TMP/c/solio.dump" | grep -c 'TABLE DATA')"
[ "$TABLES" -ge 10 ] || { echo "backup: only $TABLES tables in the dump, refusing to call it a backup"; rm -f "$OUT.part"; exit 1; }
mv "$OUT.part" "$OUT"

# Only now drop the old ones, and never the last one standing.
find "$BACKUP_DIR" -name 'solio-*.dump.enc' -mtime "+$KEEP" ! -newer "$OUT" ! -samefile "$OUT" -delete
date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUP_DIR/solio.last-success"
echo "backup: $(basename "$OUT"), $(du -h "$OUT" | cut -f1 | tr -d ' '), $TABLES tables, $(find "$BACKUP_DIR" -name 'solio-*.dump.enc' | wc -l | tr -d ' ') kept"

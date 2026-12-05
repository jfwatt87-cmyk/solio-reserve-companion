#!/usr/bin/env bash
# Rehearses the backup and the restore on this computer: a throwaway database with some data in it is
# backed up, restored into a second empty database, and the two are compared.   npm run test:ops
# Local only. It has NOT been rehearsed against a real Supabase project: do that once before relying on it.
set -euo pipefail
cd "$(dirname "$0")/../.."
PORT=54330
OUT="$(KEEP=1 DB_TEST_PORT=$PORT bash tools/db/test.sh)"
PGDIR="$(echo "$OUT" | sed -n 's/.*stop: pg_ctl -D \(.*\) stop)$/\1/p')"
[ -n "$PGDIR" ] || { echo "$OUT"; echo "could not start the test database"; exit 1; }
W="$(mktemp -d)"
trap 'pg_ctl -D "$PGDIR" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$W" "$(dirname "$PGDIR")"' EXIT
URL="postgresql://postgres@127.0.0.1:$PORT"
q() { psql -X -At "$URL/$1" -c "$2"; }

# Some data: two guests and a ranger, a party, positions, a report, history, a changed setting.
psql -X -q -v ON_ERROR_STOP=1 "$URL/postgres" >/dev/null <<'SQL'
insert into auth.users (id, email, raw_user_meta_data) values
  ('a0000000-0000-0000-0000-000000000001', 'g1@test', '{"display_name":"Guest One"}'),
  ('a0000000-0000-0000-0000-000000000002', 'g2@test', '{"display_name":"Guest Two"}'),
  ('a0000000-0000-0000-0000-000000000003', 'r@test',  '{"display_name":"Ranger"}');
update public.profiles set role = 'ranger' where id = 'a0000000-0000-0000-0000-000000000003';
insert into public.parties (id, user_id, name, phone, terms_at) values ('a0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'Guest One', '+254 700 000 001', now());
insert into public.consent_events (user_id, action, policy_version) values ('a0000000-0000-0000-0000-000000000001', 'grant', 'test');
insert into public.positions (user_id, lat, lng, recorded_at, kmh) select 'a0000000-0000-0000-0000-000000000001', -0.2 + i * 0.0001, 36.92, now() - make_interval(secs => 500 - i), 30 from generate_series(1, 400) i;
insert into public.reports (id, type, lat, lng, reporter_id, created_at) values ('b0000000-0000-0000-0000-000000000001', 'tree', -0.2, 36.92, 'a0000000-0000-0000-0000-000000000001', now());
insert into public.reports (id, type, lat, lng, reporter_id, joined_to, created_at) values ('b0000000-0000-0000-0000-000000000002', 'tree', -0.2, 36.92, 'a0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', now());
insert into public.events (kind, ref, at, who, body) values ('report', 'b0000000-0000-0000-0000-000000000001', now(), 'Guest One', 'Reported: fallen tree');
update private.settings set value = '35' where key = 'speedLimit';
SQL
FACTS="select (select count(*) from auth.users) || ' accounts, ' || (select string_agg(role::text, ',' order by id) from public.profiles) || ', ' || (select count(*) from public.parties) || ' party, ' ||
  (select count(*) || ' positions ' || md5(string_agg(lat::text || recorded_at::text, '' order by id)) from public.positions) || ', ' || (select count(*) from public.reports) || ' reports, ' ||
  (select count(*) from public.events) || ' events, limit ' || (select value from private.settings where key = 'speedLimit') || ', ' || (select count(*) from private.road_segments) || ' road segments, consent ' ||
  (select tracking_consent from public.profiles where id = 'a0000000-0000-0000-0000-000000000001')"
BEFORE="$(q postgres "$FACTS")"

echo "$URL/postgres" > "$W/url"; echo "a test passphrase, not a real one" > "$W/pass"; echo "the wrong one" > "$W/wrong"
export SOLIO_DB_URL_FILE="$W/url" BACKUP_PASSPHRASE_FILE="$W/pass" BACKUP_DIR="$W/backups"
bash tools/ops/backup.sh >/dev/null
FILE="$(ls "$W"/backups/solio-*.dump.enc)"
[ -s "$W/backups/solio.last-success" ]
! grep -q "Guest One" "$FILE" || { echo "FAILED: the backup is readable without the passphrase"; exit 1; }
echo "  ok  backup: written, encrypted, and proved readable before it counts"

# A second, empty database with the migrations applied, as a new project would be.
q postgres "create database restored" >/dev/null
for f in supabase/tests/local_shim.sql supabase/migrations/*.sql; do PGOPTIONS="-c client_min_messages=error" psql -X -q -v ON_ERROR_STOP=1 "$URL/restored" -f "$f" >/dev/null; done
if BACKUP_PASSPHRASE_FILE="$W/wrong" bash tools/ops/restore.sh "$FILE" "$URL/restored" >/dev/null 2>&1; then echo "FAILED: restored with the wrong passphrase"; exit 1; fi
[ "$(q restored 'select count(*) from public.parties')" = 0 ] || { echo "FAILED: a failed restore left data behind"; exit 1; }
bash tools/ops/restore.sh "$FILE" "$URL/restored" >/dev/null
AFTER="$(q restored "$FACTS")"
[ "$BEFORE" = "$AFTER" ] || { echo "FAILED: restored data differs"; echo " before: $BEFORE"; echo " after:  $AFTER"; exit 1; }
echo "  ok  restore into an empty database gives back the same data: $AFTER"
if bash tools/ops/restore.sh "$FILE" "$URL/restored" >/dev/null 2>&1; then echo "FAILED: restored over a database that holds data"; exit 1; fi
if bash tools/ops/restore.sh "$FILE" "$URL/postgres" >/dev/null 2>&1; then echo "FAILED: restored over the live database"; exit 1; fi
echo "  ok  restore refuses the wrong passphrase and any database that already holds data"

# Old backups go, but only after a new good one; the newest always stays.
touch -t 202601010000 "$W/backups/solio-20260101-000000.dump.enc"
BACKUP_KEEP_DAYS=30 bash tools/ops/backup.sh >/dev/null
[ ! -e "$W/backups/solio-20260101-000000.dump.enc" ] && [ "$(ls "$W"/backups/solio-*.dump.enc | wc -l | tr -d ' ')" -ge 1 ]
echo "  ok  backups older than the keep period are deleted only after a new good one"

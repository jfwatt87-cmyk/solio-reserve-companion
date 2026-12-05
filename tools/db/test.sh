#!/usr/bin/env bash
# Proves the database layer on this computer: starts a throwaway Postgres, applies every migration in
# order as a new Supabase project would, runs supabase/tests/*_test.sql, and removes it all again.
#   npm run test:db        exit 0 = all pass
# Needs only the Postgres command-line tools (initdb, pg_ctl, psql). No Docker, no PostGIS, nothing online.
#   KEEP=1 npm run test:db   leaves the database running and prints how to connect (for the backup test and for poking about)
set -euo pipefail
cd "$(dirname "$0")/../.."
DIR="$(mktemp -d)"
PORT="${DB_TEST_PORT:-54329}"
export PGHOST=127.0.0.1 PGPORT="$PORT" PGUSER=postgres PGDATABASE=postgres
stop() { pg_ctl -D "$DIR/pg" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"; }
[ "${KEEP:-}" = 1 ] || trap stop EXIT

initdb -D "$DIR/pg" -U postgres --auth=trust -E UTF8 >/dev/null
pg_ctl -D "$DIR/pg" -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l "$DIR/log" -w start >/dev/null
run() { PGOPTIONS="-c client_min_messages=error" psql -X -q -v ON_ERROR_STOP=1 -f "$1" >/dev/null; }

run supabase/tests/local_shim.sql
for m in supabase/migrations/*.sql; do run "$m" || { echo "FAILED applying $m"; exit 1; }; done
echo "  ok  $(ls supabase/migrations/*.sql | wc -l | tr -d ' ') migrations apply to an empty project"
for t in supabase/tests/*_test.sql; do
  psql -X -q -v ON_ERROR_STOP=1 -f "$t" 2>&1 | sed -n 's/^psql:.*NOTICE:  //p; /ERROR/,$p'
  [ "${PIPESTATUS[0]}" = 0 ] || { echo "FAILED in $t"; exit 1; }
done
[ "${KEEP:-}" = 1 ] && echo "left running: psql -h 127.0.0.1 -p $PORT -U postgres postgres   (stop: pg_ctl -D $DIR/pg stop)" || true

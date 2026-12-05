# The Phase 2 database

The real back end for guest details, road reports, help alerts, the 40 km/h and off-road checks, and the
movement audit trail. It is the proof of concept's server (`tools/poc/server.ts`) rewritten inside the database.
**Nothing here has been applied to a real Supabase project yet.** It is proved on this computer only.

## What is here

| File | What it is |
|---|---|
| `migrations/20260701…` (two files) | The July tracking and roles schema. Edited on 4 Dec 2026 to drop PostGIS (it had never been run). |
| `migrations/20261204120000_role_wall.sql` | The view-only wall screen as its own role. |
| `migrations/20261204121000_phase2_core.sql` | Tables, the rules, the timers. Read its header first. |
| `migrations/20261204122000_geo_seed.sql` | Roads, the reserve edge and places as rows. **Generated**: `npm run db:geo`. |
| `tests/phase2_test.sql` | The proof. `npm run test:db`. |
| `tests/local_shim.sql` | Stands in for what Supabase provides, for local tests only. |
| `../tools/ops/health-worker/` | The outside check: keeps a free project awake, watches its size and the timer. |
| `../tools/ops/backup.sh`, `restore.sh` | Nightly encrypted backup to our own folder, and putting one back. |

## How the app talks to it

Four functions and nothing else. Every Phase 2 table has row-level security on, no policies and no grants,
so the app cannot read or write a table directly.

- `signup(jsonb)`: the guest details form (after an anonymous Supabase sign-in).
- `op(jsonb)`: every action, shaped as in the proof of concept: `{id, at, type, …}`. The `id` is made on the
  phone, so an action sent twice over a bad signal is applied once.
- `state()`: everything this person's role may see, in one answer, in the proof of concept's shape.
- `track(uuid)` for staff, and `trail(uuid, from_ms, to_ms)` for managers only (each look is written in the history).
- `export_movements(reason, from_ms, to_ms, who[])`: managers only, for an investigation. The reason is required and written in the history.
- `health()`: needs no sign-in; for the outside check.

A refusal is a Postgres error whose message is a short code: `not-allowed`, `view-only`, `muted`, `wrong-state`…

## Test it

    npm run test:db     # throwaway Postgres: applies every migration, runs the tests, removes it. About 10 s
    npm run test:ops    # the health check's judgement, and a backup restored and compared

Needs the Postgres command-line tools (`brew install postgresql@18`). No Docker, no PostGIS, nothing online.

## Before it can go live

1. Create the Supabase project (free plan, D194) in Solio's name. Switch on **pg_cron**: without it
   escalation never runs. The health check says so if it is missing.
2. Apply the migrations in order. Check `select public.health()` shows 1,707 road segments and a recent tick.
3. Make the staff accounts and set their role in `public.profiles` (a manager can do this; the first manager is set by hand).
4. Deploy the health check to Solio's Cloudflare account with an alert address.
5. Schedule `tools/ops/backup.sh` nightly, and **rehearse a restore against a real project once**: it has only
   been rehearsed locally, and Supabase's own `auth.users` table has more in it than the local stand-in.
6. Point the app at it: the proof-of-concept pages already speak this shape (`/api/op` becomes `rpc('op')`).

## Known limits

- **No push or WhatsApp.** Messages go to `public.notices`, which the app reads while open. A sender is a later piece.
- **"No staff phone reachable"** means no staff app spoke to the database in the last 45 seconds. With push it must come from delivery receipts.
- **The timer runs once a minute**, so a timed step can fire up to a minute late. The first ring is instant.
- **Road section ids change if the road data is rebuilt.** After `npm run db:geo`, open reports must be re-pinned.
- **Clients poll `state()`.** At 30 vehicles that is fine for the database; watch the free plan's data-transfer allowance, and slow guest phones to one call every 15 to 30 seconds.
- **Rangers can still read positions directly** (a July policy), so "movements are for managers only" holds for the audit function, not yet for the table.

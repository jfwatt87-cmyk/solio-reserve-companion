-- =============================================================================
-- Solio Reserve — Phase 2 core: guest details, road reports, help alerts, rule
-- checks, the movement audit trail, and the timers that chase them.
--
-- Spec: Solio Vault/Specs/Phase 2 — Guest Reports & Help Alerts — Spec & Plan.md
-- Proven first as the local proof of concept (tools/poc/server.ts); this is the
-- same behaviour inside the database. Decisions D186–D194.
--
-- How clients reach it: ONLY through four functions.
--     public.signup(jsonb)   the guest details form
--     public.op(jsonb)       every action, with the phone's own id so one sent twice is applied once
--     public.state()         what this person's role may see, in one answer
--     public.trail / track   movements (trail: managers only, each look written down)
--   Every Phase 2 table has row-level security ON and NO policies, and no grants to
--   app users: a table that is not reachable cannot leak. The functions check the
--   caller's role (from public.profiles, never from anything the phone sends).
--
-- No PostGIS: roads, the reserve edge and named places are plain rows (loaded by
-- 20261204122000_geo_seed.sql) measured with ordinary arithmetic on a flat grid.
--
-- NOT in here: sending push or WhatsApp. Messages are written to public.notices
-- (an outbox the app reads while open); a sender is a later piece.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists last_seen timestamptz;

-- One row per guest vehicle: the details form, or an entry made at the desk (user_id null).
create table public.parties (
  id          uuid primary key,                       -- the guest's own id for app guests
  user_id     uuid unique references public.profiles (id) on delete set null,
  name        text not null,
  phone       text,
  people      integer not null default 1 check (people between 1 and 30),
  vehicle_reg text,
  stay        text not null default 'day' check (stay in ('day', 'lodge')),
  lodge       text,
  terms_at    timestamptz,
  created_at  timestamptz not null default now(),
  left_at     timestamptz,
  muted       boolean not null default false,          -- road reports switched off; help alerts still work
  by_hand     boolean not null default false,
  purged_at   timestamptz                              -- name and number deleted; the form is asked for again if they come back
);

-- Every action a phone sends carries its own id: sent twice over a bad signal, applied once.
create table private.ops (
  id      text primary key,
  user_id uuid not null,
  at      timestamptz not null default now()
);

create table public.reports (
  id              uuid primary key,
  type            text not null check (type in ('tree', 'flood', 'mud', 'other')),
  note            text,
  lat             double precision not null check (lat between -90 and 90),
  lng             double precision not null check (lng between -180 and 180),
  acc             real,
  reporter_id     uuid not null references public.profiles (id) on delete cascade,
  joined_to       uuid references public.reports (id) on delete set null,
  state           text not null default 'reported' check (state in ('reported', 'seen', 'warned', 'verified', 'cleared', 'dismissed')),
  effect          text check (effect in ('road', 'area', 'care')),
  radius_m        integer,
  edge_ids        integer[] not null default '{}',     -- road sections it blocks
  seen_by         uuid references public.profiles (id) on delete set null,
  seen_at         timestamptz,
  verified_by     uuid references public.profiles (id) on delete set null,
  verified_at     timestamptz,
  last_recheck_at timestamptz,
  closed_at       timestamptz,
  created_at      timestamptz not null,                -- when it happened on the phone
  received_at     timestamptz not null default now(),  -- when it reached us
  aged            jsonb not null default '{}'          -- which reminders have already gone out
);
create index reports_open_idx on public.reports (state) where state in ('reported', 'seen', 'warned', 'verified');
create index reports_reporter_idx on public.reports (reporter_id);

create table public.report_gone (
  report_id uuid not null references public.reports (id) on delete cascade,
  user_id   uuid not null references public.profiles (id) on delete cascade,
  primary key (report_id, user_id)
);

-- The July "alerts" table was never used; help alerts need more (owner, hand-over, practice, steps).
drop table if exists public.alerts;
create table public.help_alerts (
  id           uuid primary key,
  kind         text not null check (kind in ('stuck', 'broken', 'lost', 'hurt')),
  note         text,
  lat          double precision,
  lng          double precision,
  acc          real,
  pos_at       timestamptz,
  raiser_id    uuid references public.profiles (id) on delete set null,
  party        text not null,
  phone        text,
  state        text not null default 'sent' check (state in ('sent', 'acked', 'onway', 'resolved')),
  owner_id     uuid references public.profiles (id) on delete set null,
  logged_by    uuid references public.profiles (id) on delete set null,
  practice     boolean not null default false,
  created_at   timestamptz not null,
  received_at  timestamptz not null default now(),
  esc_from     timestamptz not null default now(),     -- the escalation clock starts here (again after a release)
  acked_at     timestamptz,
  onway_at     timestamptz,
  resolved_at  timestamptz,
  resolve_note text,
  guest_note   text,
  steps        jsonb not null default '{}'             -- which escalation steps have already fired
);
create index help_alerts_open_idx on public.help_alerts (state) where state <> 'resolved';

-- The history: append-only. Also the record of who looked at whose movements.
create table public.events (
  id   bigint generated always as identity primary key,
  kind text not null check (kind in ('report', 'alert', 'guest', 'flag', 'audit')),
  ref  text not null,
  at   timestamptz not null,
  who  text not null,
  body text not null
);
create index events_ref_idx on public.events (kind, ref, id);

-- Messages to staff. Read by the app while it is open; the outbox for push and WhatsApp later.
create table public.notices (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  level   text not null check (level in ('alarm', 'nudge', 'info')),
  body    text not null,
  ref     text,
  sent_at timestamptz                                  -- set by the sender once it exists
);
create index notices_user_idx on public.notices (user_id, id desc);

create table public.flags (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  kind        text not null check (kind in ('speed', 'offroad')),
  start_at    timestamptz not null,
  end_at      timestamptz not null,
  peak        real not null,
  lat         double precision not null,
  lng         double precision not null,
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_at timestamptz,
  outcome     text
);

-- A stretch of driving that is breaking a rule right now, per guest and rule.
create table private.rule_runs (
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind    text not null,
  since   timestamptz not null,
  last    timestamptz not null,
  peak    real not null,
  flag_id bigint,
  primary key (user_id, kind)
);

create table private.settings (key text primary key, value text not null);
insert into private.settings (key, value) values ('phone', ''), ('speedLimit', '40'), ('lastResort', '');

-- positions: speed and distance from the road, worked out as each one arrives
alter table public.positions add column if not exists kmh real;
alter table public.positions add column if not exists off_m real;
-- Positions now arrive through public.op, which skips a bad one instead of refusing the whole batch
-- a phone saved up with no signal. The July per-row trigger and the direct insert are retired.
drop trigger if exists positions_validate on public.positions;
drop policy if exists "positions_insert_own_with_consent" on public.positions;
revoke insert, update, delete on public.positions from authenticated;

-- The land, as plain rows. Filled by the generated geo seed migration.
create table private.geo (
  one        boolean primary key default true check (one),
  origin_lat double precision not null default -0.2,
  origin_lng double precision not null default 36.92,
  m_lat      double precision not null default 110574,
  m_lng      double precision not null default 111319.3,
  buffer_m   integer not null default 150
);
insert into private.geo default values;
create table private.road_segments (
  edge_id integer not null, seq integer not null,
  x1 double precision not null, y1 double precision not null, x2 double precision not null, y2 double precision not null,
  primary key (edge_id, seq)
);
create table private.edge_segments (
  poly integer not null, ring integer not null, seq integer not null,   -- ring 0 is the fence, above 0 a hole
  x1 double precision not null, y1 double precision not null, x2 double precision not null, y2 double precision not null,
  primary key (poly, ring, seq)
);
create table private.places (id text primary key, name text not null, lat double precision not null, lng double precision not null);

alter table public.parties     enable row level security;
alter table public.reports     enable row level security;
alter table public.report_gone enable row level security;
alter table public.help_alerts enable row level security;
alter table public.events      enable row level security;
alter table public.notices     enable row level security;
alter table public.flags       enable row level security;
revoke all on public.parties, public.reports, public.report_gone, public.help_alerts, public.events, public.notices, public.flags from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Small helpers
-- ---------------------------------------------------------------------------
create function private.ms(t timestamptz) returns bigint language sql immutable
  as $$ select (extract(epoch from t) * 1000)::bigint $$;
create function private.setting(k text, fallback text) returns text language sql stable set search_path = ''
  as $$ select coalesce((select value from private.settings where key = k), fallback) $$;
create function private.name_of(uid uuid) returns text language sql stable set search_path = ''
  as $$ select coalesce((select name from public.parties where user_id = uid), (select display_name from public.profiles where id = uid), 'Unknown') $$;
create function private.staff(roles public.user_role[]) returns uuid[] language sql stable set search_path = ''
  as $$ select coalesce(array_agg(id), '{}') from public.profiles where role = any (roles) $$;
create function private.event(kind text, ref text, at timestamptz, who text, body text) returns void language sql set search_path = ''
  as $$ insert into public.events (kind, ref, at, who, body) values (kind, ref, at, who, body) $$;
create function private.notify(uids uuid[], level text, body text, ref text) returns void language sql set search_path = ''
  as $$ insert into public.notices (user_id, level, body, ref) select distinct x, level, body, ref from unnest(uids) x where x is not null $$;
create function private.report_label(t text) returns text language sql immutable
  as $$ select case t when 'tree' then 'Fallen tree' when 'flood' then 'Flood water' when 'mud' then 'Muddy terrain' else 'Something else' end $$;
create function private.help_label(k text) returns text language sql immutable
  as $$ select case k when 'stuck' then 'Stuck' when 'broken' then 'Broken down' when 'lost' then 'Lost' else 'Someone is hurt' end $$;
create function private.effect_label(e text) returns text language sql immutable
  as $$ select case e when 'road' then 'road blocked' when 'area' then 'area blocked' else 'take care' end $$;

-- ---------------------------------------------------------------------------
-- 3. Measuring on the land
-- ---------------------------------------------------------------------------
create function private.xy(lat double precision, lng double precision, out x double precision, out y double precision)
language sql stable set search_path = ''
  as $$ select (lng - g.origin_lng) * g.m_lng, (lat - g.origin_lat) * g.m_lat from private.geo g $$;

-- Metres from a point to a straight piece of road or fence.
create function private.seg_dist(px double precision, py double precision, x1 double precision, y1 double precision, x2 double precision, y2 double precision)
returns double precision language sql immutable
  as $$
  select sqrt(power(px - (x1 + t * (x2 - x1)), 2) + power(py - (y1 + t * (y2 - y1)), 2))
  from (select case when (x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1) = 0 then 0
                    else greatest(0, least(1, ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / ((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1)))) end as t) s
  $$;

create function private.dist_m(lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision)
returns double precision language sql stable set search_path = ''
  as $$ select sqrt(power((lat2 - lat1) * g.m_lat, 2) + power((lng2 - lng1) * g.m_lng, 2)) from private.geo g $$;

-- The nearest road section and how far off it the point is.
create function private.road_gap(lat double precision, lng double precision, out edge_id integer, out gap_m double precision)
language sql stable set search_path = ''
  as $$
  select s.edge_id, private.seg_dist(p.x, p.y, s.x1, s.y1, s.x2, s.y2)
  from private.road_segments s, private.xy(lat, lng) p
  order by 2 limit 1
  $$;

-- Any road that enters the circle at all: nothing may cut through a blocked area.
create function private.edges_in_circle(lat double precision, lng double precision, radius_m double precision)
returns integer[] language sql stable set search_path = ''
  as $$
  select coalesce(array_agg(distinct s.edge_id order by s.edge_id), '{}')
  from private.road_segments s, private.xy(lat, lng) p
  where private.seg_dist(p.x, p.y, s.x1, s.y1, s.x2, s.y2) <= radius_m
  $$;

create function private.effect_edges(effect text, lat double precision, lng double precision, radius_m integer)
returns integer[] language sql stable set search_path = ''
  as $$
  select case effect
    when 'area' then private.edges_in_circle(lat, lng, radius_m)
    when 'road' then coalesce((select array[g.edge_id] from private.road_gap(lat, lng) g where g.gap_m < 300), '{}')
    else '{}'::integer[] end
  $$;

-- Inside the fence, or within the grace band outside it (gates sit on the line).
create function private.in_reserve(lat double precision, lng double precision)
returns boolean language sql stable set search_path = ''
  as $$
  with p as (select * from private.xy(lat, lng)),
  hits as (
    select s.poly, s.ring,
           count(*) filter (where (s.y1 > p.y) <> (s.y2 > p.y)
                              and p.x < (s.x2 - s.x1) * (p.y - s.y1) / nullif(s.y2 - s.y1, 0) + s.x1) % 2 = 1 as inside
    from private.edge_segments s, p group by s.poly, s.ring
  )
  select exists (select 1 from hits o where o.ring = 0 and o.inside
                 and not exists (select 1 from hits h where h.poly = o.poly and h.ring > 0 and h.inside))
      or exists (select 1 from private.edge_segments s, p, private.geo g
                 where s.ring = 0 and private.seg_dist(p.x, p.y, s.x1, s.y1, s.x2, s.y2) <= g.buffer_m)
  $$;

create function private.near(p_lat double precision, p_lng double precision)
returns text language sql stable set search_path = ''
  as $$ select coalesce((select pl.name from private.places pl order by private.dist_m(p_lat, p_lng, pl.lat, pl.lng) limit 1), 'the reserve') $$;

-- ---------------------------------------------------------------------------
-- 4. Escalation: runs in the database, so it fires with every phone asleep
-- ---------------------------------------------------------------------------
create function private.fire(aid uuid, key text, uids uuid[], level text, body text, logged text)
returns void language plpgsql set search_path = ''
as $$
begin
  -- one statement claims the step, so two timers can never both send it
  update public.help_alerts set steps = steps || jsonb_build_object(key, private.ms(clock_timestamp()))
   where id = aid and not (steps ? key);
  if found then
    perform private.notify(uids, level, body, aid::text);
    perform private.event('alert', aid::text, clock_timestamp(), 'Automatic', logged);
  end if;
end $$;

create function private.escalate(aid uuid)
returns void language plpgsql set search_path = ''
as $$
declare
  a public.help_alerts;
  what text; owner_name text; owner_seen timestamptz;
  m double precision; k integer;
  managers uuid[] := private.staff(array['manager']::public.user_role[]);
  everyone uuid[] := private.staff(array['ranger', 'guide', 'manager']::public.user_role[]);
  last_resort text := private.setting('lastResort', '');
begin
  select * into a from public.help_alerts where id = aid;
  if not found or a.practice or a.state = 'resolved' then return; end if;
  what := a.party || ': ' || lower(private.help_label(a.kind));

  if a.state = 'sent' then
    m := extract(epoch from clock_timestamp() - a.esc_from) / 60;
    perform private.fire(aid, 's0', everyone, 'alarm', 'HELP ALERT · ' || what, 'Sent to every staff phone on duty');
    if a.kind = 'hurt' then
      perform private.fire(aid, 's5', managers, 'alarm', 'HELP ALERT · ' || what || ' · sent to managers at once', 'Someone is hurt: sent to every manager at once');
    elsif not exists (select 1 from public.profiles where role in ('ranger', 'guide', 'manager') and last_seen > clock_timestamp() - interval '45 seconds') then
      -- shortcut: "reachable" means the app spoke to us in the last 45 s. With push it must come from delivery receipts.
      perform private.fire(aid, 's5', managers, 'alarm', 'HELP ALERT · ' || what || ' · no staff phone was reachable', 'No staff phone received it, so it went straight to every manager');
    end if;
    if m >= 2 then perform private.fire(aid, 's2', everyone, 'alarm', 'HELP ALERT, 2 min, nobody has taken it · ' || what, '2 min: sent to every staff phone again'); end if;
    if m >= 5 then perform private.fire(aid, 's5', managers, 'alarm', 'HELP ALERT, 5 min, nobody has taken it · ' || what, '5 min: sent to every manager, on duty or not'); end if;
    if m >= 10 then perform private.fire(aid, 's10', managers, 'alarm', 'HELP ALERT, 10 min, nobody has taken it · ' || what || ' · last resort: ' || last_resort, '10 min: sent to the last resort (' || last_resort || ')'); end if;
    k := 15;
    while k <= m loop
      perform private.fire(aid, 'r' || k, managers, 'alarm', 'HELP ALERT, ' || k || ' min, still nobody · ' || what, k || ' min: repeated to the managers and the last resort');
      k := k + 15;
    end loop;
  else
    select private.name_of(p.id), p.last_seen into owner_name, owner_seen from public.profiles p where p.id = a.owner_id;
    owner_name := coalesce(owner_name, 'the owner');
    if a.state = 'acked' then
      m := extract(epoch from clock_timestamp() - a.acked_at) / 60;
      if m >= 10 then perform private.fire(aid, 'a10', array[a.owner_id], 'nudge', a.party || ': 10 min since you took it. On the way, hand over, or resolve?', '10 min with no “help on the way”: ' || owner_name || ' reminded'); end if;
      if m >= 20 then perform private.fire(aid, 'a20', managers, 'alarm', a.party || ': taken by ' || owner_name || ' 20 min ago, nothing since', '20 min with no “help on the way”: sent to the managers, naming ' || owner_name); end if;
    else
      m := extract(epoch from clock_timestamp() - a.onway_at) / 60;
      if m >= 60 then perform private.fire(aid, 'o60', array[a.owner_id], 'nudge', a.party || ': help has been on the way for an hour. Resolved?', '60 min on the way: ' || owner_name || ' reminded'); end if;
      if m >= 90 then perform private.fire(aid, 'o90', managers, 'alarm', a.party || ': on the way for 90 min with ' || owner_name || ', still open', '90 min on the way: sent to the managers'); end if;
    end if;
    if owner_seen is not null and owner_seen < clock_timestamp() - interval '15 minutes' then
      perform private.fire(aid, 'silent', managers, 'alarm', owner_name || '''s phone has been silent for 15 min with ' || a.party || '''s alert open', owner_name || '''s phone silent for 15 min: managers told');
    end if;
  end if;
end $$;

-- A report nobody deals with is chased, never removed.
create function private.age_reports()
returns void language plpgsql set search_path = ''
as $$
declare
  r public.reports; what text; key text; uids uuid[]; body text; logged text;
  managers uuid[] := private.staff(array['manager']::public.user_role[]);
  everyone uuid[] := private.staff(array['ranger', 'guide', 'manager']::public.user_role[]);
begin
  for r in select * from public.reports where joined_to is null and state in ('reported', 'seen', 'verified') loop
    what := private.report_label(r.type) || ' near ' || private.near(r.lat, r.lng);
    for key, uids, body, logged in
      select v.key, v.uids, v.body, v.logged from (values
        ('g15', everyone, 'Report waiting 15 min: ' || what, '15 min unseen: repeated to every staff phone',
           r.state = 'reported' and r.received_at <= clock_timestamp() - interval '15 minutes'),
        ('g45', managers, 'Report waiting 45 min, nobody has looked: ' || what, '45 min unseen: sent to the managers',
           r.state = 'reported' and r.received_at <= clock_timestamp() - interval '45 minutes'),
        ('n120', array[r.seen_by], 'You marked this seen 2 hours ago: ' || what || '. Verify, warn guests, or mark not relevant', '2 hours seen and not verified: back to who marked it seen',
           r.state = 'seen' and r.seen_at <= clock_timestamp() - interval '2 hours'),
        ('d7', managers, 'Blocked for 7 days with no re-check: ' || what, '7 days with no re-check: flagged to the managers. Not removed',
           r.state = 'verified' and coalesce(r.last_recheck_at, r.verified_at) <= clock_timestamp() - interval '7 days')
      ) v (key, uids, body, logged, due) where v.due
    loop
      update public.reports set aged = aged || jsonb_build_object(key, private.ms(clock_timestamp())) where id = r.id and not (aged ? key);
      if found then
        perform private.notify(uids, 'nudge', body, r.id::text);
        perform private.event('report', r.id::text, clock_timestamp(), 'Automatic', logged);
      end if;
    end loop;
  end loop;
end $$;

-- The timer. Once a minute from pg_cron; safe to run more often or twice at once.
create function private.tick()
returns void language plpgsql security definer set search_path = ''
as $$
declare aid uuid; g public.parties;
begin
  for aid in select id from public.help_alerts where state <> 'resolved' and not practice loop
    perform private.escalate(aid);
  end loop;
  perform private.age_reports();
  -- A party nobody marks as left still leaves: a day after we last heard from a day visitor, a week for a
  -- lodge guest. "Left" is dated from when we last heard, so the 14 days below run from then. Never while
  -- they have a help alert open. (The two periods are Mettux's choice, for Solio to confirm.)
  for g in
    update public.parties p set left_at = s.seen
      from (select q.id, greatest(q.created_at, coalesce((select max(recorded_at) from public.positions where user_id = q.user_id), q.created_at),
                                  coalesce((select last_seen from public.profiles where id = q.user_id), q.created_at)) as seen
              from public.parties q where q.left_at is null) s
     where s.id = p.id and s.seen < clock_timestamp() - case when p.stay = 'lodge' then interval '7 days' else interval '24 hours' end
       and not exists (select 1 from public.help_alerts a where a.raiser_id = p.user_id and a.state <> 'resolved')
    returning p.*
  loop
    perform private.event('guest', g.id::text, clock_timestamp(), 'Automatic', g.name || ' marked as left: nothing heard for ' || case when g.stay = 'lodge' then 'a week' else 'a day' end);
  end loop;

  -- Names and numbers go 14 days after the party leaves, to match the movement trail (D197). The name is
  -- taken out everywhere it was copied: the history, their help alerts, their profile.
  for g in select * from public.parties where left_at < clock_timestamp() - interval '14 days' and purged_at is null loop
    if length(g.name) >= 2 then
      update public.events set who = case when who = g.name then 'A guest' else who end, body = replace(body, g.name, 'a guest')
       where who = g.name or position(g.name in body) > 0;   -- by name, whenever: another guest of the same name loses theirs early, which errs the safe way
    end if;
    update public.help_alerts set party = 'A guest', phone = null where raiser_id = g.user_id or (raiser_id is null and party = g.name);
    update public.profiles set display_name = null where id = g.user_id;
    update public.parties set name = 'Left the reserve', phone = null, vehicle_reg = null, lodge = null, purged_at = clock_timestamp() where id = g.id;
  end loop;
  -- Reports, help alerts, rule flags and the history are kept 12 months (spec section 8; for Solio to confirm).
  delete from public.reports where coalesce(closed_at, created_at) < clock_timestamp() - interval '12 months' and state in ('cleared', 'dismissed');
  delete from public.help_alerts where resolved_at < clock_timestamp() - interval '12 months';
  delete from public.flags where end_at < clock_timestamp() - interval '12 months';
  delete from public.events where at < clock_timestamp() - interval '12 months';
  -- Movements are kept for two weeks, for security, then deleted (D192).
  delete from public.positions where recorded_at < clock_timestamp() - interval '14 days';
  -- Housekeeping that keeps the database small: old op ids and read messages.
  delete from private.ops where at < clock_timestamp() - interval '30 days';
  delete from public.notices where at < clock_timestamp() - interval '14 days';   -- they carry guests' names
  insert into private.settings (key, value) values ('lastTick', private.ms(clock_timestamp())::text)
    on conflict (key) do update set value = excluded.value;
end $$;

-- ---------------------------------------------------------------------------
-- 5. Positions and the two rule checks (40 km/h; stay on the roads)
-- ---------------------------------------------------------------------------
-- One spike never raises a flag: the rule has to stay broken for `hold` of consecutive positions.
create function private.rule_check(uid uuid, who text, rule text, breaking boolean, val real, at_ timestamptz,
                                   lat double precision, lng double precision, hold interval, speed_limit integer)
returns void language plpgsql set search_path = ''
as $$
declare run private.rule_runs; fid bigint;
begin
  select * into run from private.rule_runs where user_id = uid and kind = rule;
  if found and (not breaking or at_ - run.last > interval '30 seconds') then
    delete from private.rule_runs where user_id = uid and kind = rule;
    run := null;
  end if;
  if not breaking then return; end if;
  if run.user_id is null then
    insert into private.rule_runs (user_id, kind, since, last, peak) values (uid, rule, at_, at_, val) returning * into run;
  else
    update private.rule_runs set last = at_, peak = greatest(peak, val) where user_id = uid and kind = rule returning * into run;
  end if;
  if run.flag_id is not null then
    update public.flags set end_at = at_, peak = run.peak where id = run.flag_id;
  elsif at_ - run.since >= hold then
    insert into public.flags (user_id, kind, start_at, end_at, peak, lat, lng) values (uid, rule, run.since, at_, run.peak, lat, lng) returning id into fid;
    update private.rule_runs set flag_id = fid where user_id = uid and kind = rule;
    perform private.notify(private.staff(array['ranger', 'manager']::public.user_role[]), 'info',
      case rule when 'speed' then 'Speeding: ' || who || ', ' || round(run.peak) || ' km/h near ' || private.near(lat, lng) || ' (limit ' || speed_limit || ')'
                else 'Off the road: ' || who || ', ' || round(run.peak) || ' m from the nearest road near ' || private.near(lat, lng) end,
      'flag:' || fid);
  end if;
end $$;

create function private.take_positions(u public.profiles, who text, fixes jsonb)
returns jsonb language plpgsql set search_path = ''
as $$
declare
  fx jsonb; kept integer := 0; outside integer := 0; still integer := 0;
  at_ timestamptz; lat_ double precision; lng_ double precision; acc_ real; kmh_ real; off_ real; dt double precision; moved double precision;
  prev_at timestamptz; prev_lat double precision; prev_lng double precision;   -- the last position we were told about
  kept_at timestamptz; kept_lat double precision; kept_lng double precision;   -- the last one we stored
  is_staff boolean := u.role <> 'guest';
  speed_limit integer := private.setting('speedLimit', '40')::integer;
begin
  if jsonb_typeof(fixes) <> 'array' then return jsonb_build_object('kept', 0, 'outside', 0); end if;
  select recorded_at, lat, lng into prev_at, prev_lat, prev_lng from public.positions where user_id = u.id order by recorded_at desc limit 1;
  kept_at := prev_at; kept_lat := prev_lat; kept_lng := prev_lng;
  for fx in select value from jsonb_array_elements(fixes) with ordinality t (value, n)
            where jsonb_typeof(value -> 'at') = 'number' and jsonb_typeof(value -> 'lat') = 'number' and jsonb_typeof(value -> 'lng') = 'number'
            order by (value ->> 'at')::numeric limit 500 loop
    at_ := to_timestamp((fx ->> 'at')::numeric / 1000.0);
    lat_ := (fx ->> 'lat')::double precision; lng_ := (fx ->> 'lng')::double precision;
    acc_ := case when jsonb_typeof(fx -> 'acc') = 'number' then (fx ->> 'acc')::real else 999 end;
    continue when at_ > clock_timestamp() + interval '5 seconds' or at_ < clock_timestamp() - interval '14 days';
    continue when prev_at is not null and at_ <= prev_at;
    continue when abs(lat_) > 90 or abs(lng_) > 180;
    if not private.in_reserve(lat_, lng_) then outside := outside + 1; continue; end if;   -- tracking applies inside the reserve only

    dt := case when prev_at is null then 0 else extract(epoch from at_ - prev_at) end;
    moved := case when prev_at is null then null else private.dist_m(prev_lat, prev_lng, lat_, lng_) end;
    -- The phone's own speed reading when it gives one; otherwise worked out from the last position.
    kmh_ := case when jsonb_typeof(fx -> 'speed') = 'number' and (fx ->> 'speed')::real >= 0 then (fx ->> 'speed')::real * 3.6
                 when prev_at is not null and dt >= 1 and dt <= 30 then moved / dt * 3.6 end;
    off_ := case when is_staff then null else (select g.gap_m from private.road_gap(lat_, lng_) g) end;

    -- A parked vehicle is stored twice a minute, not every few seconds (it keeps the database small).
    if kept_at is null or private.dist_m(kept_lat, kept_lng, lat_, lng_) >= 10 or at_ - kept_at >= interval '30 seconds' then
      insert into public.positions (user_id, lat, lng, accuracy_m, recorded_at, kmh, off_m) values (u.id, lat_, lng_, acc_, at_, kmh_, off_);
      kept := kept + 1; kept_at := at_; kept_lat := lat_; kept_lng := lng_;
    else
      still := still + 1;
    end if;
    prev_at := at_; prev_lat := lat_; prev_lng := lng_;

    if not is_staff then   -- staff vehicles are shown, not checked
      perform private.rule_check(u.id, who, 'speed', acc_ <= 50 and kmh_ is not null and kmh_ > speed_limit, coalesce(kmh_, 0), at_, lat_, lng_, interval '10 seconds', speed_limit);
      perform private.rule_check(u.id, who, 'offroad', acc_ <= 50 and off_ is not null and off_ > 40 + acc_, coalesce(off_, 0), at_, lat_, lng_, interval '20 seconds', speed_limit);
    end if;
  end loop;
  if kept > 0 and not is_staff then
    update public.parties set left_at = null where user_id = u.id and left_at is not null and purged_at is null;
    if found then perform private.event('guest', u.id::text, clock_timestamp(), 'Automatic', who || ' is back on the reserve (they had been marked as left)'); end if;
  end if;
  return jsonb_build_object('kept', kept, 'outside', outside, 'still', still);
end $$;

-- ---------------------------------------------------------------------------
-- 6. The guest details form
-- ---------------------------------------------------------------------------
create function public.signup(p jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  u public.profiles;
  name_ text := left(btrim(coalesce(p ->> 'name', '')), 80);
  phone_ text := left(btrim(coalesce(p ->> 'phone', '')), 30);
  at_ timestamptz := least(coalesce(to_timestamp((p ->> 'at')::numeric / 1000.0), clock_timestamp()), clock_timestamp());
begin
  select * into u from public.profiles where id = uid;
  if not found then raise exception 'signed-out'; end if;
  if u.role <> 'guest' then raise exception 'not-allowed'; end if;
  if name_ = '' or phone_ = '' then raise exception 'missing'; end if;
  if (p -> 'terms') is distinct from 'true'::jsonb then raise exception 'terms'; end if;
  -- Sent twice after a bad signal: one party.
  insert into public.parties (id, user_id, name, phone, people, vehicle_reg, stay, lodge, terms_at, created_at)
  values (uid, uid, name_, phone_, greatest(1, least(30, coalesce((p ->> 'people')::integer, 1))), upper(left(btrim(coalesce(p ->> 'vehicleReg', '')), 20)),
          case when p ->> 'stay' = 'lodge' then 'lodge' else 'day' end, left(btrim(coalesce(p ->> 'lodge', '')), 60), at_, at_)
  on conflict (id) do update   -- back after their details were deleted: the form is filled in afresh
    set name = excluded.name, phone = excluded.phone, people = excluded.people, vehicle_reg = excluded.vehicle_reg, stay = excluded.stay,
        lodge = excluded.lodge, terms_at = excluded.terms_at, created_at = excluded.created_at, left_at = null, purged_at = null
    where public.parties.purged_at is not null;
  if found then
    update public.profiles set display_name = name_ where id = uid;
    insert into public.consent_events (user_id, action, policy_version) values (uid, 'grant', coalesce(p ->> 'termsVersion', 'draft-2026-12'));
    perform private.event('guest', uid::text, at_, name_, name_ || ' filled in the details form');
  end if;
  return jsonb_build_object('ok', true, 'id', uid);
end $$;

-- ---------------------------------------------------------------------------
-- 7. Every action
-- ---------------------------------------------------------------------------
create function public.op(p jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  u public.profiles; me public.parties; r public.reports; a public.help_alerts; g public.parties; other public.reports;
  opid text := left(coalesce(p ->> 'id', ''), 60);
  typ text := coalesce(p ->> 'type', '');
  now_ timestamptz := clock_timestamp();
  at_ timestamptz; who text; res jsonb := '{}'::jsonb;
  lat_ double precision; lng_ double precision; has_place boolean;
  note_ text := left(btrim(coalesce(p ->> 'note', '')), 280);
  effect_ text; radius_ integer; ids integer[]; id_ uuid; how text; to_ public.profiles; fid bigint; n integer; late text;
  can_act boolean;
begin
  select * into u from public.profiles where id = uid;
  if uid is null or not found then raise exception 'signed-out'; end if;
  if length(opid) < 8 then raise exception 'no-id'; end if;
  if exists (select 1 from private.ops where id = opid) then return jsonb_build_object('ok', true, 'dup', true); end if;
  insert into private.ops (id, user_id) values (opid, uid);
  update public.profiles set last_seen = now_ where id = uid;

  -- when it really happened on the phone, never in the future
  at_ := least(coalesce(to_timestamp((p ->> 'at')::numeric / 1000.0), now_), now_);
  who := private.name_of(uid);
  can_act := u.role in ('ranger', 'manager');
  has_place := coalesce(jsonb_typeof(p -> 'lat') = 'number' and jsonb_typeof(p -> 'lng') = 'number', false);
  if has_place then
    lat_ := (p ->> 'lat')::double precision; lng_ := (p ->> 'lng')::double precision;
    if abs(lat_) > 90 or abs(lng_) > 180 then raise exception 'bad-place'; end if;
  end if;
  how := case when p ->> 'how' = 'there' then 'was there' else 'told by ' || coalesce(nullif(left(btrim(coalesce(p ->> 'toldBy', '')), 60), ''), 'someone else') end;
  if u.role = 'guest' then
    select * into me from public.parties where user_id = uid;
    if not found or me.purged_at is not null then raise exception 'details-needed'; end if;   -- the form comes first
  end if;

  -- ----- anyone signed in ---------------------------------------------------
  if typ = 'pos' then
    -- A guest's positions are kept only while their consent stands. Withdrawing it (a consent_events
    -- 'withdraw') stops storing and checking at once. Staff are recorded as part of the job, not by consent.
    if u.role = 'guest' and not coalesce(u.tracking_consent, false) then
      return jsonb_build_object('ok', true, 'kept', 0, 'outside', 0, 'still', 0, 'noConsent', true);
    end if;
    return private.take_positions(u, who, p -> 'fixes') || '{"ok":true}';

  elsif typ = 'report.create' then
    if u.role = 'wall' then raise exception 'view-only'; end if;
    if me.muted then raise exception 'muted'; end if;
    if coalesce(p ->> 'kind', '') not in ('tree', 'flood', 'mud', 'other') then raise exception 'bad-type'; end if;
    if not has_place then raise exception 'bad-place'; end if;
    if not private.in_reserve(lat_, lng_) then raise exception 'outside'; end if;
    -- the same thing reported twice by one person is one report
    select * into r from public.reports x where x.reporter_id = uid and x.type = p ->> 'kind' and x.state in ('reported', 'seen', 'warned', 'verified')
       and private.dist_m(x.lat, x.lng, lat_, lng_) < 200 limit 1;
    if found then return jsonb_build_object('ok', true, 'id', r.id, 'joined', true); end if;
    select count(*) into n from public.reports x where x.reporter_id = uid and x.state in ('reported', 'seen', 'warned', 'verified');
    if n >= 5 then raise exception 'limit'; end if;
    -- and by two people, one report with a count
    select * into other from public.reports x where x.type = p ->> 'kind' and x.joined_to is null and x.state in ('reported', 'seen', 'warned', 'verified')
       and private.dist_m(x.lat, x.lng, lat_, lng_) < 200 order by x.created_at limit 1;
    id_ := coalesce(nullif(p ->> 'rid', '')::uuid, gen_random_uuid());
    insert into public.reports (id, type, note, lat, lng, acc, reporter_id, joined_to, state, created_at, received_at)
    values (id_, p ->> 'kind', note_, lat_, lng_, (p ->> 'acc')::real, uid, other.id, 'reported', at_, now_);
    if other.id is not null then
      perform private.event('report', other.id::text, at_, who, 'Also reported by another guest');
    else
      perform private.event('report', id_::text, at_, who, 'Reported: ' || lower(private.report_label(p ->> 'kind')) || ' near ' || private.near(lat_, lng_));
      perform private.notify(private.staff(array['ranger', 'guide', 'manager']::public.user_role[]), 'info',
        'New report: ' || lower(private.report_label(p ->> 'kind')) || ' near ' || private.near(lat_, lng_), id_::text);
    end if;
    return jsonb_build_object('ok', true, 'id', id_);

  elsif typ = 'report.gone' then
    select * into r from public.reports where id = (p ->> 'rid')::uuid;
    if not found then raise exception 'no-report'; end if;
    if r.state not in ('verified', 'warned') then raise exception 'not-published'; end if;
    insert into public.report_gone (report_id, user_id) values (r.id, uid) on conflict do nothing;
    if found then perform private.event('report', r.id::text, at_, who, 'Says it is gone now'); end if;
    return '{"ok":true}';

  elsif typ = 'alert.create' then
    if u.role = 'wall' then raise exception 'view-only'; end if;
    if coalesce(p ->> 'kind', '') not in ('stuck', 'broken', 'lost', 'hurt') then raise exception 'bad-kind'; end if;
    select * into a from public.help_alerts where raiser_id = uid and state <> 'resolved' limit 1;
    if found then
      perform private.event('alert', a.id::text, at_, who, 'Raised the alert again');
      return jsonb_build_object('ok', true, 'id', a.id, 'joined', true);
    end if;
    id_ := coalesce(nullif(p ->> 'aid', '')::uuid, gen_random_uuid());
    late := case when now_ - at_ > interval '1 minute' then ' (raised ' || round(extract(epoch from now_ - at_) / 60) || ' min before it could be sent)' else '' end;
    insert into public.help_alerts (id, kind, note, lat, lng, acc, pos_at, raiser_id, party, phone, state, created_at, received_at, esc_from)
    values (id_, p ->> 'kind', note_, lat_, lng_, (p ->> 'acc')::real, coalesce(to_timestamp((p ->> 'posAt')::numeric / 1000.0), at_), uid, who, coalesce(me.phone, ''), 'sent', at_, now_, now_);
    perform private.event('alert', id_::text, at_, who, 'Help alert: ' || lower(private.help_label(p ->> 'kind'))
      || case when has_place then ' near ' || private.near(lat_, lng_) else ', no position' end || late);
    perform private.escalate(id_);
    return jsonb_build_object('ok', true, 'id', id_);

  elsif typ = 'alert.note' then
    select * into a from public.help_alerts where id = (p ->> 'aid')::uuid;
    if not found then raise exception 'no-alert'; end if;
    if a.raiser_id is distinct from uid then raise exception 'not-yours'; end if;
    update public.help_alerts set guest_note = left(btrim(coalesce(p ->> 'text', '')), 200) where id = a.id;
    perform private.event('alert', a.id::text, at_, who, 'Guest says: “' || left(btrim(coalesce(p ->> 'text', '')), 200) || '”. The alert stays open until staff close it');
    perform private.notify(case when a.owner_id is not null then array[a.owner_id] else private.staff(array['ranger', 'guide', 'manager']::public.user_role[]) end,
      'nudge', a.party || ' says: “' || left(btrim(coalesce(p ->> 'text', '')), 200) || '”. Call them, then close the alert', a.id::text);
    return '{"ok":true}';
  end if;

  -- ----- staff who can act: rangers and managers. Guides and the wall screen only look. ----
  if not can_act then raise exception '%', case when u.role = 'wall' then 'view-only' else 'not-allowed' end; end if;

  if typ like 'report.%' and typ <> 'report.file' then
    select * into r from public.reports where id = (p ->> 'rid')::uuid;
    if not found then raise exception 'no-report'; end if;
  end if;
  if typ in ('report.verify', 'report.effect', 'report.file') then
    effect_ := p ->> 'effect';
    if effect_ is null or effect_ not in ('road', 'area', 'care') then raise exception 'bad-effect'; end if;
    radius_ := case when (p ->> 'radius') in ('500', '1000', '2000', '3000') then (p ->> 'radius')::integer else 1000 end;
  end if;
  if typ like 'alert.%' and typ not in ('alert.log', 'alert.practice') then
    select * into a from public.help_alerts where id = (p ->> 'aid')::uuid for update;
    if not found then raise exception 'no-alert'; end if;
  end if;

  if typ = 'report.seen' then
    if r.state = 'reported' then
      update public.reports set state = 'seen', seen_by = uid, seen_at = at_ where id = r.id;
      perform private.event('report', r.id::text, at_, who, 'Seen by staff');
    end if;

  elsif typ = 'report.warn' then
    if r.state not in ('reported', 'seen') then raise exception 'wrong-state'; end if;
    update public.reports set state = 'warned', effect = 'care', seen_by = coalesce(seen_by, uid), seen_at = coalesce(seen_at, at_) where id = r.id;
    perform private.event('report', r.id::text, at_, who, 'Guests warned while it is being checked');

  elsif typ in ('report.verify', 'report.effect') then
    if (typ = 'report.verify' and r.state not in ('reported', 'seen', 'warned')) or (typ = 'report.effect' and r.state <> 'verified') then raise exception 'wrong-state'; end if;
    if not has_place then lat_ := r.lat; lng_ := r.lng; end if;
    ids := private.effect_edges(effect_, lat_, lng_, radius_);
    if effect_ <> 'care' and cardinality(ids) = 0 then raise exception 'no-road-there'; end if;
    update public.reports set state = 'verified', effect = effect_, radius_m = case when effect_ = 'area' then radius_ end, edge_ids = ids, lat = lat_, lng = lng_,
           verified_by = uid, verified_at = coalesce(verified_at, at_), last_recheck_at = at_ where id = r.id;
    perform private.event('report', r.id::text, at_, who, case when typ = 'report.verify' then 'Verified (' || how || '): ' || private.effect_label(effect_) else 'Changed to ' || private.effect_label(effect_) end);
    res := jsonb_build_object('edgeIds', ids);

  elsif typ = 'report.file' then
    if coalesce(p ->> 'kind', '') not in ('tree', 'flood', 'mud', 'other') then raise exception 'bad-type'; end if;
    if not has_place then raise exception 'bad-place'; end if;
    ids := private.effect_edges(effect_, lat_, lng_, radius_);
    if effect_ <> 'care' and cardinality(ids) = 0 then raise exception 'no-road-there'; end if;
    id_ := coalesce(nullif(p ->> 'rid', '')::uuid, gen_random_uuid());
    insert into public.reports (id, type, note, lat, lng, reporter_id, state, effect, radius_m, edge_ids, seen_by, seen_at, verified_by, verified_at, last_recheck_at, created_at, received_at)
    values (id_, p ->> 'kind', note_, lat_, lng_, uid, 'verified', effect_, case when effect_ = 'area' then radius_ end, ids, uid, at_, uid, at_, at_, at_, now_);
    perform private.event('report', id_::text, at_, who, 'Filed and verified by staff (' || how || '): ' || lower(private.report_label(p ->> 'kind')) || ' near ' || private.near(lat_, lng_) || ', ' || private.effect_label(effect_));
    res := jsonb_build_object('id', id_);

  elsif typ = 'report.recheck' then
    if r.state <> 'verified' then raise exception 'wrong-state'; end if;
    update public.reports set last_recheck_at = at_, aged = '{}' where id = r.id;
    perform private.event('report', r.id::text, at_, who, 'Still there (' || how || ')');

  elsif typ in ('report.clear', 'report.dismiss') then
    if (typ = 'report.clear' and r.state not in ('verified', 'warned')) or (typ = 'report.dismiss' and r.state not in ('reported', 'seen', 'warned')) then raise exception 'wrong-state'; end if;
    update public.reports set state = case when typ = 'report.clear' then 'cleared' else 'dismissed' end, edge_ids = '{}', closed_at = at_ where id = r.id;
    perform private.event('report', r.id::text, at_, who, case when typ = 'report.clear' then 'Cleared (' || how || ')' else 'Marked not relevant' end);

  elsif typ = 'alert.ack' then
    if a.state = 'sent' then
      update public.help_alerts set state = 'acked', owner_id = uid, acked_at = at_, steps = '{}' where id = a.id;
      perform private.event('alert', a.id::text, at_, who, 'Taken by ' || who || case when now_ - at_ > interval '1 minute' then ' (tapped earlier with no signal)' else '' end);
      res := jsonb_build_object('owner', who);
    elsif a.state = 'acked' and a.owner_id is distinct from uid and at_ < a.acked_at then
      -- Two taps that arrive out of order: the one that really happened first keeps the alert (D-14 is open).
      update public.help_alerts set owner_id = uid, acked_at = at_ where id = a.id;
      perform private.event('alert', a.id::text, now_, 'Automatic', who || ' had tapped first (with no signal), so the alert moved from ' || private.name_of(a.owner_id) || ' to ' || who);
      perform private.notify(array[a.owner_id], 'nudge', who || ' had already taken ' || a.party || '''s alert. It is theirs now', a.id::text);
      res := jsonb_build_object('owner', who);
    else
      res := jsonb_build_object('owner', private.name_of(a.owner_id));
    end if;

  elsif typ in ('alert.onway', 'alert.resolve', 'alert.release', 'alert.assign') then
    if a.state = 'resolved' then raise exception 'wrong-state'; end if;
    if not (coalesce(a.owner_id = uid, false) or u.role = 'manager' or (a.practice and typ = 'alert.resolve')) then raise exception 'not-owner'; end if;
    if typ = 'alert.onway' then
      if a.state <> 'acked' then raise exception 'wrong-state'; end if;
      update public.help_alerts set state = 'onway', onway_at = at_, steps = '{}' where id = a.id;
      perform private.event('alert', a.id::text, at_, who, 'Help is on the way');
    elsif typ = 'alert.resolve' then
      update public.help_alerts set state = 'resolved', resolved_at = at_, resolve_note = note_, owner_id = coalesce(owner_id, uid) where id = a.id;
      perform private.event('alert', a.id::text, at_, who, 'Resolved: ' || coalesce(nullif(note_, ''), 'no note'));
    elsif typ = 'alert.release' then
      update public.help_alerts set state = 'sent', owner_id = null, acked_at = null, onway_at = null, esc_from = now_, steps = '{}' where id = a.id;
      perform private.event('alert', a.id::text, at_, who, 'Released by ' || who || ': it needs a new owner');
      perform private.escalate(a.id);
    else
      select * into to_ from public.profiles where id = (p ->> 'to')::uuid and role in ('ranger', 'manager');
      if not found then raise exception 'no-such-staff'; end if;
      update public.help_alerts set state = case when state = 'sent' then 'acked' else state end, owner_id = to_.id, acked_at = coalesce(acked_at, at_), steps = '{}' where id = a.id;
      perform private.event('alert', a.id::text, at_, who, 'Passed to ' || private.name_of(to_.id));
      perform private.notify(array[to_.id], 'alarm', who || ' has passed you ' || a.party || '''s help alert', a.id::text);
    end if;

  elsif typ = 'alert.log' then
    if coalesce(p ->> 'kind', '') not in ('stuck', 'broken', 'lost', 'hurt') then raise exception 'bad-kind'; end if;
    id_ := coalesce(nullif(p ->> 'aid', '')::uuid, gen_random_uuid());
    insert into public.help_alerts (id, kind, note, lat, lng, pos_at, party, phone, state, owner_id, logged_by, created_at, received_at, esc_from, acked_at)
    values (id_, p ->> 'kind', note_, lat_, lng_, at_, coalesce(nullif(left(btrim(coalesce(p ->> 'party', '')), 80), ''), 'Unknown party'), left(btrim(coalesce(p ->> 'phone', '')), 30), 'acked', uid, uid, at_, now_, now_, at_);
    perform private.event('alert', id_::text, at_, who, 'Logged by ' || who || ' from a phone call, radio or text message: ' || lower(private.help_label(p ->> 'kind')));
    perform private.notify(array(select x from unnest(private.staff(array['ranger', 'guide', 'manager']::public.user_role[])) x where x <> uid), 'info',
      who || ' is dealing with a help call from ' || coalesce(nullif(left(btrim(coalesce(p ->> 'party', '')), 80), ''), 'a guest'), id_::text);
    res := jsonb_build_object('id', id_);

  elsif typ = 'guest.add' then
    if btrim(coalesce(p ->> 'name', '')) = '' then raise exception 'name-needed'; end if;
    id_ := coalesce(nullif(p ->> 'uid', '')::uuid, gen_random_uuid());
    insert into public.parties (id, name, phone, people, vehicle_reg, stay, lodge, created_at, by_hand)
    values (id_, left(btrim(p ->> 'name'), 80), left(btrim(coalesce(p ->> 'phone', '')), 30), greatest(1, least(30, coalesce((p ->> 'people')::integer, 1))),
            upper(left(btrim(coalesce(p ->> 'vehicleReg', '')), 20)), case when p ->> 'stay' = 'lodge' then 'lodge' else 'day' end, left(btrim(coalesce(p ->> 'lodge', '')), 60), at_, true);
    perform private.event('guest', id_::text, at_, who, left(btrim(p ->> 'name'), 80) || ' entered by hand at the desk');
    res := jsonb_build_object('id', id_);

  elsif typ = 'guest.left' then
    select * into g from public.parties where id = (p ->> 'uid')::uuid;
    if not found then raise exception 'no-guest'; end if;
    update public.parties set left_at = at_ where id = g.id;
    perform private.event('guest', g.id::text, at_, who, g.name || ' marked as left');

  elsif typ = 'flag.review' then
    update public.flags set reviewed_by = uid, reviewed_at = at_, outcome = coalesce(nullif(left(btrim(coalesce(p ->> 'outcome', '')), 120), ''), 'Looked at')
     where id = (p ->> 'fid')::bigint returning id into fid;
    if fid is null then raise exception 'no-flag'; end if;
    perform private.event('flag', fid::text, at_, who, 'Rule flag reviewed: ' || coalesce(nullif(left(btrim(coalesce(p ->> 'outcome', '')), 120), ''), 'looked at'));

  -- ----- managers only -------------------------------------------------------
  elsif typ in ('guest.mute', 'alert.practice', 'settings.set') then
    if u.role <> 'manager' then raise exception 'managers-only'; end if;
    if typ = 'guest.mute' then
      select * into g from public.parties where id = (p ->> 'uid')::uuid;
      if not found then raise exception 'no-guest'; end if;
      update public.parties set muted = coalesce((p ->> 'on')::boolean, false) where id = g.id;
      perform private.event('guest', g.id::text, at_, who, g.name || case when coalesce((p ->> 'on')::boolean, false) then ': road reports switched off (help alerts still work)' else ': road reports switched back on' end);
    elsif typ = 'alert.practice' then
      id_ := coalesce(nullif(p ->> 'aid', '')::uuid, gen_random_uuid());
      insert into public.help_alerts (id, kind, note, lat, lng, pos_at, party, phone, state, practice, created_at, received_at, esc_from)
      select id_, 'stuck', 'Practice alert. Nobody needs help.', pl.lat, pl.lng, at_, 'PRACTICE', '', 'sent', true, at_, now_, now_
        from (select lat, lng from private.places order by (id = 'reception') desc limit 1) pl;
      perform private.event('alert', id_::text, at_, who, 'Practice alert sent to every staff phone');
      perform private.notify(private.staff(array['guide', 'ranger', 'manager', 'wall']::public.user_role[]), 'alarm', 'PRACTICE alert. Nobody needs help. Tap “I''ve got it” to show your phone rang', id_::text);
      res := jsonb_build_object('id', id_);
    else
      insert into private.settings (key, value)
      select k, left(p ->> k, 60) from unnest(array['phone', 'speedLimit', 'lastResort']) k where p ? k
      on conflict (key) do update set value = excluded.value;
    end if;

  else
    raise exception 'unknown-op';
  end if;

  return res || '{"ok":true}';
end $$;

-- ---------------------------------------------------------------------------
-- 8. What each role is sent
-- ---------------------------------------------------------------------------
create function private.last_pos(uid uuid) returns jsonb language sql stable set search_path = ''
  as $$
  select jsonb_build_object('lat', lat, 'lng', lng, 'acc', accuracy_m, 'at', private.ms(recorded_at), 'kmh', kmh, 'offM', off_m)
  from public.positions where user_id = uid order by recorded_at desc limit 1
  $$;
create function private.events_of(k text, r text) returns jsonb language sql stable set search_path = ''
  as $$ select coalesce(jsonb_agg(jsonb_build_object('at', private.ms(at), 'who', who, 'text', body) order by id), '[]') from public.events where kind = k and ref = r $$;

create function public.state()
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  u public.profiles; me public.parties; base jsonb; feed jsonb; phones boolean;
begin
  select * into u from public.profiles where id = uid;
  if uid is null or not found then raise exception 'signed-out'; end if;
  update public.profiles set last_seen = clock_timestamp() where id = uid;
  select * into me from public.parties where user_id = uid;
  base := jsonb_build_object('now', private.ms(clock_timestamp()), 'speed', 1,
    'settings', jsonb_build_object('phone', private.setting('phone', ''), 'speedLimit', private.setting('speedLimit', '40')::integer, 'lastResort', private.setting('lastResort', '')),
    'me', jsonb_build_object('id', uid, 'name', private.name_of(uid), 'role', u.role, 'muted', coalesce(me.muted, false), 'details', me.id is not null and me.purged_at is null));
  -- The published feed: verified and "being checked" places only. No names, notes or reporters.
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'type', type, 'state', state, 'effect', effect, 'lat', lat, 'lng', lng, 'radius', radius_m,
           'edgeIds', to_jsonb(edge_ids), 'at', private.ms(coalesce(verified_at, seen_at)))), '[]')
    into feed from public.reports where state in ('verified', 'warned') and joined_to is null;

  if u.role = 'guest' then
    return base || jsonb_build_object('feed', feed,
      'reports', (select coalesce(jsonb_agg(x.j order by x.at desc), '[]') from (
          select r.created_at as at, jsonb_build_object('id', r.id, 'type', r.type, 'note', r.note, 'lat', r.lat, 'lng', r.lng, 'at', private.ms(r.created_at), 'state', coalesce(p.state, r.state)) as j
          from public.reports r left join public.reports p on p.id = r.joined_to where r.reporter_id = uid order by r.created_at desc limit 20) x),
      'alert', (select jsonb_build_object('id', a.id, 'kind', a.kind, 'state', a.state, 'at', private.ms(a.created_at), 'acked_at', private.ms(a.acked_at), 'onway_at', private.ms(a.onway_at),
                         'resolved_at', private.ms(a.resolved_at), 'guest_note', a.guest_note, 'owner', case when a.owner_id is not null then private.name_of(a.owner_id) end)
                  from public.help_alerts a where a.raiser_id = uid and (a.state <> 'resolved' or a.resolved_at > clock_timestamp() - interval '1 hour')
                 order by a.created_at desc limit 1));
  end if;

  phones := u.role in ('ranger', 'manager');   -- numbers are for the people who may have to call; not guides or the wall screen
  return base || jsonb_build_object('feed', feed,
    'staff', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', private.name_of(s.id), 'role', s.role, 'lastSeen', private.ms(s.last_seen),
                'pos', case when s.role <> 'wall' then private.last_pos(s.id) end) order by s.created_at), '[]') from public.profiles s where s.role <> 'guest'),
    'guests', (select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'phone', case when phones then g.phone end, 'people', g.people, 'vehicleReg', g.vehicle_reg,
                'stay', g.stay, 'lodge', g.lodge, 'createdAt', private.ms(g.created_at), 'leftAt', private.ms(g.left_at), 'muted', g.muted, 'byHand', g.by_hand,
                'termsAt', private.ms(g.terms_at), 'lastSeen', (select private.ms(pr.last_seen) from public.profiles pr where pr.id = g.user_id),
                'pos', case when g.user_id is not null then private.last_pos(g.user_id) end) order by g.created_at desc), '[]') from public.parties g),
    'reports', (select coalesce(jsonb_agg(x.j order by x.at desc), '[]') from (
        select r.created_at as at, jsonb_build_object('id', r.id, 'type', r.type, 'note', r.note, 'lat', r.lat, 'lng', r.lng, 'acc', r.acc, 'state', r.state, 'effect', r.effect,
                 'radius', r.radius_m, 'edgeIds', to_jsonb(r.edge_ids), 'reporter', private.name_of(r.reporter_id),
                 'seenBy', case when r.seen_by is not null then private.name_of(r.seen_by) end, 'verifiedBy', case when r.verified_by is not null then private.name_of(r.verified_by) end,
                 'at', private.ms(r.created_at), 'receivedAt', private.ms(r.received_at), 'seenAt', private.ms(r.seen_at), 'verifiedAt', private.ms(r.verified_at),
                 'recheckAt', private.ms(r.last_recheck_at), 'closedAt', private.ms(r.closed_at),
                 'also', (select count(*) from public.reports j where j.joined_to = r.id), 'gone', (select count(*) from public.report_gone rg where rg.report_id = r.id),
                 'events', private.events_of('report', r.id::text)) as j
        from public.reports r where r.joined_to is null order by r.created_at desc limit 100) x),
    'alerts', (select coalesce(jsonb_agg(x.j order by x.done, x.at desc), '[]') from (
        select a.state = 'resolved' as done, a.created_at as at, jsonb_build_object('id', a.id, 'kind', a.kind, 'note', a.note, 'lat', a.lat, 'lng', a.lng, 'acc', a.acc,
                 'posAt', private.ms(a.pos_at), 'party', a.party, 'phone', case when phones then a.phone end, 'state', a.state, 'practice', a.practice,
                 'ownerId', a.owner_id, 'owner', case when a.owner_id is not null then private.name_of(a.owner_id) end,
                 'loggedBy', case when a.logged_by is not null then private.name_of(a.logged_by) end,
                 'at', private.ms(a.created_at), 'receivedAt', private.ms(a.received_at), 'ackedAt', private.ms(a.acked_at), 'onwayAt', private.ms(a.onway_at),
                 'resolvedAt', private.ms(a.resolved_at), 'resolveNote', a.resolve_note, 'guestNote', a.guest_note,
                 -- while an alert is open the phone keeps reporting, so a guest who drives on can be followed
                 'now', case when a.raiser_id is not null then private.last_pos(a.raiser_id) end,
                 'rang', case when a.practice then (select jsonb_agg(jsonb_build_object('name', private.name_of(s.id), 'ok', coalesce(s.last_seen > a.created_at, false)))
                                                    from public.profiles s where s.role in ('guide', 'ranger', 'manager')) end,
                 'events', private.events_of('alert', a.id::text)) as j
        from public.help_alerts a order by (a.state = 'resolved'), a.created_at desc limit 40) x),
    'flags', (select coalesce(jsonb_agg(x.j order by x.id desc), '[]') from (
        select f.id, jsonb_build_object('id', f.id, 'userId', f.user_id, 'name', private.name_of(f.user_id), 'kind', f.kind, 'startAt', private.ms(f.start_at), 'endAt', private.ms(f.end_at),
                 'peak', f.peak, 'lat', f.lat, 'lng', f.lng, 'reviewedBy', case when f.reviewed_by is not null then private.name_of(f.reviewed_by) end, 'outcome', f.outcome) as j
        from public.flags f order by f.id desc limit 60) x),
    'notices', (select coalesce(jsonb_agg(x.j order by x.id desc), '[]') from (
        select n.id, jsonb_build_object('id', n.id, 'at', private.ms(n.at), 'level', n.level, 'text', n.body, 'ref', n.ref) as j
        from public.notices n where n.user_id = uid order by n.id desc limit 30) x),
    'history', (select coalesce(jsonb_agg(x.j order by x.id desc), '[]') from (
        select e.id, jsonb_build_object('kind', e.kind, 'ref', e.ref, 'at', private.ms(e.at), 'who', e.who, 'text', e.body) as j
        from public.events e order by e.id desc limit 80) x));
end $$;

-- ---------------------------------------------------------------------------
-- 9. Movements
-- ---------------------------------------------------------------------------
-- Today's track of one vehicle, for the staff map.
create function public.track(who uuid)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare me public.user_role := (select role from public.profiles where id = (select auth.uid()));
begin
  if me is null then raise exception 'signed-out'; end if;
  if me = 'guest' then raise exception 'not-allowed'; end if;
  return jsonb_build_object('fixes', (select coalesce(jsonb_agg(jsonb_build_object('at', private.ms(recorded_at), 'lat', lat, 'lng', lng, 'kmh', kmh, 'offM', off_m) order by recorded_at), '[]')
    from public.positions where user_id = who and recorded_at > clock_timestamp() - interval '24 hours'));
end $$;

-- The audit trail: where one person was, by the clock. Managers only, and looking is itself written down.
create function public.trail(who uuid, from_ms bigint, to_ms bigint)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  me public.user_role := (select role from public.profiles where id = uid);
  f timestamptz := to_timestamp(from_ms / 1000.0); t timestamptz := to_timestamp(to_ms / 1000.0);
begin
  if me is null then raise exception 'signed-out'; end if;
  if me <> 'manager' then raise exception 'not-allowed'; end if;
  if not exists (select 1 from public.profiles where id = who) then raise exception 'no-user'; end if;
  if t <= f or t - f > interval '32 days' then raise exception 'bad-times'; end if;
  perform private.event('audit', who::text, clock_timestamp(), private.name_of(uid),
    'Looked at ' || private.name_of(who) || '''s movements for ' || to_char(f at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' to ' || to_char(t at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC');
  -- shortcut: a whole day is sent in one answer (17,000 rows at one every 5 s); thin or page it if days get longer
  return jsonb_build_object('fixes', (select coalesce(jsonb_agg(jsonb_build_object('at', private.ms(recorded_at), 'lat', lat, 'lng', lng, 'acc', accuracy_m, 'kmh', kmh, 'offM', off_m) order by recorded_at), '[]')
    from public.positions where user_id = who and recorded_at >= f and recorded_at <= t));
end $$;

-- Export for an investigation (poaching, an accident, a complaint): the recorded positions of everyone, or
-- of the people named, between two times, with who they are. Managers only. A reason must be given, and the
-- export is written in the history with it. Only what is still held can be exported: two weeks back.
create function public.export_movements(reason text, from_ms bigint, to_ms bigint, who uuid[] default null)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  me public.user_role := (select role from public.profiles where id = uid);
  f timestamptz := to_timestamp(from_ms / 1000.0); t timestamptz := to_timestamp(to_ms / 1000.0);
  why text := left(btrim(coalesce(reason, '')), 300);
  n bigint; people integer;
begin
  if me is null then raise exception 'signed-out'; end if;
  if me <> 'manager' then raise exception 'not-allowed'; end if;
  if length(why) < 10 then raise exception 'reason-needed'; end if;
  if t <= f or t - f > interval '15 days' then raise exception 'bad-times'; end if;
  select count(*), count(distinct user_id) into n, people from public.positions p
   where p.recorded_at >= f and p.recorded_at <= t and (who is null or p.user_id = any (who));
  -- shortcut: sent in one answer; a busy fortnight of everyone is too much, so it asks for a shorter time or fewer people
  if n > 200000 then raise exception 'too-much'; end if;
  perform private.event('audit', 'export', clock_timestamp(), private.name_of(uid),
    'Exported ' || n || ' positions of ' || people || case when who is null then ' people (everyone recorded)' else ' people (chosen by name)' end
    || ' for ' || to_char(f at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' to ' || to_char(t at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC. Reason: ' || why);
  return jsonb_build_object(
    'exportedAt', private.ms(clock_timestamp()), 'by', private.name_of(uid), 'reason', why, 'from', from_ms, 'to', to_ms,
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', private.name_of(x.id), 'role', x.role,
                 'vehicleReg', (select vehicle_reg from public.parties where user_id = x.id), 'phone', (select phone from public.parties where user_id = x.id))), '[]')
               from public.profiles x where x.id in (select distinct p.user_id from public.positions p
                 where p.recorded_at >= f and p.recorded_at <= t and (who is null or p.user_id = any (who)))),
    'rows', (select coalesce(jsonb_agg(jsonb_build_object('userId', p.user_id, 'at', private.ms(p.recorded_at), 'lat', p.lat, 'lng', p.lng, 'acc', p.accuracy_m, 'kmh', p.kmh, 'offM', p.off_m)
                              order by p.user_id, p.recorded_at), '[]')
             from public.positions p where p.recorded_at >= f and p.recorded_at <= t and (who is null or p.user_id = any (who))));
end $$;

-- ---------------------------------------------------------------------------
-- 10. Health: for the outside check that keeps the project awake and watches its size
-- ---------------------------------------------------------------------------
create function public.health()
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'ok', true,
    'dbMb', round(pg_database_size(current_database()) / 1048576.0),
    'tickAgeS', case when private.setting('lastTick', '') = '' then null else round(extract(epoch from clock_timestamp()) - private.setting('lastTick', '0')::numeric / 1000) end,
    'roadSegments', (select count(*) from private.road_segments),
    'openAlerts', (select count(*) from public.help_alerts where state <> 'resolved' and not practice))
$$;

-- ---------------------------------------------------------------------------
-- 11. Who may call what. Functions are open to everyone by default: close them first.
-- ---------------------------------------------------------------------------
revoke all on all functions in schema private from public, anon, authenticated;
grant execute on function private.current_role(), private.current_vehicle(), private.current_consent(), private.current_consent_at() to authenticated;  -- used inside the July policies
revoke all on function public.signup(jsonb), public.op(jsonb), public.state(), public.track(uuid), public.trail(uuid, bigint, bigint), public.export_movements(text, bigint, bigint, uuid[]), public.health() from public, anon, authenticated;
grant execute on function public.signup(jsonb), public.op(jsonb), public.state(), public.track(uuid), public.trail(uuid, bigint, bigint), public.export_movements(text, bigint, bigint, uuid[]) to authenticated;
grant execute on function public.health() to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 12. The timer, when pg_cron is switched on in the project
-- ---------------------------------------------------------------------------
do $do$
begin
  -- nested, not "and": the whole condition is planned at once, and cron.job does not exist without pg_cron
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if not exists (select 1 from cron.job where jobname = 'solio-tick') then
      perform cron.schedule('solio-tick', '* * * * *', $cron$ select private.tick(); $cron$);
    end if;
  end if;
end
$do$;

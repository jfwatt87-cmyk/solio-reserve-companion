-- =============================================================================
-- Phase 2 database tests: the same rules the proof of concept's server was tested on
-- (tools/poc/test_server.ts), now proved against the real schema.
--   npm run test:db
-- Plain SQL, no pgTAP: each check raises on failure, so the first failure stops the run.
-- Everything happens in one transaction that is rolled back.
-- =============================================================================
begin;
create schema tests;
grant usage on schema tests to authenticated, anon;

create function tests.ok(cond boolean, name text) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAILED: %', name; end if;
end $$;
create function tests.eq(got anyelement, want anyelement, name text) returns void language plpgsql as $$
begin
  if got is distinct from want then raise exception 'FAILED: % (got %, wanted %)', name, got, want; end if;
end $$;

-- Run a query as one signed-in person (or as nobody: uid null), with only the rights the app has.
-- A refusal comes back as {"error": "..."} so tests can assert on it.
create function tests.call(uid uuid, q text) returns jsonb language plpgsql as $$
declare res jsonb; msg text;
begin
  perform set_config('request.jwt.claims', case when uid is null then '' else json_build_object('sub', uid, 'role', 'authenticated')::text end, true);
  if uid is null then set local role anon; else set local role authenticated; end if;
  begin
    execute q into res;
  exception when others then
    get stacked diagnostics msg = message_text;
    res := jsonb_build_object('error', msg);
  end;
  reset role;
  return res;
end $$;
create function tests.op(uid uuid, p jsonb) returns jsonb language sql as $$
  select tests.call(uid, format('select public.op(%L::jsonb)',
    jsonb_build_object('id', gen_random_uuid(), 'at', (extract(epoch from clock_timestamp()) * 1000)::bigint) || p))
$$;
create function tests.state(uid uuid) returns jsonb language sql as $$ select tests.call(uid, 'select public.state()') $$;

-- People
create table tests.people (name text primary key, id uuid not null default gen_random_uuid(), role public.user_role not null);
insert into tests.people (name, role) values
  ('a', 'guest'), ('b', 'guest'), ('c', 'guest'), ('d', 'guest'),
  ('manager', 'manager'), ('r1', 'ranger'), ('r2', 'ranger'), ('guide', 'guide'), ('wall', 'wall');
insert into auth.users (id, email, raw_user_meta_data)
  select id, name || '@test', jsonb_build_object('display_name', case when role = 'guest' then 'Guest ' || upper(name) else 'Test ' || initcap(name) end) from tests.people;
update public.profiles p set role = t.role from tests.people t where t.id = p.id;
create function tests.u(n text) returns uuid language sql stable as $$ select id from tests.people where name = n $$;

-- Places: a point on a road section, and a spot inside the fence far from any road.
create function tests.on_road(edge integer, along double precision default 0.5, out lat double precision, out lng double precision) language sql stable as $$
  select g.origin_lat + (s.y1 + along * (s.y2 - s.y1)) / g.m_lat, g.origin_lng + (s.x1 + along * (s.x2 - s.x1)) / g.m_lng
  from private.road_segments s, private.geo g where s.edge_id = edge order by s.seq limit 1
$$;
create table tests.spot as
  select 'wild'::text as name, lat::double precision, lng::double precision
  from generate_series(-0.30, -0.10, 0.004) lat, generate_series(36.85, 37.0, 0.004) lng
  where private.in_reserve(lat, lng) and (select gap_m from private.road_gap(lat, lng)) > 400 limit 1;
create function tests.at(lat double precision, lng double precision) returns jsonb language sql immutable as $$ select jsonb_build_object('lat', lat, 'lng', lng, 'acc', 8) $$;
create function tests.road(edge integer, along double precision default 0.5) returns jsonb language sql stable as $$ select tests.at(p.lat, p.lng) from tests.on_road(edge, along) p $$;
-- well-separated spots inside the fence (about 1.3 km apart), for reports that must not be taken as the same one
create table tests.grid as
  select row_number() over (order by lat, lng) as n, lat::double precision, lng::double precision
  from generate_series(-0.29, -0.11, 0.012) lat, generate_series(36.86, 36.99, 0.012) lng
  where private.in_reserve(lat, lng) and (select gap_m from private.road_gap(lat, lng)) < 300;
create function tests.spot(k integer) returns jsonb language sql stable as $$ select tests.at(lat, lng) from tests.grid where n = k $$;
create function tests.wild() returns jsonb language sql stable as $$ select tests.at(lat, lng) from tests.spot $$;
-- n positions a second apart, starting `from_s` seconds after t0
create function tests.fixes(t0 bigint, from_s integer, n integer, place jsonb, speed double precision default null, step_m double precision default 0) returns jsonb language sql stable as $$
  select jsonb_agg(jsonb_build_object('at', t0 + (from_s + i) * 1000, 'lat', (place ->> 'lat')::double precision + i * step_m / 110574.0, 'lng', (place ->> 'lng')::double precision, 'acc', 6)
                   || case when speed is null then '{}'::jsonb else jsonb_build_object('speed', speed) end order by i)
  from generate_series(0, n - 1) i
$$;

-- ---------------------------------------------------------------------------
do $$
declare res jsonb; s jsonb; rid uuid; rid2 uuid; aid uuid; opj jsonb; t0 bigint; n integer; txt text;
  a uuid := tests.u('a'); b uuid := tests.u('b'); c uuid := tests.u('c'); d uuid := tests.u('d');
  manager uuid := tests.u('manager'); r1 uuid := tests.u('r1'); r2 uuid := tests.u('r2'); guide uuid := tests.u('guide'); wall uuid := tests.u('wall');
begin
  -- ---- the land ----------------------------------------------------------
  perform tests.ok((select count(*) from private.road_segments) > 1000 and (select count(*) from private.edge_segments) > 10, 'road sections and the reserve edge are loaded');
  perform tests.ok(private.in_reserve((select lat from private.places where id = 'gate'), (select lng from private.places where id = 'gate')), 'the Main Gate, which sits on the fence, counts as inside');
  perform tests.ok(not private.in_reserve(0.5, 37.5) and not private.in_reserve(-1.28, 36.82), 'Nairobi and a point 80 km north are outside');
  perform tests.ok((select gap_m from private.road_gap(p.lat, p.lng)) < 1, 'a point on a road is 0 m from the road') from tests.on_road(40) p;
  perform tests.ok((select gap_m from private.road_gap(lat, lng)) > 400 and private.in_reserve(lat, lng), 'a spot inside the fence far from any road exists') from tests.spot;
  perform tests.ok(cardinality(private.edges_in_circle(p.lat, p.lng, 1000)) > cardinality(private.edges_in_circle(p.lat, p.lng, 500))
               and 40 = any (private.edges_in_circle(p.lat, p.lng, 500)), 'a wider circle blocks more road sections') from tests.on_road(40) p;
  perform tests.eq(private.near((select lat from private.places where id = 'lodge'), (select lng from private.places where id = 'lodge')), (select name from private.places where id = 'lodge'), 'near');
  raise notice '  ok  measuring on the land: inside the fence, distance from a road, sections in a circle, nearest place';

  -- ---- what the app cannot reach ----------------------------------------
  perform tests.ok(tests.call(null, 'select public.state()') ->> 'error' like 'permission denied%', 'nobody signed out can read anything');
  perform tests.ok(tests.call(null, $q$ select public.op('{"id":"12345678","type":"pos"}') $q$) ->> 'error' like 'permission denied%', 'or do anything');
  perform tests.ok((tests.call(null, 'select public.health()') ->> 'ok')::boolean, 'the health check needs no sign-in');
  perform tests.ok(tests.call(a, 'select to_jsonb(count(*)) from public.parties') ->> 'error' like 'permission denied%', 'tables cannot be read directly: guest details');
  perform tests.ok(tests.call(r1, 'select to_jsonb(count(*)) from public.help_alerts') ->> 'error' like 'permission denied%', 'not even by staff: everything goes through the functions');
  perform tests.ok(tests.call(a, format('insert into public.positions (user_id, lat, lng) values (%L, 0, 37) returning to_jsonb(id)', a)) ->> 'error' like 'permission denied%', 'positions cannot be written directly');
  perform tests.ok(tests.call(a, 'select to_jsonb(private.tick())') ->> 'error' like 'permission denied%', 'the timer cannot be run by the app');
  perform tests.ok(tests.call(a, $q$ select to_jsonb(private.setting('phone', '')) $q$) ->> 'error' like 'permission denied%', 'private helpers are closed');
  raise notice '  ok  the app can reach four functions and nothing else';

  -- ---- sign-up form -------------------------------------------------------
  perform tests.eq(tests.op(a, '{"type":"report.create","kind":"tree","lat":-0.2,"lng":36.92}') ->> 'error', 'details-needed', 'the form comes first');
  perform tests.eq(tests.call(a, $q$ select public.signup('{"name":"Guest A","phone":"+254 700 000 001","people":2,"vehicleReg":"kaa 001a","stay":"day","terms":false}') $q$) ->> 'error', 'terms', 'terms required');
  res := tests.call(a, $q$ select public.signup('{"name":"Guest A","phone":"+254 700 000 001","people":2,"vehicleReg":"kaa 001a","stay":"day","terms":true}') $q$);
  perform tests.ok((res ->> 'ok')::boolean, 'signup');
  perform tests.call(a, $q$ select public.signup('{"name":"Someone Else","phone":"+254 700 999 999","terms":true}') $q$);
  perform tests.eq((select count(*)::int from public.parties where user_id = a), 1, 'sent twice is one party');
  perform tests.eq((select name || '|' || vehicle_reg from public.parties where user_id = a), 'Guest A|KAA 001A', 'first form wins; registration in capitals');
  perform tests.ok((select tracking_consent from public.profiles where id = a), 'accepting the terms is recorded as consent');
  perform tests.eq(tests.call(r1, $q$ select public.signup('{"name":"x","phone":"1","terms":true}') $q$) ->> 'error', 'not-allowed', 'staff do not fill in the guest form');
  perform tests.call(b, $q$ select public.signup('{"name":"Guest B","phone":"+254 700 000 002","terms":true}') $q$);
  perform tests.call(c, $q$ select public.signup('{"name":"Guest C","phone":"+254 700 000 003","terms":true}') $q$);
  raise notice '  ok  guest details form: saved once, terms required and recorded as consent';

  -- ---- an alert raised while no staff phone is reachable goes straight to the managers
  res := tests.op(a, '{"type":"alert.create","kind":"stuck"}' || tests.road(10));
  aid := (res ->> 'id')::uuid;
  perform tests.ok(exists (select 1 from public.events where ref = aid::text and body like 'No staff phone received it%'), 'skipped to the managers');
  perform tests.ok(exists (select 1 from public.notices where user_id = manager and level = 'alarm' and ref = aid::text and body like '%no staff phone was reachable'), 'manager told');
  perform tests.eq(tests.op(a, '{"type":"alert.create","kind":"lost"}') ->> 'joined', 'true', 'a second tap joins the open alert');
  perform tests.eq((select count(*)::int from public.help_alerts), 1, 'one alert');
  perform tests.ok((tests.op(manager, jsonb_build_object('type', 'alert.resolve', 'aid', aid, 'note', 'test')) ->> 'ok')::boolean, 'a manager can close an alert nobody took');
  raise notice '  ok  help alert with no staff phone reachable goes to every manager at once; a second tap joins it';

  -- staff open the app
  perform tests.state(manager); perform tests.state(r1); perform tests.state(r2); perform tests.state(guide); perform tests.state(wall);

  -- ---- road reports -------------------------------------------------------
  opj := jsonb_build_object('id', 'op-' || gen_random_uuid(), 'type', 'report.create', 'kind', 'tree', 'note', 'Across the whole track') || tests.road(40);
  res := tests.call(a, format('select public.op(%L::jsonb)', opj));
  rid := (res ->> 'id')::uuid;
  perform tests.eq(tests.call(a, format('select public.op(%L::jsonb)', opj)) ->> 'dup', 'true', 'the same action sent twice is applied once');
  perform tests.eq((select count(*)::int from public.reports), 1, 'one report');
  perform tests.eq(tests.op(a, '{"type":"report.create","kind":"tree"}' || tests.road(40)) ->> 'joined', 'true', 'the same thing from the same guest is the same report');
  perform tests.ok(exists (select 1 from public.notices where user_id = guide and ref = rid::text and body like 'New report: fallen tree near %'), 'staff are told');
  perform tests.ok(not exists (select 1 from public.notices where user_id = wall and ref = rid::text), 'the wall screen is not a phone');
  res := tests.op(b, '{"type":"report.create","kind":"tree"}' || tests.road(40));
  rid2 := (res ->> 'id')::uuid;
  perform tests.eq((select joined_to from public.reports where id = rid2), rid, 'two guests, one report');
  s := tests.state(r1);
  perform tests.eq(jsonb_array_length(s -> 'reports'), 1, 'staff see one');
  perform tests.eq(s -> 'reports' -> 0 ->> 'also', '1', 'with a count of who else reported it');
  perform tests.eq(tests.op(a, '{"type":"report.create","kind":"tree","lat":0.5,"lng":37.5}') ->> 'error', 'outside', 'no reports from outside the reserve');
  perform tests.eq(jsonb_array_length(tests.state(b) -> 'feed'), 0, 'an unverified report is not on other guests'' maps');
  perform tests.eq(tests.op(guide, jsonb_build_object('type', 'report.seen', 'rid', rid)) ->> 'error', 'not-allowed', 'guides look, they do not act');
  perform tests.eq(tests.op(wall, jsonb_build_object('type', 'report.seen', 'rid', rid)) ->> 'error', 'view-only', 'the wall screen is view only');
  perform tests.eq(tests.op(a, jsonb_build_object('type', 'report.verify', 'rid', rid, 'effect', 'road')) ->> 'error', 'not-allowed', 'a guest cannot verify');
  perform tests.op(r1, jsonb_build_object('type', 'report.seen', 'rid', rid));
  perform tests.eq(tests.op(r1, jsonb_build_object('type', 'report.verify', 'rid', rid, 'effect', 'road', 'how', 'there')) -> 'edgeIds', '[40]'::jsonb, 'verified as road blocked: the section it is on');
  s := tests.state(b);
  perform tests.eq(s -> 'feed' -> 0 ->> 'state', 'verified', 'now on every guest''s map');
  perform tests.ok(not (s -> 'feed' -> 0) ?| array['note', 'reporter', 'reporter_id'], 'without the note or who reported it');
  perform tests.ok(not s ?| array['guests', 'staff', 'alerts', 'flags', 'history', 'notices'], 'a guest is sent nothing about other people');
  perform tests.eq(s -> 'reports' -> 0 ->> 'state', 'verified', 'the guest who joined sees their own report as verified');
  res := tests.op(r1, jsonb_build_object('type', 'report.effect', 'rid', rid, 'effect', 'area', 'radius', 1000));
  perform tests.ok(jsonb_array_length(res -> 'edgeIds') > 1, 'changed to an area: every section that enters the circle');
  perform tests.eq(tests.op(r1, jsonb_build_object('type', 'report.verify', 'rid', rid, 'effect', 'road')) ->> 'error', 'wrong-state', 'cannot verify twice');
  perform tests.op(b, jsonb_build_object('type', 'report.gone', 'rid', rid));
  perform tests.op(b, jsonb_build_object('type', 'report.gone', 'rid', rid));
  perform tests.eq(tests.state(r1) -> 'reports' -> 0 ->> 'gone', '1', 'a guest says it is gone: counted once, not removed');
  perform tests.eq(jsonb_array_length(tests.state(c) -> 'feed'), 1, 'still on the map until staff clear it');
  perform tests.op(r2, jsonb_build_object('type', 'report.clear', 'rid', rid, 'how', 'there'));
  perform tests.eq(jsonb_array_length(tests.state(c) -> 'feed'), 0, 'cleared by staff');
  perform tests.ok((select string_agg(body, ' / ' order by id) from public.events where ref = rid::text) like 'Reported:%Also reported%Seen by staff%Verified (was there): road blocked%Changed to area blocked%Says it is gone now%Cleared (was there)', 'the whole story is in the history');
  raise notice '  ok  road report: joined, seen, verified, changed, said gone, cleared; roles enforced; sent twice applied once';

  -- staff file one themselves; and it is chased, never removed
  res := tests.op(manager, '{"type":"report.file","kind":"flood","effect":"care","how":"told","toldBy":"the gate"}' || tests.road(80));
  perform tests.eq((select state || '/' || effect from public.reports where id = (res ->> 'id')::uuid), 'verified/care', 'filed by staff, verified at once');
  perform tests.eq(tests.op(manager, '{"type":"report.file","kind":"flood","effect":"road"}' || tests.wild()) ->> 'error', 'no-road-there', 'a road block needs a road');
  update public.reports set last_recheck_at = clock_timestamp() - interval '8 days' where id = (res ->> 'id')::uuid;
  perform private.tick(); perform private.tick();
  perform tests.eq((select count(*)::int from public.notices where user_id = manager and body like 'Blocked for 7 days with no re-check:%'), 1, 'flagged once after 7 days');
  perform tests.eq((select state from public.reports where id = (res ->> 'id')::uuid), 'verified', 'and not removed');

  -- five open reports at most; muted guests cannot report but can still ask for help
  for n in 1..5 loop
    perform tests.ok((tests.op(c, jsonb_build_object('type', 'report.create', 'kind', 'mud') || tests.spot(n)) ->> 'ok')::boolean, 'report ' || n);
  end loop;
  perform tests.eq(tests.op(c, '{"type":"report.create","kind":"other"}' || tests.spot(7)) ->> 'error', 'limit', 'five open reports a guest');
  perform tests.eq(tests.op(r1, jsonb_build_object('type', 'guest.mute', 'uid', c, 'on', true)) ->> 'error', 'managers-only', 'only a manager can switch reports off');
  perform tests.op(manager, jsonb_build_object('type', 'guest.mute', 'uid', c, 'on', true));
  perform tests.eq(tests.op(c, '{"type":"report.create","kind":"tree"}' || tests.spot(8)) ->> 'error', 'muted', 'muted');
  res := tests.op(c, '{"type":"alert.create","kind":"lost","note":"Not sure where we are"}' || tests.road(60));
  perform tests.ok((res ->> 'ok')::boolean, 'help still works when muted');
  raise notice '  ok  staff file their own; a stale block is flagged, never removed; five open reports; muted guests can still ask for help';

  -- ---- help alert: taken, handed over, on the way, closed by staff only ----
  aid := (res ->> 'id')::uuid;
  perform tests.ok((select count(*) from public.notices where ref = aid::text and level = 'alarm' and body like 'HELP ALERT · Guest C: lost') = 4, 'rings every ranger, guide and manager');
  perform tests.eq((tests.state(guide) -> 'alerts' -> 0 ->> 'phone'), null, 'guides are not sent phone numbers');
  perform tests.eq((tests.state(r1) -> 'alerts' -> 0 ->> 'phone'), '+254 700 000 003', 'rangers are');
  perform tests.eq(tests.op(guide, jsonb_build_object('type', 'alert.ack', 'aid', aid)) ->> 'error', 'not-allowed', 'a guide cannot take it');
  perform tests.eq(tests.op(r1, jsonb_build_object('type', 'alert.ack', 'aid', aid)) ->> 'owner', 'Test R1', 'taken by a named ranger');
  perform tests.eq(tests.op(r2, jsonb_build_object('type', 'alert.ack', 'aid', aid)) ->> 'owner', 'Test R1', 'the second ranger is told who has it');
  perform tests.eq(tests.op(r2, jsonb_build_object('type', 'alert.onway', 'aid', aid)) ->> 'error', 'not-owner', 'only the owner or a manager moves it on');
  -- r2 really tapped first, with no signal: the earlier tap keeps the alert (D-14)
  perform tests.eq(tests.op(r2, jsonb_build_object('type', 'alert.ack', 'aid', aid, 'at', (extract(epoch from clock_timestamp() - interval '2 minutes') * 1000)::bigint)) ->> 'owner', 'Test R2', 'an earlier tap that arrives late takes it');
  perform tests.ok(exists (select 1 from public.notices where user_id = r1 and body like 'Test R2 had already taken%'), 'and the first owner is told');
  perform tests.op(r2, jsonb_build_object('type', 'alert.assign', 'aid', aid, 'to', r1));
  perform tests.eq(tests.op(r2, jsonb_build_object('type', 'alert.assign', 'aid', aid, 'to', guide)) ->> 'error', 'not-owner', 'passed on: no longer theirs');
  perform tests.eq(tests.op(manager, jsonb_build_object('type', 'alert.assign', 'aid', aid, 'to', guide)) ->> 'error', 'no-such-staff', 'cannot be passed to a guide');
  perform tests.op(r1, jsonb_build_object('type', 'alert.onway', 'aid', aid));
  s := tests.state(c);
  perform tests.eq((s -> 'alert' ->> 'state') || '/' || (s -> 'alert' ->> 'owner'), 'onway/Test R1', 'the guest sees help is on the way, and from whom');
  perform tests.op(c, jsonb_build_object('type', 'alert.note', 'aid', aid, 'text', 'We are fine now'));
  perform tests.eq((select state from public.help_alerts where id = aid), 'onway', 'a guest cannot close their own alert');
  perform tests.eq(tests.op(b, jsonb_build_object('type', 'alert.note', 'aid', aid, 'text', 'x')) ->> 'error', 'not-yours', 'nor write on someone else''s');
  perform tests.op(r1, jsonb_build_object('type', 'alert.resolve', 'aid', aid, 'note', 'Spoke to them'));
  perform tests.eq(tests.state(c) -> 'alert' ->> 'state', 'resolved', 'closed by staff');
  perform tests.eq(tests.op(r1, jsonb_build_object('type', 'alert.onway', 'aid', aid)) ->> 'error', 'wrong-state', 'closed is closed');
  raise notice '  ok  help alert: rings staff, taken by name, the earlier tap wins, passed on, on the way, closed by staff only';

  -- ---- escalation by the clock -------------------------------------------
  res := tests.op(b, '{"type":"alert.create","kind":"broken"}' || tests.road(60));
  aid := (res ->> 'id')::uuid;
  perform tests.ok(not (select steps ? 's5' from public.help_alerts where id = aid), 'staff are reachable: not to the managers yet');
  update public.help_alerts set esc_from = clock_timestamp() - interval '6 minutes' where id = aid;
  perform private.tick(); perform private.tick();
  perform tests.eq((select array_agg(k order by k) from jsonb_object_keys((select steps from public.help_alerts where id = aid)) k), array['s0', 's2', 's5'], 'at 6 minutes: repeated to staff at 2, to every manager at 5');
  perform tests.eq((select count(*)::int from public.notices where ref = aid::text and user_id = manager and body like 'HELP ALERT, 5 min%'), 1, 'each step once, however often the timer runs');
  update public.help_alerts set esc_from = clock_timestamp() - interval '31 minutes' where id = aid;
  perform private.tick();
  perform tests.ok((select steps ?& array['s10', 'r15', 'r30'] from public.help_alerts where id = aid), 'last resort at 10, then every 15 minutes');
  perform tests.op(r1, jsonb_build_object('type', 'alert.ack', 'aid', aid));
  update public.help_alerts set acked_at = clock_timestamp() - interval '21 minutes' where id = aid;
  perform private.tick();
  perform tests.ok((select steps ?& array['a10', 'a20'] from public.help_alerts where id = aid) and exists (select 1 from public.notices where user_id = manager and body like 'Guest B: taken by Test R1 20 min ago%'), 'taken and then nothing: the owner at 10 minutes, the managers at 20');
  update public.profiles set last_seen = clock_timestamp() - interval '16 minutes' where id = r1;
  perform private.tick();
  perform tests.ok(exists (select 1 from public.notices where user_id = manager and body like 'Test R1''s phone has been silent for 15 min%'), 'the owner''s phone goes silent: managers told');
  perform tests.op(manager, jsonb_build_object('type', 'alert.release', 'aid', aid));
  perform tests.eq((select state || '/' || coalesce(owner_id::text, 'nobody') from public.help_alerts where id = aid), 'sent/nobody', 'released: rings again from the start');
  perform tests.op(manager, jsonb_build_object('type', 'alert.resolve', 'aid', aid));
  -- hurt: managers at once
  res := tests.op(a, '{"type":"alert.create","kind":"hurt"}' || tests.road(60));
  perform tests.ok(exists (select 1 from public.notices where user_id = manager and ref = res ->> 'id' and body like '%sent to managers at once'), 'someone is hurt: every manager at once');
  perform tests.op(manager, jsonb_build_object('type', 'alert.resolve', 'aid', res ->> 'id'));
  -- an alert raised with no signal says how late it arrived
  res := tests.op(a, jsonb_build_object('type', 'alert.create', 'kind', 'stuck', 'at', (extract(epoch from clock_timestamp() - interval '7 minutes') * 1000)::bigint));
  perform tests.ok(exists (select 1 from public.events where ref = res ->> 'id' and body like 'Help alert: stuck, no position (raised 7 min before it could be sent)'), 'late and with no position: both said plainly');
  perform tests.op(manager, jsonb_build_object('type', 'alert.resolve', 'aid', res ->> 'id'));
  -- practice
  perform tests.eq(tests.op(r1, '{"type":"alert.practice"}') ->> 'error', 'managers-only', 'only a manager runs a practice');
  res := tests.op(manager, '{"type":"alert.practice"}');
  aid := (res ->> 'id')::uuid;
  update public.help_alerts set esc_from = clock_timestamp() - interval '30 minutes' where id = aid;
  perform private.tick();
  perform tests.eq((select steps from public.help_alerts where id = aid), '{}'::jsonb, 'a practice alert never escalates');
  perform tests.state(r2);
  s := tests.state(manager);
  perform tests.ok((select bool_or((x ->> 'ok')::boolean) and bool_or(not (x ->> 'ok')::boolean) from jsonb_array_elements(s -> 'alerts' -> 0 -> 'rang') x) and s -> 'alerts' -> 0 ->> 'party' = 'PRACTICE', 'and shows whose phone rang and whose did not');
  perform tests.op(r2, jsonb_build_object('type', 'alert.resolve', 'aid', aid));
  -- logged from a phone call
  res := tests.op(r2, '{"type":"alert.log","kind":"stuck","party":"Caller on the radio","note":"Flat tyre"}');
  perform tests.eq((select state || '/' || party from public.help_alerts where id = (res ->> 'id')::uuid), 'acked/Caller on the radio', 'a call logged by staff is theirs from the start');
  raise notice '  ok  escalation by the clock: 2, 5, 10 and every 15 minutes; taken-then-silent; hurt; raised late; practice; logged calls';

  -- ---- a report nobody looks at ------------------------------------------
  res := tests.op(a, '{"type":"report.create","kind":"flood"}' || tests.spot(9));
  rid := (res ->> 'id')::uuid;
  update public.reports set received_at = clock_timestamp() - interval '16 minutes' where id = rid;
  perform private.tick(); perform private.tick();
  perform tests.eq((select count(*)::int from public.notices where ref = rid::text and user_id = r1 and body like 'Report waiting 15 min:%'), 1, 'chased once at 15 minutes');
  update public.reports set received_at = clock_timestamp() - interval '46 minutes' where id = rid;
  perform private.tick();
  perform tests.ok(exists (select 1 from public.notices where ref = rid::text and user_id = manager and body like 'Report waiting 45 min, nobody has looked:%'), 'to the managers at 45');
  perform tests.eq((select state from public.reports where id = rid), 'reported', 'never removed');
  raise notice '  ok  a report nobody looks at is chased at 15 and 45 minutes, and never removed';

  -- ---- 40 km/h and off-road ----------------------------------------------
  delete from public.flags;
  t0 := (extract(epoch from clock_timestamp() - interval '200 seconds') * 1000)::bigint;
  -- 30 km/h with one wild reading, then 15 s at 60 km/h (reported by the phone), moving 12 m a fix along the road
  res := tests.op(a, jsonb_build_object('type', 'pos', 'fixes', (select jsonb_agg(case when x.k = 6 then f || '{"speed":30}' else f end) from jsonb_array_elements(tests.fixes(t0, 0, 12, tests.road(40, 0.1), 8.3, 12)) with ordinality x (f, k))));
  perform tests.eq((res ->> 'kept')::int, 12, 'every moving position is kept');
  perform tests.eq((select count(*)::int from public.flags), 0, '30 km/h is legal');
  perform tests.op(a, jsonb_build_object('type', 'pos', 'fixes', (select jsonb_agg(case when x.k = 2 then f || '{"speed":8.3}' else f end) from jsonb_array_elements(tests.fixes(t0, 12, 2, tests.road(40, 0.2), 25, 12)) with ordinality x (f, k))));
  perform tests.eq((select count(*)::int from public.flags), 0, 'one spike is not a flag');
  res := tests.op(a, jsonb_build_object('type', 'pos', 'fixes', tests.fixes(t0, 20, 15, tests.road(60), 16.7, 12)));
  perform tests.eq((res ->> 'kept')::int, 15, 'all 15 kept');
  perform tests.eq((select array_agg(kind || ' ' || round(peak)) from public.flags), array['speed 60'], 'sustained 60 km/h is one flag');
  perform tests.ok(exists (select 1 from public.notices where user_id = r1 and body like 'Speeding: Guest A, 60 km/h near % (limit 40)' and ref like 'flag:%'), 'rangers and managers are told, with the place');
  perform tests.ok(not exists (select 1 from public.notices where user_id = guide and ref like 'flag:%'), 'guides are not');
  -- speed worked out by the server when the phone gives none: 25 m a second is 90 km/h
  perform tests.op(b, jsonb_build_object('type', 'pos', 'fixes', tests.fixes(t0, 0, 14, tests.road(40, 0.1), null, 25)));
  perform tests.eq((select count(*)::int from public.flags where kind = 'speed'), 2, 'speed worked out from the positions');
  perform tests.eq((select round(peak)::int from public.flags where user_id = b), 90, '25 m a second is 90 km/h');
  -- off the road for 30 s
  perform tests.op(a, jsonb_build_object('type', 'pos', 'fixes', tests.fixes(t0, 40, 30, tests.wild(), 2, 3)));
  perform tests.eq((select count(*)::int from public.flags where kind = 'offroad'), 1, 'off the road for 30 s is one flag');
  -- outside the fence: nothing kept
  res := tests.op(a, jsonb_build_object('type', 'pos', 'fixes', tests.fixes(t0, 80, 5, tests.at(0.5, 37.5), 30)));
  perform tests.eq((res ->> 'kept') || '/' || (res ->> 'outside'), '0/5', 'nothing is recorded outside the reserve');
  -- staff vehicles are shown, never flagged
  n := (tests.op(r1, jsonb_build_object('type', 'pos', 'fixes', tests.fixes(t0, 0, 30, tests.wild(), 30, 12))) ->> 'kept')::int;   -- some of these run out past the fence
  perform tests.ok(n > 10, 'staff positions are kept');
  perform tests.eq((select count(*)::int from public.flags), 3, 'staff are not checked');
  -- a parked vehicle is stored twice a minute, and a batch with one bad fix is not refused
  res := tests.op(c, jsonb_build_object('type', 'pos', 'fixes', tests.fixes(t0, 0, 61, tests.road(40), 0) || '[{"at":"soon","lat":1,"lng":1},{"lat":2}]'::jsonb));
  perform tests.eq((res ->> 'kept') || '/' || (res ->> 'still'), '3/58', 'parked for a minute: 3 stored, the rest known but not kept');
  perform tests.op(manager, jsonb_build_object('type', 'flag.review', 'fid', (select min(id) from public.flags), 'outcome', 'Spoken to'));
  perform tests.eq((select outcome from public.flags order by id limit 1), 'Spoken to', 'a flag is reviewed by a person');
  perform tests.op(manager, '{"type":"settings.set","speedLimit":"30","phone":"+254 700 111 222"}');
  perform tests.eq(tests.state(a) -> 'settings' ->> 'speedLimit', '30', 'a manager can change the limit');
  raise notice '  ok  40 km/h and off-road: sustained breaches flag once, a spike does not, nothing outside the fence, staff exempt, parked vehicles thinned';

  -- ---- the audit trail ----------------------------------------------------
  res := tests.call(manager, format('select public.trail(%L, %s, %s)', a, t0 + 20000, t0 + 34000));
  perform tests.eq(jsonb_array_length(res -> 'fixes'), 15, 'every recorded position in the window, and none outside it');
  perform tests.eq((res -> 'fixes' -> 0 ->> 'at') || ' ' || round((res -> 'fixes' -> 3 ->> 'kmh')::numeric), (t0 + 20000) || ' 60', 'each with its time and speed');
  perform tests.eq(jsonb_array_length(tests.call(manager, format('select public.trail(%L, %s, %s)', r1, t0, t0 + 60000)) -> 'fixes'), n, 'staff are on the trail too');
  perform tests.eq(tests.call(r1, format('select public.trail(%L, %s, %s)', a, t0, t0 + 60000)) ->> 'error', 'not-allowed', 'managers only');
  perform tests.eq(tests.call(a, format('select public.trail(%L, %s, %s)', a, t0, t0 + 60000)) ->> 'error', 'not-allowed', 'not even your own');
  perform tests.ok(exists (select 1 from public.events where kind = 'audit' and who = 'Test Manager' and body like 'Looked at Guest A''s movements for %'), 'looking at a trail is written in the history');
  perform tests.ok(jsonb_array_length(tests.call(r1, format('select public.track(%L)', a)) -> 'fixes') > 30, 'rangers see today''s track of a vehicle');
  perform tests.eq(tests.call(b, format('select public.track(%L)', a)) ->> 'error', 'not-allowed', 'guests do not');
  -- export for an investigation: managers only, a reason is required, and it is written down
  perform tests.eq(tests.call(r1, format('select public.export_movements(%L, %s, %s)', 'Poaching investigation, case 12', t0, t0 + 120000)) ->> 'error', 'not-allowed', 'rangers cannot export');
  perform tests.eq(tests.call(manager, format('select public.export_movements(%L, %s, %s)', 'why not', t0, t0 + 120000)) ->> 'error', 'reason-needed', 'a reason is required');
  res := tests.call(manager, format('select public.export_movements(%L, %s, %s)', 'Poaching investigation, case 12', t0, t0 + 120000));
  perform tests.eq(jsonb_array_length(res -> 'rows'), (select count(*)::int from public.positions where recorded_at >= to_timestamp(t0 / 1000.0) and recorded_at <= to_timestamp((t0 + 120000) / 1000.0)), 'every position of everyone in the window');
  perform tests.ok((select bool_or(x ->> 'name' = 'Guest A' and x ->> 'vehicleReg' = 'KAA 001A' and x ->> 'phone' = '+254 700 000 001') and bool_or(x ->> 'role' = 'ranger') from jsonb_array_elements(res -> 'people') x), 'with who they are: name, vehicle, number; staff included');
  res := tests.call(manager, format('select public.export_movements(%L, %s, %s, array[%L]::uuid[])', 'Poaching investigation, case 12', t0, t0 + 120000, b));
  perform tests.ok(jsonb_array_length(res -> 'people') = 1 and (select bool_and(x ->> 'userId' = b::text) from jsonb_array_elements(res -> 'rows') x), 'or of the people named only');
  perform tests.eq((select count(*)::int from public.events where kind = 'audit' and ref = 'export' and who = 'Test Manager' and body like 'Exported % positions of % for % Reason: Poaching investigation, case 12'), 2, 'each export is written in the history with its reason');
  raise notice '  ok  export for an investigation: managers only, reason required, names and vehicles included, each export logged';

  -- consent withdrawn: nothing more is kept or checked, and help still works
  perform tests.call(b, format($q$ insert into public.consent_events (user_id, action, policy_version) values (%L, 'withdraw', 'test') returning to_jsonb(id) $q$, b));
  n := (select count(*) from public.positions where user_id = b);
  res := tests.op(b, jsonb_build_object('type', 'pos', 'fixes', tests.fixes((extract(epoch from clock_timestamp() - interval '60 seconds') * 1000)::bigint, 0, 20, tests.road(60), 25, 12)));
  perform tests.eq((res ->> 'kept') || '/' || (res ->> 'noConsent'), '0/true', 'a guest who withdraws consent has no positions kept');
  perform tests.eq((select count(*)::int from public.positions where user_id = b), n, 'none stored');
  perform tests.eq((select count(*)::int from public.flags where user_id = b), 1, 'and no new rule flag');
  perform tests.ok((tests.op(b, '{"type":"alert.create","kind":"lost"}') ->> 'ok')::boolean, 'they can still ask for help');
  perform tests.ok(tests.call(b, format($q$ update public.profiles set tracking_consent = true where id = %L returning to_jsonb(id) $q$, b)) ->> 'error' is not null
                   or not (select tracking_consent from public.profiles where id = b), 'consent cannot be switched back on except through the record');
  raise notice '  ok  consent: a guest who withdraws it has nothing more kept or checked, and can still ask for help';
  -- two weeks, then gone
  perform tests.call(d, $q$ select public.signup('{"name":"Guest D","phone":"+254 700 000 004","terms":true}') $q$);
  res := tests.op(d, jsonb_build_object('type', 'pos', 'fixes', tests.fixes((extract(epoch from clock_timestamp() - interval '15 days') * 1000)::bigint, 0, 3, tests.road(40), 5, 12)));
  perform tests.eq((res ->> 'kept')::int, 0, 'a position older than two weeks is not taken in');
  insert into public.positions (user_id, lat, lng, recorded_at) select d, p.lat, p.lng, clock_timestamp() - x from tests.on_road(40) p, (values (interval '15 days'), (interval '13 days')) v (x);
  perform private.tick();
  perform tests.eq((select array_agg(round(extract(epoch from clock_timestamp() - recorded_at) / 86400)::int) from public.positions where user_id = d), array[13], 'positions older than 14 days are deleted, newer ones stay');
  raise notice '  ok  audit trail: every position by the clock for guests and staff, managers only, each look logged, deleted after two weeks';

  -- ---- check-in -----------------------------------------------------------
  res := tests.op(r1, '{"type":"guest.add","name":"Walk-in Party","people":4,"vehicleReg":"kbx 9z","phone":"+254 711 000 000"}');
  s := tests.state(guide);
  perform tests.ok((select bool_and(g ->> 'phone' is null) and bool_or(g ->> 'name' = 'Walk-in Party' and (g ->> 'byHand')::boolean) from jsonb_array_elements(s -> 'guests') g), 'a party entered at the desk is on the list; guides see no phone numbers');
  perform tests.ok((select bool_or(g ->> 'phone' = '+254 711 000 000') from jsonb_array_elements(tests.state(r2) -> 'guests') g), 'rangers do');
  -- nobody marks them as left: a day visitor goes after a day, a lodge guest after a week
  rid := (res ->> 'id')::uuid;
  rid2 := (tests.op(r1, '{"type":"guest.add","name":"Lodge Party","stay":"lodge","lodge":"Solio Lodge"}') ->> 'id')::uuid;
  update public.parties set created_at = clock_timestamp() - interval '25 hours' where id in (rid, rid2);
  perform private.tick();
  perform tests.ok((select left_at is not null and left_at < clock_timestamp() - interval '24 hours' from public.parties where id = rid) and (select left_at is null from public.parties where id = rid2),
                   'a day visitor nobody marked as left is marked after a day, dated from when we last heard; a lodge guest is not');
  update public.parties set created_at = clock_timestamp() - interval '8 days' where id = rid2;
  perform private.tick();
  perform tests.ok((select left_at is not null from public.parties where id = rid2) and exists (select 1 from public.events where ref = rid2::text and body = 'Lodge Party marked as left: nothing heard for a week'), 'a lodge guest after a week, and the history says so');
  perform tests.ok((select left_at is null from public.parties where user_id = b), 'never while they have a help alert open');
  -- marked as left but still driving: they are back
  perform tests.op(r1, jsonb_build_object('type', 'guest.left', 'uid', c));
  perform tests.op(c, jsonb_build_object('type', 'pos', 'fixes', tests.fixes((extract(epoch from clock_timestamp() - interval '5 seconds') * 1000)::bigint, 0, 3, tests.road(60), 5, 15)));
  perform tests.ok((select left_at is null from public.parties where user_id = c) and exists (select 1 from public.events where body like 'Guest C is back on the reserve%'), 'a party marked as left that sends a position is back');
  update public.parties set left_at = null where id = (res ->> 'id')::uuid;
  perform tests.op(r1, jsonb_build_object('type', 'guest.left', 'uid', res ->> 'id'));
  update public.parties set left_at = clock_timestamp() - interval '13 days' where id = (res ->> 'id')::uuid;
  perform private.tick();
  perform tests.eq((select name from public.parties where id = (res ->> 'id')::uuid), 'Walk-in Party', 'the name is still there 13 days after leaving, as long as the trail');
  update public.parties set left_at = clock_timestamp() - interval '15 days' where id = (res ->> 'id')::uuid;
  perform private.tick();
  perform tests.eq((select name || '/' || coalesce(phone, 'no phone') || '/' || coalesce(vehicle_reg, 'no reg') from public.parties where id = (res ->> 'id')::uuid), 'Left the reserve/no phone/no reg', 'names and numbers go 14 days after leaving');
  perform tests.ok(not exists (select 1 from public.events where who = 'Walk-in Party' or body like '%Walk-in Party%'), 'and the name is taken out of the history');
  -- an app guest: the name goes from their help alerts and profile too, and the form is asked for again
  update public.parties set left_at = clock_timestamp() - interval '15 days' where user_id = a;
  perform private.tick();
  perform tests.ok(not exists (select 1 from public.events where who = 'Guest A' or body like '%Guest A%')
               and not exists (select 1 from public.help_alerts where raiser_id = a and (party <> 'A guest' or phone is not null))
               and (select display_name is null from public.profiles where id = a), 'nothing with their name or number is left anywhere');
  perform tests.ok(exists (select 1 from public.events where body like 'Looked at a guest''s movements%'), 'the record that someone looked stays, without the name');
  perform tests.eq(tests.op(a, '{"type":"report.create","kind":"tree"}' || tests.spot(10)) ->> 'error', 'details-needed', 'if they come back the form is asked for again');
  perform tests.call(a, $q$ select public.signup('{"name":"Guest A Again","phone":"+254 700 000 009","terms":true}') $q$);
  perform tests.eq((select name || '/' || (left_at is null) || '/' || (purged_at is null) from public.parties where user_id = a), 'Guest A Again/true/true', 'and filling it in again makes them a current guest');
  -- nothing is kept past its period
  insert into public.events (kind, ref, at, who, body) values ('guest', 'old', clock_timestamp() - interval '13 months', 'x', 'thirteen months ago');
  perform private.tick();
  perform tests.ok(not exists (select 1 from public.events where ref = 'old'), 'history older than 12 months is deleted');
  raise notice '  ok  check-in: added by hand, phone numbers for rangers and managers only, left automatically when nobody marks it; names and numbers deleted everywhere 14 days after leaving';

  -- ---- the health check ---------------------------------------------------
  s := tests.call(null, 'select public.health()');
  perform tests.ok((s ->> 'roadSegments')::int > 1000 and (s ->> 'tickAgeS')::numeric < 5 and (s ->> 'dbMb')::numeric > 0, 'size, the land, and how long since the timer ran');
  raise notice '  ok  health check: database size, road data loaded, time since the timer last ran';

  -- ---- the July guarantees still hold --------------------------------------
  insert into public.rhino_sightings (lat, lng, source) values (-0.2, 36.92, 'test');
  perform tests.eq(tests.call(a, 'select to_jsonb(count(*)) from public.rhino_sightings'), '0'::jsonb, 'a guest sees no rhino positions');
  perform tests.eq(tests.call(guide, 'select to_jsonb(count(*)) from public.rhino_sightings'), '0'::jsonb, 'nor a guide');
  perform tests.eq(tests.call(wall, 'select to_jsonb(count(*)) from public.rhino_sightings'), '0'::jsonb, 'nor the wall screen');
  perform tests.eq(tests.call(r1, 'select to_jsonb(count(*)) from public.rhino_sightings'), '1'::jsonb, 'a ranger does');
  perform tests.ok(not tests.state(r1)::text like '%rhino%', 'and none of it is in what the console is sent');
  perform tests.ok(tests.call(a, format($q$ update public.profiles set role = 'manager' where id = %L returning to_jsonb(role) $q$, a)) ->> 'error' is not null
               and (select role from public.profiles where id = a) = 'guest', 'a guest cannot make themselves a manager');
  perform tests.ok(tests.call(a, format('delete from public.consent_events where user_id = %L returning to_jsonb(id)', a)) ->> 'error' like 'permission denied%', 'the record of consent cannot be deleted');
  raise notice '  ok  rhino positions stay ranger and manager only; no self-promotion; consent record cannot be deleted';
end $$;
rollback;

/**
 * PROOF OF CONCEPT — local server for the reports, help alerts, check-in and rule checks.
 * Runs on this computer only (`npm run poc`), with a SQLite file under tools/poc/data/ (not in git).
 * It stands in for the Supabase project the real build uses: the rules it enforces are the ones the
 * spec asks the database to enforce, but none of this code ships.
 *
 * What is NOT real here: nothing is pushed or sent by WhatsApp. Every message that the spec sends
 * to a phone is written to `notices` and shown inside the app while it is open.
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRoadNetwork } from "../../src/data/roads.gis";
import { insideReserveBuffered } from "../../src/data/boundary";
import { POIS, poiWorld } from "../../src/data/pois";
import { distanceMeters, type LatLng } from "../../src/lib/geo";
import { edgesOf, edgesInCircle, REPORT_TYPES, HELP_KINDS, RADII, type Effect } from "../../src/poc/edges";

const PORT = Number(process.env.POC_PORT ?? 8787);
const DATA = process.env.POC_DATA ?? path.join(process.cwd(), "tools/poc/data");
/** Timers run this many times faster than the clock (1 = real time). For trying escalation without waiting. */
const SPEED = Math.max(1, Number(process.env.POC_SPEED ?? 1));
const FIXED_PIN = process.env.POC_PIN; // tests only

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, "poc.sqlite"));
db.exec(`
pragma journal_mode = wal;
create table if not exists users (
  id text primary key, role text not null, name text not null, username text unique, pin_hash text,
  phone text, people integer, vehicle_reg text, stay text, lodge text, terms_at integer,
  created_at integer not null, left_at integer, muted integer not null default 0, by_hand integer not null default 0,
  last_seen integer
);
create table if not exists sessions (token_hash text primary key, user_id text not null, created_at integer not null);
create table if not exists ops (id text primary key, user_id text not null, at integer not null);
create table if not exists reports (
  id text primary key, type text not null, note text, lat real not null, lng real not null, acc real,
  reporter_id text not null, joined_to text, state text not null, effect text, radius_m integer, edge_ids text not null default '[]',
  seen_by text, seen_at integer, verified_by text, verified_at integer, last_recheck_at integer, closed_at integer,
  created_at integer not null, received_at integer not null, aged text not null default '{}'
);
create table if not exists report_gone (report_id text, user_id text, primary key (report_id, user_id));
create table if not exists alerts (
  id text primary key, kind text not null, note text, lat real, lng real, acc real, pos_at integer,
  raiser_id text, party text, phone text, state text not null, owner_id text, logged_by text, practice integer not null default 0,
  created_at integer not null, received_at integer not null, esc_from integer not null,
  acked_at integer, onway_at integer, resolved_at integer, resolve_note text, guest_note text, steps text not null default '{}'
);
create table if not exists events (id integer primary key autoincrement, kind text not null, ref text not null, at integer not null, who text not null, text text not null);
create table if not exists notices (id integer primary key autoincrement, at integer not null, user_id text not null, level text not null, text text not null, ref text);
create table if not exists positions (id integer primary key autoincrement, user_id text not null, at integer not null, lat real not null, lng real not null, acc real, kmh real, off_m real);
create index if not exists positions_user on positions (user_id, at);
create table if not exists flags (
  id integer primary key autoincrement, user_id text not null, kind text not null, start_at integer not null, end_at integer not null,
  peak real not null, lat real not null, lng real not null, reviewed_by text, reviewed_at integer, outcome text
);
create table if not exists settings (key text primary key, value text not null);
`);

type Row = Record<string, any>;
const all = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as Row[];
const one = (sql: string, ...p: any[]) => db.prepare(sql).get(...p) as Row | undefined;
const run = (sql: string, ...p: any[]) => db.prepare(sql).run(...p);

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const pinHash = (pin: string, salt = crypto.randomBytes(8).toString("hex")) => `${salt}:${crypto.scryptSync(pin, salt, 32).toString("hex")}`;
const pinOk = (pin: string, stored: string) => {
  const [salt, hash] = stored.split(":");
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), crypto.scryptSync(pin, salt, 32));
};

const setting = (key: string, fallback: string) => one("select value from settings where key = ?", key)?.value ?? fallback;
const SETTINGS = () => ({
  phone: setting("phone", ""), // Solio's number for guests to call: not known yet, set by a manager
  speedLimit: Number(setting("speedLimit", "40")),
  lastResort: setting("lastResort", "Test Manager"),
});

// ---- test accounts ---------------------------------------------------------------------------
const STAFF: [string, string, string][] = [
  ["manager", "manager", "Test Manager"], ["ranger1", "ranger", "Test Ranger 1"], ["ranger2", "ranger", "Test Ranger 2"],
  ["guide", "guide", "Test Guide"], ["wall", "wall", "HQ wall screen"],
];
if (!one("select 1 from users where role != 'guest'")) {
  const lines = ["Solio proof of concept: test staff accounts (this computer only). Not in git.", ""];
  for (const [username, role, name] of STAFF) {
    const pin = FIXED_PIN ?? String(crypto.randomInt(100000, 1000000));
    run("insert into users (id, role, name, username, pin_hash, created_at) values (?,?,?,?,?,?)", crypto.randomUUID(), role, name, username, pinHash(pin), Date.now());
    lines.push(`${username.padEnd(8)} PIN ${pin}   ${name} (${role})`);
  }
  fs.writeFileSync(path.join(DATA, "accounts.local.txt"), lines.join("\n") + "\n", { mode: 0o600 });
}

// ---- roads -----------------------------------------------------------------------------------
const NET = createRoadNetwork();
const EDGES = edgesOf(NET);
const near = (at: LatLng) => {
  let best = POIS[0], d = Infinity;
  for (const p of POIS) { const x = distanceMeters(at, poiWorld(p)); if (x < d) { d = x; best = p; } }
  return best.name;
};
function effectEdges(effect: Effect, at: LatLng, radius: number): number[] {
  if (effect === "area") return edgesInCircle(EDGES, at, radius);
  if (effect === "road") { const s = NET.nearestRoadPoint(at); return s && s.gapM < 300 ? [s.edgeId] : []; }
  return [];
}

// ---- small helpers ---------------------------------------------------------------------------
class Refuse extends Error { constructor(public code: string, public status = 400) { super(code); } }
const isStaff = (u: Row) => u.role !== "guest";
const canAct = (u: Row) => u.role === "ranger" || u.role === "manager";
const need = (ok: unknown, code: string, status = 403) => { if (!ok) throw new Refuse(code, status); };
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const place = (o: Row): LatLng => {
  const lat = num(o.lat), lng = num(o.lng);
  need(lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180, "bad-place", 400);
  return { lat: lat!, lng: lng! };
};
const event = (kind: "report" | "alert" | "guest" | "flag" | "audit", ref: string, at: number, who: string, text: string) =>
  run("insert into events (kind, ref, at, who, text) values (?,?,?,?,?)", kind, ref, at, who, text);
const staffIds = (where = "role in ('ranger','guide','manager')") => all(`select id from users where ${where}`).map((r) => r.id as string);
const MANAGERS = "role = 'manager'";
const ACTORS = "role in ('ranger','manager')";
function notify(userIds: string[], level: "alarm" | "nudge" | "info", text: string, ref: string) {
  const at = Date.now();
  for (const id of new Set(userIds)) run("insert into notices (at, user_id, level, text, ref) values (?,?,?,?,?)", at, id, level, text, ref);
}
/** Minutes since `t`, on the (possibly sped-up) escalation clock. */
const mins = (t: number) => ((Date.now() - t) * SPEED) / 60000;
const openReport = "state in ('reported','seen','warned','verified')";

// ---- operations ------------------------------------------------------------------------------
function applyOp(u: Row, op: Row): Row {
  const now = Date.now();
  const at = Math.min(num(op.at) ?? now, now); // when it really happened on the phone, never in the future
  const who = u.name as string;
  const report = (id: unknown) => { const r = one("select * from reports where id = ?", str(id)); need(r, "no-report", 404); return r!; };
  const alert = (id: unknown) => { const a = one("select * from alerts where id = ?", str(id)); need(a, "no-alert", 404); return a!; };
  const how = () => (op.how === "there" ? "was there" : `told by ${str(op.toldBy, 60) || "someone else"}`);
  const effectOf = () => { need(["road", "area", "care"].includes(op.effect), "bad-effect", 400); return op.effect as Effect; };
  const radiusOf = () => (RADII.includes(op.radius) ? (op.radius as number) : 1000);
  const EFFECT = { road: "road blocked", area: "area blocked", care: "take care" };

  switch (op.type) {
    // ----- anyone signed in
    case "pos": return positions(u, Array.isArray(op.fixes) ? op.fixes.slice(0, 500) : []);
    case "report.create": {
      need(u.role !== "wall", "view-only");
      need(!u.muted, "muted");
      need(op.kind in REPORT_TYPES, "bad-type", 400);
      const p = place(op);
      need(insideReserveBuffered(p), "outside", 400);
      const mine = all(`select * from reports where reporter_id = ? and ${openReport}`, u.id);
      const same = mine.find((r) => r.type === op.kind && distanceMeters(r as LatLng, p) < 200);
      if (same) return { id: same.id, joined: true };
      need(mine.length < 5, "limit", 429);
      const other = all(`select * from reports where type = ? and joined_to is null and ${openReport}`, op.kind).find((r) => distanceMeters(r as LatLng, p) < 200);
      const id = str(op.rid, 40) || crypto.randomUUID();
      run("insert into reports (id, type, note, lat, lng, acc, reporter_id, joined_to, state, created_at, received_at) values (?,?,?,?,?,?,?,?,?,?,?)",
        id, op.kind, str(op.note, 280), p.lat, p.lng, num(op.acc), u.id, other?.id ?? null, "reported", at, now);
      if (other) event("report", other.id, at, who, "Also reported by another guest");
      else {
        event("report", id, at, who, `Reported: ${REPORT_TYPES[op.kind as keyof typeof REPORT_TYPES].toLowerCase()} near ${near(p)}`);
        notify(staffIds(), "info", `New report: ${REPORT_TYPES[op.kind as keyof typeof REPORT_TYPES].toLowerCase()} near ${near(p)}`, id);
      }
      return { id };
    }
    case "report.gone": {
      const r = report(op.rid);
      need(["verified", "warned"].includes(r.state), "not-published", 400);
      if (run("insert or ignore into report_gone (report_id, user_id) values (?,?)", r.id, u.id).changes) event("report", r.id, at, who, "Says it is gone now");
      return {};
    }
    case "alert.create": {
      need(u.role !== "wall", "view-only");
      need(op.kind in HELP_KINDS, "bad-kind", 400);
      const open = one("select * from alerts where raiser_id = ? and state != 'resolved'", u.id);
      if (open) { event("alert", open.id, at, who, "Raised the alert again"); return { id: open.id, joined: true }; }
      const lat = num(op.lat), lng = num(op.lng);
      const id = str(op.aid, 40) || crypto.randomUUID();
      run("insert into alerts (id, kind, note, lat, lng, acc, pos_at, raiser_id, party, phone, state, created_at, received_at, esc_from) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, op.kind, str(op.note, 280), lat, lng, num(op.acc), num(op.posAt) ?? at, u.id, u.name, u.phone ?? "", "sent", at, now, now);
      event("alert", id, at, who, `Help alert: ${HELP_KINDS[op.kind as keyof typeof HELP_KINDS].toLowerCase()}${lat !== null ? ` near ${near({ lat, lng: lng! })}` : ", no position"}${now - at > 60000 ? ` (raised ${Math.round((now - at) / 60000)} min before it could be sent)` : ""}`);
      escalate(one("select * from alerts where id = ?", id)!);
      return { id };
    }
    case "alert.note": {
      const a = alert(op.aid);
      need(a.raiser_id === u.id, "not-yours");
      const text = str(op.text, 200);
      run("update alerts set guest_note = ? where id = ?", text, a.id);
      event("alert", a.id, at, who, `Guest says: “${text}”. The alert stays open until staff close it`);
      notify(a.owner_id ? [a.owner_id] : staffIds(), "nudge", `${a.party} says: “${text}”. Call them, then close the alert`, a.id);
      return {};
    }
  }

  // ----- staff who can act (rangers and managers; guides and the wall screen only look: spec D-4 is open)
  need(canAct(u), u.role === "wall" ? "view-only" : "not-allowed");
  switch (op.type) {
    case "report.seen": {
      const r = report(op.rid);
      if (r.state !== "reported") return {};
      run("update reports set state = 'seen', seen_by = ?, seen_at = ? where id = ?", u.id, at, r.id);
      event("report", r.id, at, who, "Seen by staff");
      return {};
    }
    case "report.warn": {
      const r = report(op.rid);
      need(["reported", "seen"].includes(r.state), "wrong-state", 409);
      run("update reports set state = 'warned', effect = 'care', seen_by = coalesce(seen_by, ?), seen_at = coalesce(seen_at, ?) where id = ?", u.id, at, r.id);
      event("report", r.id, at, who, "Guests warned while it is being checked");
      return {};
    }
    case "report.verify": case "report.effect": {
      const r = report(op.rid);
      need(op.type === "report.verify" ? ["reported", "seen", "warned"].includes(r.state) : r.state === "verified", "wrong-state", 409);
      const effect = effectOf(), radius = radiusOf();
      const p = num(op.lat) !== null ? place(op) : { lat: r.lat, lng: r.lng };
      const ids = effectEdges(effect, p, radius);
      need(effect === "care" || ids.length > 0, "no-road-there", 400);
      run("update reports set state = 'verified', effect = ?, radius_m = ?, edge_ids = ?, lat = ?, lng = ?, verified_by = ?, verified_at = coalesce(verified_at, ?), last_recheck_at = ? where id = ?",
        effect, effect === "area" ? radius : null, JSON.stringify(ids), p.lat, p.lng, u.id, at, at, r.id);
      event("report", r.id, at, who, op.type === "report.verify" ? `Verified (${how()}): ${EFFECT[effect]}` : `Changed to ${EFFECT[effect]}`);
      return { edgeIds: ids };
    }
    case "report.file": {
      need(op.kind in REPORT_TYPES, "bad-type", 400);
      const p = place(op), effect = effectOf(), radius = radiusOf();
      const ids = effectEdges(effect, p, radius);
      need(effect === "care" || ids.length > 0, "no-road-there", 400);
      const id = str(op.rid, 40) || crypto.randomUUID();
      run("insert into reports (id, type, note, lat, lng, reporter_id, state, effect, radius_m, edge_ids, seen_by, seen_at, verified_by, verified_at, last_recheck_at, created_at, received_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, op.kind, str(op.note, 280), p.lat, p.lng, u.id, "verified", effect, effect === "area" ? radius : null, JSON.stringify(ids), u.id, at, u.id, at, at, at, now);
      event("report", id, at, who, `Filed and verified by staff (${how()}): ${REPORT_TYPES[op.kind as keyof typeof REPORT_TYPES].toLowerCase()} near ${near(p)}, ${EFFECT[effect]}`);
      return { id };
    }
    case "report.recheck": {
      const r = report(op.rid);
      need(r.state === "verified", "wrong-state", 409);
      run("update reports set last_recheck_at = ?, aged = '{}' where id = ?", at, r.id);
      event("report", r.id, at, who, `Still there (${how()})`);
      return {};
    }
    case "report.clear": case "report.dismiss": {
      const r = report(op.rid);
      const clear = op.type === "report.clear";
      need(clear ? ["verified", "warned"].includes(r.state) : ["reported", "seen", "warned"].includes(r.state), "wrong-state", 409);
      run("update reports set state = ?, edge_ids = '[]', closed_at = ? where id = ?", clear ? "cleared" : "dismissed", at, r.id);
      event("report", r.id, at, who, clear ? `Cleared (${how()})` : "Marked not relevant");
      return {};
    }
    case "alert.ack": {
      const a = alert(op.aid);
      if (a.state === "sent") {
        run("update alerts set state = 'acked', owner_id = ?, acked_at = ?, steps = '{}' where id = ?", u.id, at, a.id);
        event("alert", a.id, at, who, `Taken by ${who}${now - at > 60000 ? " (tapped earlier with no signal)" : ""}`);
        return { owner: who };
      }
      const owner = one("select name from users where id = ?", a.owner_id)?.name ?? "someone";
      // Two taps that arrive out of order: the one that really happened first keeps the alert.
      if (a.state === "acked" && a.owner_id !== u.id && at < a.acked_at) {
        run("update alerts set owner_id = ?, acked_at = ? where id = ?", u.id, at, a.id);
        event("alert", a.id, now, "Automatic", `${who} had tapped first (with no signal), so the alert moved from ${owner} to ${who}`);
        notify([a.owner_id], "nudge", `${who} had already taken ${a.party}'s alert. It is theirs now`, a.id);
        return { owner: who };
      }
      return { owner };
    }
    case "alert.onway": case "alert.resolve": case "alert.release": case "alert.assign": {
      const a = alert(op.aid);
      need(a.state !== "resolved", "wrong-state", 409);
      need(a.owner_id === u.id || u.role === "manager" || (a.practice && op.type === "alert.resolve"), "not-owner");
      if (op.type === "alert.onway") {
        need(a.state === "acked", "wrong-state", 409);
        run("update alerts set state = 'onway', onway_at = ?, steps = '{}' where id = ?", at, a.id);
        event("alert", a.id, at, who, "Help is on the way");
      } else if (op.type === "alert.resolve") {
        run("update alerts set state = 'resolved', resolved_at = ?, resolve_note = ?, owner_id = coalesce(owner_id, ?) where id = ?", at, str(op.note, 280), u.id, a.id);
        event("alert", a.id, at, who, `Resolved: ${str(op.note, 280) || "no note"}`);
      } else if (op.type === "alert.release") {
        run("update alerts set state = 'sent', owner_id = null, acked_at = null, onway_at = null, esc_from = ?, steps = '{}' where id = ?", now, a.id);
        event("alert", a.id, at, who, `Released by ${who}: it needs a new owner`);
        escalate(one("select * from alerts where id = ?", a.id)!);
      } else {
        const to = one(`select * from users where id = ? and ${ACTORS}`, str(op.to));
        need(to, "no-such-staff", 400);
        run("update alerts set state = case when state = 'sent' then 'acked' else state end, owner_id = ?, acked_at = coalesce(acked_at, ?), steps = '{}' where id = ?", to!.id, at, a.id);
        event("alert", a.id, at, who, `Passed to ${to!.name}`);
        notify([to!.id], "alarm", `${who} has passed you ${a.party}'s help alert`, a.id);
      }
      return {};
    }
    case "alert.log": {
      need(op.kind in HELP_KINDS, "bad-kind", 400);
      const lat = num(op.lat), lng = num(op.lng);
      const id = str(op.aid, 40) || crypto.randomUUID();
      run("insert into alerts (id, kind, note, lat, lng, pos_at, party, phone, state, owner_id, logged_by, created_at, received_at, esc_from, acked_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, op.kind, str(op.note, 280), lat, lng, at, str(op.party, 80) || "Unknown party", str(op.phone, 30), "acked", u.id, u.id, at, now, now, at);
      event("alert", id, at, who, `Logged by ${who} from a phone call, radio or text message: ${HELP_KINDS[op.kind as keyof typeof HELP_KINDS].toLowerCase()}`);
      notify(staffIds().filter((x) => x !== u.id), "info", `${who} is dealing with a help call from ${str(op.party, 80) || "a guest"}`, id);
      return { id };
    }
    case "guest.add": {
      const name = str(op.name, 80);
      need(name, "name-needed", 400);
      const id = str(op.uid, 40) || crypto.randomUUID();
      run("insert into users (id, role, name, phone, people, vehicle_reg, stay, lodge, created_at, by_hand) values (?,?,?,?,?,?,?,?,?,1)",
        id, "guest", name, str(op.phone, 30), num(op.people) ?? 1, str(op.vehicleReg, 20), op.stay === "lodge" ? "lodge" : "day", str(op.lodge, 60), at);
      event("guest", id, at, who, `${name} entered by hand at the desk`);
      return { id };
    }
    case "guest.left": {
      const g = one("select * from users where id = ? and role = 'guest'", str(op.uid));
      need(g, "no-guest", 404);
      run("update users set left_at = ? where id = ?", at, g!.id);
      event("guest", g!.id, at, who, `${g!.name} marked as left`);
      return {};
    }
    case "flag.review": {
      const f = one("select * from flags where id = ?", num(op.fid));
      need(f, "no-flag", 404);
      run("update flags set reviewed_by = ?, reviewed_at = ?, outcome = ? where id = ?", u.id, at, str(op.outcome, 120) || "Looked at", f!.id);
      event("flag", String(f!.id), at, who, `Rule flag reviewed: ${str(op.outcome, 120) || "looked at"}`);
      return {};
    }
  }

  // ----- managers only
  need(u.role === "manager", "managers-only");
  switch (op.type) {
    case "guest.mute": {
      const g = one("select * from users where id = ? and role = 'guest'", str(op.uid));
      need(g, "no-guest", 404);
      run("update users set muted = ? where id = ?", op.on ? 1 : 0, g!.id);
      event("guest", g!.id, at, who, op.on ? `${g!.name}: road reports switched off (help alerts still work)` : `${g!.name}: road reports switched back on`);
      return {};
    }
    case "alert.practice": {
      const id = str(op.aid, 40) || crypto.randomUUID();
      const hq = poiWorld(POIS.find((p) => p.id === "reception") ?? POIS[0]);
      run("insert into alerts (id, kind, note, lat, lng, pos_at, party, phone, state, practice, created_at, received_at, esc_from) values (?,?,?,?,?,?,?,?,?,1,?,?,?)",
        id, "stuck", "Practice alert. Nobody needs help.", hq.lat, hq.lng, at, "PRACTICE", "", "sent", at, now, now);
      event("alert", id, at, who, "Practice alert sent to every staff phone");
      notify(staffIds("role != 'guest'"), "alarm", "PRACTICE alert. Nobody needs help. Tap “I've got it” to show your phone rang", id);
      return { id };
    }
    case "settings.set": {
      for (const key of ["phone", "speedLimit", "lastResort"]) if (op[key] !== undefined) run("insert into settings (key, value) values (?,?) on conflict (key) do update set value = excluded.value", key, str(String(op[key]), 60));
      return {};
    }
  }
  throw new Refuse("unknown-op", 400);
}

// ---- positions and the two rule checks -------------------------------------------------------
/** A stretch of driving that is breaking a rule right now, per guest. Lost on restart, which only splits a flag in two. */
const runs = new Map<string, { since: number; last: number; peak: number; flag?: number }>();
const SPEED_HOLD_MS = 10_000, OFFROAD_HOLD_MS = 20_000, OFFROAD_M = 40, GAP_MS = 30_000;

function positions(u: Row, fixes: Row[]): Row {
  const limit = SETTINGS().speedLimit;
  let kept = 0, outside = 0;
  let prev = one("select * from positions where user_id = ? order by at desc limit 1", u.id);
  for (const f of fixes.sort((a, b) => a.at - b.at)) {
    const at = num(f.at), acc = num(f.acc) ?? 999;
    if (at === null || at > Date.now() + 5000 || (prev && at <= prev.at)) continue;
    const p = place(f);
    if (!insideReserveBuffered(p)) { outside++; continue; } // tracking applies inside the reserve only
    const dt = prev ? (at - prev.at) / 1000 : 0;
    // The phone's own speed reading when it gives one; otherwise worked out from the last fix.
    const kmh = num(f.speed) !== null && f.speed >= 0 ? f.speed * 3.6 : prev && dt >= 1 && dt <= 30 ? (distanceMeters(prev as LatLng, p) / dt) * 3.6 : null;
    const offM = isStaff(u) ? null : NET.nearestRoadPoint(p)?.gapM ?? null;
    run("insert into positions (user_id, at, lat, lng, acc, kmh, off_m) values (?,?,?,?,?,?,?)", u.id, at, p.lat, p.lng, acc, kmh, offM);
    kept++;
    prev = { at, lat: p.lat, lng: p.lng };
    if (isStaff(u)) continue; // staff vehicles are shown, not checked
    const good = acc <= 50;
    check(u, "speed", good && kmh !== null && kmh > limit, kmh ?? 0, at, p, SPEED_HOLD_MS,
      (peak) => `Speeding: ${u.name}, ${Math.round(peak)} km/h near ${near(p)} (limit ${limit})`);
    check(u, "offroad", good && offM !== null && offM > OFFROAD_M + acc, offM ?? 0, at, p, OFFROAD_HOLD_MS,
      (peak) => `Off the road: ${u.name}, ${Math.round(peak)} m from the nearest road near ${near(p)}`);
  }
  if (kept && !isStaff(u) && u.left_at && u.name !== "Left the reserve") {
    run("update users set left_at = null where id = ?", u.id);
    event("guest", u.id, Date.now(), "Automatic", `${u.name} is back on the reserve (they had been marked as left)`);
  }
  return { kept, outside };
}

/** One spike never raises a flag: the rule has to stay broken for `holdMs` of consecutive fixes. */
function check(u: Row, kind: string, breaking: boolean, value: number, at: number, p: LatLng, holdMs: number, text: (peak: number) => string) {
  const key = `${u.id} ${kind}`;
  const r = runs.get(key);
  if (!breaking || (r && at - r.last > GAP_MS)) { runs.delete(key); if (!breaking) return; }
  const cur = runs.get(key) ?? { since: at, last: at, peak: value };
  cur.last = at; cur.peak = Math.max(cur.peak, value);
  runs.set(key, cur);
  if (cur.flag) run("update flags set end_at = ?, peak = ? where id = ?", at, cur.peak, cur.flag);
  else if (at - cur.since >= holdMs) {
    cur.flag = Number(run("insert into flags (user_id, kind, start_at, end_at, peak, lat, lng) values (?,?,?,?,?,?,?)", u.id, kind, cur.since, at, cur.peak, p.lat, p.lng).lastInsertRowid);
    notify(staffIds(ACTORS), "info", text(cur.peak), `flag:${cur.flag}`);
  }
}

// ---- escalation (runs here, so it fires with every phone asleep) ------------------------------
function escalate(a: Row) {
  if (a.practice || a.state === "resolved") return;
  const steps = JSON.parse(a.steps) as Record<string, number>;
  const what = `${a.party}: ${HELP_KINDS[a.kind as keyof typeof HELP_KINDS].toLowerCase()}`;
  const fire = (key: string, to: string[], level: "alarm" | "nudge", text: string, logged: string) => {
    if (steps[key]) return;
    steps[key] = Date.now();
    notify(to, level, text, a.id);
    event("alert", a.id, Date.now(), "Automatic", logged);
  };
  const managers = staffIds(MANAGERS), everyone = staffIds();
  const last = SETTINGS().lastResort;
  if (a.state === "sent") {
    const m = mins(a.esc_from);
    fire("s0", everyone, "alarm", `HELP ALERT · ${what}`, "Sent to every staff phone on duty");
    const reachable = all("select id from users where role in ('ranger','guide','manager') and last_seen > ?", Date.now() - 45_000).length;
    if (a.kind === "hurt") fire("s5", managers, "alarm", `HELP ALERT · ${what} · sent to managers at once`, "Someone is hurt: sent to every manager at once");
    else if (!reachable) fire("s5", managers, "alarm", `HELP ALERT · ${what} · no staff phone was reachable`, "No staff phone received it, so it went straight to every manager");
    if (m >= 2) fire("s2", everyone, "alarm", `HELP ALERT, 2 min, nobody has taken it · ${what}`, "2 min: sent to every staff phone again");
    if (m >= 5) fire("s5", managers, "alarm", `HELP ALERT, 5 min, nobody has taken it · ${what}`, "5 min: sent to every manager, on duty or not");
    if (m >= 10) fire("s10", managers, "alarm", `HELP ALERT, 10 min, nobody has taken it · ${what} · last resort: ${last}`, `10 min: sent to the last resort (${last})`);
    for (let k = 15; k <= m; k += 15) fire(`r${k}`, managers, "alarm", `HELP ALERT, ${k} min, still nobody · ${what}`, `${k} min: repeated to the managers and the last resort`);
  } else {
    const owner = one("select * from users where id = ?", a.owner_id);
    const name = owner?.name ?? "the owner";
    if (a.state === "acked") {
      const m = mins(a.acked_at);
      if (m >= 10) fire("a10", [a.owner_id], "nudge", `${a.party}: 10 min since you took it. On the way, hand over, or resolve?`, `10 min with no “help on the way”: ${name} reminded`);
      if (m >= 20) fire("a20", managers, "alarm", `${a.party}: taken by ${name} 20 min ago, nothing since`, `20 min with no “help on the way”: sent to the managers, naming ${name}`);
    } else {
      const m = mins(a.onway_at);
      if (m >= 60) fire("o60", [a.owner_id], "nudge", `${a.party}: help has been on the way for an hour. Resolved?`, `60 min on the way: ${name} reminded`);
      if (m >= 90) fire("o90", managers, "alarm", `${a.party}: on the way for 90 min with ${name}, still open`, `90 min on the way: sent to the managers`);
    }
    if (owner?.last_seen && mins(owner.last_seen) >= 15) fire("silent", managers, "alarm", `${name}'s phone has been silent for 15 min with ${a.party}'s alert open`, `${name}'s phone silent for 15 min: managers told`);
  }
  run("update alerts set steps = ? where id = ?", JSON.stringify(steps), a.id);
}

function ageReports() {
  for (const r of all(`select * from reports where joined_to is null and ${openReport}`)) {
    const aged = JSON.parse(r.aged) as Record<string, number>;
    const what = `${REPORT_TYPES[r.type as keyof typeof REPORT_TYPES]} near ${near(r as LatLng)}`;
    const fire = (key: string, to: string[], text: string, logged: string) => {
      if (aged[key]) return;
      aged[key] = Date.now();
      notify(to, "nudge", text, r.id);
      event("report", r.id, Date.now(), "Automatic", logged);
    };
    if (r.state === "reported") {
      if (mins(r.received_at) >= 15) fire("g15", staffIds(), `Report waiting 15 min: ${what}`, "15 min unseen: repeated to every staff phone");
      if (mins(r.received_at) >= 45) fire("g45", staffIds(MANAGERS), `Report waiting 45 min, nobody has looked: ${what}`, "45 min unseen: sent to the managers");
    } else if (r.state === "seen" && mins(r.seen_at) >= 120) {
      fire("n120", [r.seen_by], `You marked this seen 2 hours ago: ${what}. Verify, warn guests, or mark not relevant`, "2 hours seen and not verified: back to who marked it seen");
    } else if (r.state === "verified" && mins(r.last_recheck_at ?? r.verified_at) >= 7 * 24 * 60) {
      fire("d7", staffIds(MANAGERS), `Blocked for 7 days with no re-check: ${what}`, "7 days with no re-check: flagged to the managers. Not removed");
    }
    run("update reports set aged = ? where id = ?", JSON.stringify(aged), r.id);
  }
}

setInterval(() => {
  try {
    for (const a of all("select * from alerts where state != 'resolved' and practice = 0")) escalate(a);
    ageReports();
    // A party nobody marks as left still leaves: a day after we last heard from a day visitor, a week for a lodge
    // guest, dated from when we last heard. Never while they have a help alert open.
    for (const g of all("select * from users where role = 'guest' and left_at is null")) {
      const seen = Math.max(g.created_at, g.last_seen ?? 0, one("select max(at) as at from positions where user_id = ?", g.id)?.at ?? 0);
      if (Date.now() - seen < (g.stay === "lodge" ? 7 * 24 : 24) * 3600_000) continue;
      if (one("select 1 from alerts where raiser_id = ? and state != 'resolved'", g.id)) continue;
      run("update users set left_at = ? where id = ?", seen, g.id);
      event("guest", g.id, Date.now(), "Automatic", `${g.name} marked as left: nothing heard for ${g.stay === "lodge" ? "a week" : "a day"}`);
    }
    // Names and numbers go 14 days after the party leaves, to match the movement trail (D197): from the
    // history and their help alerts too, not only the check-in list.
    for (const g of all("select * from users where role = 'guest' and left_at < ? and name != 'Left the reserve'", Date.now() - 14 * 86400_000)) {
      if (g.name.length >= 2) run("update events set who = case when who = ? then 'A guest' else who end, text = replace(text, ?, 'a guest') where who = ? or instr(text, ?) > 0", g.name, g.name, g.name, g.name);
      run("update alerts set party = 'A guest', phone = '' where raiser_id = ? or (raiser_id is null and party = ?)", g.id, g.name);
      run("update users set name = 'Left the reserve', phone = null, vehicle_reg = null, lodge = null where id = ?", g.id);
    }
  } catch (e) { console.error("timer:", e); }
}, SPEED > 1 ? 100 : 1000);

// Movements are kept for two weeks, for security, then deleted (James, 4 Dec 2026).
const TRAIL_DAYS = 14;
setInterval(() => {
  try { run("delete from positions where at < ?", Date.now() - TRAIL_DAYS * 86400_000); } catch (e) { console.error("trail purge:", e); }
}, SPEED > 1 ? 200 : 60_000);

// ---- what each role is sent ------------------------------------------------------------------
function snapshot(u: Row): Row {
  const base = { now: Date.now(), speed: SPEED, settings: SETTINGS(), me: { id: u.id, name: u.name, role: u.role, muted: !!u.muted } };
  // The published feed: verified and "being checked" places only. No names, notes or reporters.
  const feed = all("select id, type, state, effect, lat, lng, radius_m as radius, edge_ids, coalesce(verified_at, seen_at) as at from reports where state in ('verified','warned') and joined_to is null")
    .map((r) => ({ ...r, edgeIds: JSON.parse(r.edge_ids), edge_ids: undefined }));
  if (u.role === "guest") {
    const reports = all("select r.id, r.type, r.note, r.lat, r.lng, r.created_at as at, coalesce(p.state, r.state) as state from reports r left join reports p on p.id = r.joined_to where r.reporter_id = ? order by r.created_at desc limit 20", u.id);
    const a = one("select a.id, a.kind, a.state, a.created_at as at, a.acked_at, a.onway_at, a.resolved_at, a.guest_note, o.name as owner from alerts a left join users o on o.id = a.owner_id where a.raiser_id = ? order by a.created_at desc limit 1", u.id);
    return { ...base, feed, reports, alert: a && (a.state !== "resolved" || Date.now() - a.resolved_at < 3600_000) ? a : null };
  }
  const phones = canAct(u); // numbers are for the people who may have to call; not the wall screen or guides
  const lastPos = (id: string) => one("select lat, lng, acc, at, kmh, off_m as offM from positions where user_id = ? order by at desc limit 1", id) ?? null;
  const evs = (kind: string, ref: string) => all("select at, who, text from events where kind = ? and ref = ? order by id", kind, ref);
  const people = all("select * from users order by created_at desc");
  const name = (id: string | null) => people.find((p) => p.id === id)?.name ?? null;
  return {
    ...base, feed,
    staff: people.filter(isStaff).map((s) => ({ id: s.id, name: s.name, role: s.role, lastSeen: s.last_seen, pos: s.role === "wall" ? null : lastPos(s.id) })),
    guests: people.filter((g) => g.role === "guest").map((g) => ({
      id: g.id, name: g.name, phone: phones ? g.phone : null, people: g.people, vehicleReg: g.vehicle_reg, stay: g.stay, lodge: g.lodge,
      createdAt: g.created_at, leftAt: g.left_at, muted: !!g.muted, byHand: !!g.by_hand, termsAt: g.terms_at, lastSeen: g.last_seen, pos: lastPos(g.id),
    })),
    reports: all("select * from reports where joined_to is null order by created_at desc limit 100").map((r) => ({
      id: r.id, type: r.type, note: r.note, lat: r.lat, lng: r.lng, acc: r.acc, state: r.state, effect: r.effect, radius: r.radius_m, edgeIds: JSON.parse(r.edge_ids),
      reporter: name(r.reporter_id), seenBy: name(r.seen_by), verifiedBy: name(r.verified_by), at: r.created_at, receivedAt: r.received_at,
      seenAt: r.seen_at, verifiedAt: r.verified_at, recheckAt: r.last_recheck_at, closedAt: r.closed_at,
      also: one("select count(*) as n from reports where joined_to = ?", r.id)!.n, gone: one("select count(*) as n from report_gone where report_id = ?", r.id)!.n,
      events: evs("report", r.id),
    })),
    alerts: all("select * from alerts order by (state = 'resolved'), created_at desc limit 40").map((a) => ({
      id: a.id, kind: a.kind, note: a.note, lat: a.lat, lng: a.lng, acc: a.acc, posAt: a.pos_at, party: a.party, phone: phones ? a.phone : null, state: a.state,
      practice: !!a.practice, ownerId: a.owner_id, owner: name(a.owner_id), loggedBy: name(a.logged_by), at: a.created_at, receivedAt: a.received_at,
      ackedAt: a.acked_at, onwayAt: a.onway_at, resolvedAt: a.resolved_at, resolveNote: a.resolve_note, guestNote: a.guest_note,
      now: a.raiser_id ? lastPos(a.raiser_id) : null, // while an alert is open the phone keeps reporting, so a guest who drives on can be followed
      rang: a.practice ? people.filter((s) => isStaff(s) && s.role !== "wall").map((s) => ({ name: s.name, ok: (s.last_seen ?? 0) > a.created_at })) : undefined,
      events: evs("alert", a.id),
    })),
    flags: all("select f.*, g.name from flags f join users g on g.id = f.user_id order by f.id desc limit 60").map((f) => ({
      id: f.id, userId: f.user_id, name: f.name, kind: f.kind, startAt: f.start_at, endAt: f.end_at, peak: f.peak, lat: f.lat, lng: f.lng, reviewedBy: name(f.reviewed_by), outcome: f.outcome,
    })),
    notices: all("select id, at, level, text, ref from notices where user_id = ? order by id desc limit 30", u.id),
    history: all("select kind, ref, at, who, text from events order by id desc limit 80"),
  };
}

// ---- http ------------------------------------------------------------------------------------
const fails = new Map<string, number[]>(); // wrong PINs per username: five in five minutes locks it for the rest of the five
async function body(req: http.IncomingMessage): Promise<Row> {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 200_000) throw new Refuse("too-big", 413); }
  try { const v = JSON.parse(raw || "{}"); return v && typeof v === "object" ? v : {}; } catch { throw new Refuse("bad-json", 400); }
}

const server = http.createServer(async (req, res) => {
  const send = (status: number, data: Row) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(data)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/health") return send(200, { ok: true, speed: SPEED });

    if (url.pathname === "/api/signup" && req.method === "POST") {
      // The guest details form. The phone makes its own id and key, so sending the form twice after a bad signal makes one guest.
      const b = await body(req);
      const id = str(b.id, 40), token = str(b.token, 100), name = str(b.name, 80), phone = str(b.phone, 30);
      need(id.length >= 16 && token.length >= 32 && name && phone, "missing", 400);
      need(b.terms === true, "terms", 400);
      const existing = one("select * from users where id = ?", id);
      if (existing) need(one("select 1 from sessions where token_hash = ? and user_id = ?", sha(token), id), "taken", 409);
      else {
        const at = Math.min(num(b.at) ?? Date.now(), Date.now());
        run("insert into users (id, role, name, phone, people, vehicle_reg, stay, lodge, terms_at, created_at) values (?,?,?,?,?,?,?,?,?,?)",
          id, "guest", name, phone, Math.max(1, Math.min(30, num(b.people) ?? 1)), str(b.vehicleReg, 20), b.stay === "lodge" ? "lodge" : "day", str(b.lodge, 60), at, at);
        run("insert into sessions (token_hash, user_id, created_at) values (?,?,?)", sha(token), id, Date.now());
        event("guest", id, at, name, `${name} signed up on their phone and accepted the terms`);
      }
      return send(200, { ok: true });
    }

    if (url.pathname === "/api/login" && req.method === "POST") {
      const b = await body(req);
      const username = str(b.username, 40).toLowerCase();
      const recent = (fails.get(username) ?? []).filter((t) => Date.now() - t < 300_000);
      need(recent.length < 5, "locked", 429);
      const u = one("select * from users where username = ?", username);
      if (!u || !pinOk(str(b.pin, 20), u.pin_hash)) { fails.set(username, [...recent, Date.now()]); throw new Refuse("wrong", 401); }
      const token = crypto.randomBytes(32).toString("hex");
      run("insert into sessions (token_hash, user_id, created_at) values (?,?,?)", sha(token), u.id, Date.now());
      return send(200, { token });
    }

    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const u = token && one("select u.* from sessions s join users u on u.id = s.user_id where s.token_hash = ?", sha(token));
    need(u, "signed-out", 401);
    const user = u as Row;
    run("update users set last_seen = ? where id = ?", Date.now(), user.id);

    if (url.pathname === "/api/state") return send(200, snapshot(user));
    if (url.pathname === "/api/track") {
      need(isStaff(user), "not-allowed");
      const since = Date.now() - 24 * 3600_000;
      return send(200, { fixes: all("select at, lat, lng, kmh, off_m as offM from positions where user_id = ? and at > ? order by at", url.searchParams.get("uid"), since) });
    }
    if (url.pathname === "/api/flag") {
      // The stretch of driving behind one rule flag: a minute either side, for the card and the map.
      need(isStaff(user), "not-allowed");
      const f = one("select * from flags where id = ?", Number(url.searchParams.get("fid")));
      need(f, "no-flag", 404);
      return send(200, { fixes: all("select at, lat, lng, acc, kmh, off_m as offM from positions where user_id = ? and at >= ? and at <= ? order by at", f!.user_id, f!.start_at - 60_000, f!.end_at + 60_000) });
    }
    if (url.pathname === "/api/trail") {
      // The audit trail: where one person was, by the clock. Managers only, and looking is itself written down.
      need(user.role === "manager", "not-allowed");
      const who = one("select id, name from users where id = ?", url.searchParams.get("uid"));
      need(who, "no-user", 404);
      const from = Number(url.searchParams.get("from")), to = Number(url.searchParams.get("to"));
      need(Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 32 * 86400_000, "bad-times", 400);
      event("audit", who!.id as string, Date.now(), user.name as string, `Looked at ${who!.name}'s movements for ${new Date(from).toISOString().slice(0, 16).replace("T", " ")} to ${new Date(to).toISOString().slice(0, 16).replace("T", " ")} UTC`);
      // shortcut: one day of one-second fixes is 86,400 rows sent whole; thin or page it before real use
      return send(200, { fixes: all("select at, lat, lng, acc, kmh, off_m as offM from positions where user_id = ? and at >= ? and at <= ? order by at", who!.id, from, to) });
    }
    if (url.pathname === "/api/export" && req.method === "POST") {
      // Export for an investigation (poaching, an accident): positions with who they belong to. Managers only,
      // a reason is required, and the export is written in the history with it.
      need(user.role === "manager", "not-allowed");
      const b = await body(req);
      const why = str(b.reason, 300);
      need(why.length >= 10, "reason-needed", 400);
      const from = num(b.from), to = num(b.to);
      need(from !== null && to !== null && to > from && to - from <= 15 * 86400_000, "bad-times", 400);
      const who: string[] | null = Array.isArray(b.who) && b.who.length ? b.who.slice(0, 200).map((x: unknown) => str(x, 60)) : null;
      const rows = all(`select user_id as userId, at, lat, lng, acc, kmh, off_m as offM from positions where at >= ? and at <= ? ${who ? `and user_id in (${who.map(() => "?").join(",")})` : ""} order by user_id, at`, from, to, ...(who ?? []));
      need(rows.length <= 200_000, "too-much", 400);
      const ids = [...new Set(rows.map((r) => r.userId as string))];
      const people = ids.map((id) => one("select id, name, role, vehicle_reg as vehicleReg, phone from users where id = ?", id)!);
      event("audit", "export", Date.now(), user.name as string, `Exported ${rows.length} positions of ${ids.length} people (${who ? "chosen by name" : "everyone recorded"}) for ${new Date(from!).toISOString().slice(0, 16).replace("T", " ")} to ${new Date(to!).toISOString().slice(0, 16).replace("T", " ")} UTC. Reason: ${why}`);
      return send(200, { exportedAt: Date.now(), by: user.name, reason: why, from, to, people, rows });
    }
    if (url.pathname === "/api/op" && req.method === "POST") {
      const op = await body(req);
      const id = str(op.id, 60);
      need(id.length >= 8, "no-id", 400);
      if (one("select 1 from ops where id = ?", id)) return send(200, { ok: true, dup: true }); // sent twice over a bad signal: applied once
      db.exec("begin");
      try {
        const out = applyOp(user, op);
        run("insert into ops (id, user_id, at) values (?,?,?)", id, user.id, Date.now());
        db.exec("commit");
        return send(200, { ok: true, ...out });
      } catch (e) { db.exec("rollback"); throw e; }
    }
    throw new Refuse("not-found", 404);
  } catch (e) {
    if (e instanceof Refuse) return send(e.status, { ok: false, error: e.code });
    console.error(e);
    send(500, { ok: false, error: "server" });
  }
});

// Local only: the phone-sized pages reach it through the dev server's /api proxy.
server.listen(PORT, "127.0.0.1", () => console.log(`poc server on http://127.0.0.1:${PORT} · timers ${SPEED}x · accounts in ${path.join(DATA, "accounts.local.txt")}`));

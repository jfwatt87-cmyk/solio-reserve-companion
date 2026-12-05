/**
 * PROOF OF CONCEPT — a week of made-up test data, written straight into the local database so every date is
 * right (through the server everything would be stamped "now" and every old incident would ring today).
 *
 *   npm run poc:week             a week of visits ending now: quiet days, one 30-vehicle day, vehicles out today
 *   npm run poc:week -- clear    take it out again
 *
 * Run it again any time: it replaces its own rows (ids starting "seed-") and leaves everything else alone.
 * The server can be running or stopped. Staff actions are in the names of the test accounts, so their
 * reminders reach accounts you can sign in as. Everyone in it is invented.
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { createRoadNetwork } from "../../src/data/roads.gis";
import { insideReserveBuffered } from "../../src/data/boundary";
import { POIS, poiWorld } from "../../src/data/pois";
import { pathLength, poseAlong } from "../../src/lib/sim";
import { destinationPoint, distanceMeters, type LatLng } from "../../src/lib/geo";
import { edgesOf, edgesInCircle, REPORT_TYPES, HELP_KINDS, type Effect, type ReportType, type HelpKind } from "../../src/poc/edges";

const file = path.join(process.env.POC_DATA ?? path.join(process.cwd(), "tools/poc/data"), "poc.sqlite");
if (!fs.existsSync(file)) { console.error("No proof-of-concept database yet. Start it once with: npm run poc"); process.exit(1); }
const db = new DatabaseSync(file);
db.exec("pragma busy_timeout = 5000");
const run = (sql: string, ...p: any[]) => db.prepare(sql).run(...p);
const all = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as Record<string, any>[];

// shortcut: seeded staff positions are told apart by this accuracy value, because staff rows cannot carry a "seed-" id
const STAFF_ACC = 6.5;
function clear() {
  const flagIds = "select cast(id as text) from flags where user_id like 'seed-%'";
  run(`delete from events where ref like 'seed-%' or (kind = 'flag' and ref in (${flagIds}))`);
  run(`delete from notices where ref like 'seed-%' or ref in (select 'flag:' || id from flags where user_id like 'seed-%')`);
  for (const [t, c] of [["flags", "user_id"], ["positions", "user_id"], ["report_gone", "report_id"], ["reports", "id"], ["alerts", "id"], ["users", "id"]]) run(`delete from ${t} where ${c} like 'seed-%'`);
  run("delete from positions where acc = ? and user_id in (select id from users where role != 'guest')", STAFF_ACC);
}
if (process.argv.includes("clear")) { db.exec("begin"); clear(); db.exec("commit"); console.log("The seeded week is removed."); process.exit(0); }

const staff = Object.fromEntries(all("select id, username, name from users where username in ('manager','ranger1','ranger2')").map((s) => [s.username, s]));
if (!staff.manager || !staff.ranger1 || !staff.ranger2) { console.error("The test staff accounts are missing. Start it once with: npm run poc"); process.exit(1); }

// ---- clock and dice --------------------------------------------------------------------------
const NOW = Date.now(), MIN = 60_000, H = 3600_000, DAY = 86400_000;
const TODAY = Math.floor((NOW + 3 * H) / DAY) * DAY - 3 * H; // midnight in Nairobi
/** `hour` o'clock in Nairobi, `d` days ago. */
const clock = (d: number, hour: number) => TODAY - d * DAY + hour * H;
let seed = 20261204; // the same week every run
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const between = (a: number, b: number) => a + rnd() * (b - a);

// ---- roads -----------------------------------------------------------------------------------
const NET = createRoadNetwork();
const EDGES = edgesOf(NET);
const near = (at: LatLng) => POIS.map((p) => ({ p, d: distanceMeters(at, poiWorld(p)) })).sort((a, b) => a.d - b.d)[0].p.name;
const SIGHTS = ["rhinogate", "orphanage", "kingfisher", "yellowthorn", "naribo", "choroa", "jw", "airstrip"];

interface Fix { at: number; lat: number; lng: number; acc: number; kmh: number; off: number | null }
interface Twist { fast?: [min: number, mins: number, kmh: number]; off?: [min: number, mins: number]; pause?: [min: number, mins: number] }
/** One vehicle driving `stops` in order from `start`, stopping a while at each place on the way. Ends at the last stop, or now. */
function drive(stops: string[], start: number, twist: Twist = {}, isStaff = false): Fix[] {
  const legs = stops.slice(1).map((to, i) => { const r = NET.route(stops[i], to); if (!r) throw new Error(`no road from ${stops[i]} to ${to}`); return r.path; });
  const route = legs.flat(), total = pathLength(route);
  const waits: number[] = []; legs.slice(0, -1).reduce((m, l) => (waits.push(m + pathLength(l)), m + pathLength(l)), 0);
  const cruise = between(24, 35), out: Fix[] = [];
  let t = start, m = 0, side = 0;
  const put = (p: LatLng, kmh: number) => {
    const q = { lat: p.lat + between(-2.5e-5, 2.5e-5), lng: p.lng + between(-2.5e-5, 2.5e-5) }; // a few metres of GPS wobble
    if (insideReserveBuffered(q)) out.push({ at: Math.round(t), ...q, acc: isStaff ? STAFF_ACC : Math.round(between(4, 12)), kmh, off: isStaff ? null : NET.nearestRoadPoint(q)?.gapM ?? null });
  };
  const inWin = (w?: [number, number, ...number[]]) => !!w && t - start >= w[0] * MIN && t - start < (w[0] + w[1]) * MIN;
  while (m < total && t <= NOW) {
    const here = poseAlong(route, m);
    if (inWin(twist.pause)) { put(here.pos, 0); t += 30_000; continue; }
    if (inWin(twist.off)) { // out from the road and back again
      const f = (t - start - twist.off![0] * MIN) / (twist.off![1] * MIN), d = 220 * (1 - Math.abs(2 * f - 1));
      // to the side that is furthest from any other road, so it reads as one trip off the road
      const clear = (s: number) => { const q = destinationPoint(here.pos, 220, here.heading + s); return insideReserveBuffered(q) ? NET.nearestRoadPoint(q)?.gapM ?? 0 : -1; };
      side ||= clear(90) >= clear(-90) ? 90 : -90;
      put(destinationPoint(here.pos, d, here.heading + side), 6); t += 5000; continue;
    }
    if (waits.length && m >= waits[0]) { // parked at a place: the phone reports less often
      waits.shift();
      for (let n = Math.round(between(12, 36)); n > 0 && t <= NOW; n--) { put(here.pos, 0); t += 30_000; }
      continue;
    }
    const kmh = inWin(twist.fast) ? twist.fast![2] * between(0.96, 1.04) : Math.min(39, cruise * between(0.85, 1.15));
    put(here.pos, kmh); m += (kmh / 3.6) * 5; t += 5000;
  }
  return out;
}

/** The server's two rule checks, over a finished drive: the rule has to stay broken for the hold time. */
function flagsOf(fixes: Fix[]) {
  const out: { kind: string; start: number; end: number; peak: number; lat: number; lng: number }[] = [];
  for (const [kind, hold, value, bad] of [
    ["speed", 10_000, (f: Fix) => f.kmh, (f: Fix) => f.kmh > 40],
    ["offroad", 20_000, (f: Fix) => f.off ?? 0, (f: Fix) => (f.off ?? 0) > 40 + f.acc],
  ] as const) {
    let cur: { since: number; last: number; peak: number; flag?: (typeof out)[number] } | null = null;
    for (const f of fixes) {
      if (!bad(f) || (cur && f.at - cur.last > 30_000)) { cur = null; if (!bad(f)) continue; }
      cur ??= { since: f.at, last: f.at, peak: value(f) };
      cur.last = f.at; cur.peak = Math.max(cur.peak, value(f));
      if (cur.flag) { cur.flag.end = f.at; cur.flag.peak = cur.peak; }
      else if (f.at - cur.since >= hold) out.push((cur.flag = { kind, start: cur.since, end: f.at, peak: cur.peak, lat: f.lat, lng: f.lng }));
    }
  }
  return out;
}

// ---- the people ------------------------------------------------------------------------------
const FIRST = ["Wanjiru", "Otieno", "Achieng", "Kamau", "Njeri", "Mutua", "Chebet", "Kiprono", "Amina", "Baraka", "Sarah", "Tom", "Ingrid", "Pierre", "Hannah", "Daniel", "Priya", "Lucas", "Emma", "Yusuf"];
const LAST = ["Mwangi", "Odhiambo", "Kariuki", "Njoroge", "Wekesa", "Koech", "Mutiso", "Hassan", "Kimani", "Onyango", "Thompson", "Mueller", "Larsen", "Dubois", "Cohen", "Patel", "Silva", "Bennett", "Okafor", "Rossi"];
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
interface Party { id: string; name: string; phone: string; people: number; reg: string; stay: "day" | "lodge"; byHand: boolean; arrive: number; left: number | null; leftBy: string | null; fixes: Fix[] }
const parties: Party[] = [];
const events: { kind: string; ref: string; at: number; who: string; text: string }[] = [];
const say = (kind: string, ref: string, at: number, who: string, text: string) => events.push({ kind, ref, at, who, text });
const ranger = () => pick([staff.ranger1, staff.ranger2]);
function party(arrive: number, stay: "day" | "lodge" = "day", byHand = false): Party {
  const n = parties.length; // 20 x 20 names, no two the same
  const name = `${FIRST[n % FIRST.length]} ${LAST[(n * 7 + Math.floor(n / FIRST.length) * 3) % LAST.length]}${n % 4 === 0 ? " and family" : ""}`;
  const p: Party = { id: `seed-g${String(n).padStart(3, "0")}`, name, phone: `+254 700 555 ${String(100 + n)}`, people: 1 + Math.floor(rnd() * 6), stay, byHand, arrive, left: null, leftBy: null, fixes: [],
    reg: `K${pick([..."BCD"])}${pick([...LETTERS])} ${String(Math.floor(between(100, 999)))}${pick([...LETTERS])}` };
  parties.push(p);
  say("guest", p.id, arrive, byHand ? staff.ranger1.name : name, byHand ? `${name} entered by hand at the desk` : `${name} signed up on their phone and accepted the terms`);
  return p;
}
const leave = (p: Party, at: number) => {
  if (at > NOW) return;
  p.left = at; p.leftBy = ranger().name;
  say("guest", p.id, at, p.leftBy, `${p.name} marked as left`);
};
const outing = () => { const a = pick(SIGHTS); return [a, pick(SIGHTS.filter((s) => s !== a))]; };

// Who breaks a rule or needs help, by day and by order of arrival that day.
const TWISTS: Record<number, Record<number, Twist>> = {
  6: { 1: { fast: [9, 0.7, 58] } },
  5: { 2: { off: [14, 5] }, 4: { fast: [11, 0.5, 49] } },
  4: { 0: { pause: [16, 50] } }, // stuck: help alert below
  3: { 3: { fast: [8, 1, 55] }, 9: { fast: [12, 0.6, 71] }, 15: { fast: [10, 1.5, 63] }, 22: { fast: [15, 0.5, 52] }, 6: { off: [12, 6] }, 18: { off: [18, 4] }, 11: { pause: [20, 35] } }, // 11: someone hurt
  2: { 3: { fast: [13, 0.8, 60] } },
  1: { 1: { fast: [10, 1, 66] } },
  0: { 2: { fast: [20, 0.8, 57] }, 4: { off: [18, 7] } },
};
const COUNT: Record<number, number> = { 6: 5, 5: 7, 4: 6, 3: 30, 2: 8, 1: 6 };
const byDay: Record<number, Party[]> = {};

// Lodge guests: two parties for four nights (now gone), two who arrived yesterday and are still here.
const lodgers = [party(clock(4, 13.5), "lodge"), party(clock(4, 15), "lodge"), party(clock(1, 12.5), "lodge"), party(clock(1, 14), "lodge")];
for (let d = 6; d >= 1; d--) {
  byDay[d] = [];
  for (let i = 0; i < COUNT[d]; i++) {
    const p = party(clock(d, between(6.6, 14)));
    byDay[d].push(p);
    p.fixes = drive(["gate", ...outing(), "gate"], p.arrive + 4 * MIN, TWISTS[d][i]);
    // one in eight drives off without anyone ticking them out: the server marks those as left by itself after a day
    if (i % 8 !== 7) leave(p, p.fixes.at(-1)!.at + between(2, 9) * MIN);
  }
  for (let i = 0; i < (d === 3 ? 3 : 1); i++) { const p = party(clock(d, between(8, 12)), "day", true); leave(p, p.arrive + between(3, 6) * H); } // no phone: on the list, not on the map
  lodgers.forEach((p, i) => { if (p.arrive < clock(d, 0) + DAY && (i >= 2 || d > 1)) p.fixes.push(...drive(["lodge", ...outing(), "lodge"], Math.max(p.arrive + 30 * MIN, clock(d, between(7, 9))), i === 2 && d === 1 ? { off: [15, 5] } : {})); });
}
leave(lodgers[0], clock(1, 9.5)); leave(lodgers[1], clock(1, 10.2));
// Today: out on the reserve now, wherever the clock says. Each drive is cut off at this moment.
byDay[0] = [];
for (let i = 0; i < 6; i++) { const p = party(NOW - between(35, 110) * MIN); byDay[0].push(p); p.fixes = drive(["gate", ...outing(), "gate"], p.arrive + 4 * MIN, TWISTS[0][i]); }
for (const p of lodgers.slice(2)) p.fixes.push(...drive(["lodge", ...outing(), "lodge"], NOW - between(30, 80) * MIN));
// One party from before the two weeks: the server deletes their name and number within a second of seeing them.
const old = party(NOW - 16 * DAY); leave(old, NOW - 15.5 * DAY);
// The rangers' own vehicles, every day.
const patrols: { id: string; fixes: Fix[] }[] = [];
for (let d = 6; d >= 0; d--) for (const [r, loop] of [[staff.ranger1, ["reception", "rhinogate", "choroa", "reception"]], [staff.ranger2, ["reception", "naribo", "kingfisher", "reception"]]] as const)
  patrols.push({ id: r.id, fixes: drive([...loop], d ? clock(d, between(6.5, 8)) : NOW - between(40, 70) * MIN, {}, true) });

// ---- road reports ----------------------------------------------------------------------------
const EFFECT = { road: "road blocked", area: "area blocked", care: "take care" };
const reports: Record<string, any>[] = [], gone: [string, string][] = [];
type Step = ["seen" | "warn" | "recheck" | "clear" | "dismiss", number, typeof staff.manager] | ["verify", number, typeof staff.manager, Effect, number?] | ["gone" | "also", number, Party];
/** A report and what happened to it. Each step is [what, minutes after the report, who]. */
function report(by: Party | typeof staff.manager, type: ReportType, note: string, where: { at: number; lat: number; lng: number }, steps: Step[], filed?: [Effect, number?]) {
  const id = `seed-r${reports.length}`, at = where.at, p = { lat: where.lat, lng: where.lng };
  const edges = (e: Effect, radius = 1000) => JSON.stringify(e === "area" ? edgesInCircle(EDGES, p, radius) : e === "road" ? [NET.nearestRoadPoint(p)!.edgeId] : []);
  const r: Record<string, any> = { id, type, note, ...p, acc: 8, reporter_id: by.id, joined_to: null, state: "reported", effect: null, radius_m: null, edge_ids: "[]", seen_by: null, seen_at: null, verified_by: null, verified_at: null, last_recheck_at: null, closed_at: null, created_at: at, received_at: at };
  const what = `${REPORT_TYPES[type].toLowerCase()} near ${near(p)}`;
  if (filed) {
    Object.assign(r, { acc: null, state: "verified", effect: filed[0], radius_m: filed[0] === "area" ? filed[1] ?? 1000 : null, edge_ids: edges(...filed), seen_by: by.id, seen_at: at, verified_by: by.id, verified_at: at, last_recheck_at: at });
    say("report", id, at, by.name, `Filed and verified by staff (was there): ${what}, ${EFFECT[filed[0]]}`);
  } else say("report", id, at, by.name, `Reported: ${what}`);
  for (const [kind, afterMin, who, effect, radius] of steps as [string, number, any, Effect?, number?][]) {
    const t = at + afterMin * MIN;
    if (t > NOW) throw new Error(`report ${id}: step ${kind} is in the future`);
    if (kind === "seen") { Object.assign(r, { state: "seen", seen_by: who.id, seen_at: t }); say("report", id, t, who.name, "Seen by staff"); }
    else if (kind === "warn") { Object.assign(r, { state: "warned", effect: "care", seen_by: r.seen_by ?? who.id, seen_at: r.seen_at ?? t }); say("report", id, t, who.name, "Guests warned while it is being checked"); }
    else if (kind === "verify") { Object.assign(r, { state: "verified", effect, radius_m: effect === "area" ? radius ?? 1000 : null, edge_ids: edges(effect!, radius), verified_by: who.id, verified_at: t, last_recheck_at: t }); say("report", id, t, who.name, `Verified (was there): ${EFFECT[effect!]}`); }
    else if (kind === "recheck") { r.last_recheck_at = t; say("report", id, t, who.name, "Still there (was there)"); }
    else if (kind === "clear" || kind === "dismiss") { Object.assign(r, { state: kind === "clear" ? "cleared" : "dismissed", edge_ids: "[]", closed_at: t }); say("report", id, t, who.name, kind === "clear" ? "Cleared (was there)" : "Marked not relevant"); }
    else if (kind === "gone") { gone.push([id, who.id]); say("report", id, t, who.name, "Says it is gone now"); }
    else { reports.push({ ...r, id: `${id}-also${reports.length}`, reporter_id: who.id, joined_to: id, state: "reported", effect: null, radius_m: null, edge_ids: "[]", seen_by: null, seen_at: null, verified_by: null, verified_at: null, last_recheck_at: null, closed_at: null, created_at: t, received_at: t }); say("report", id, t, who.name, "Also reported by another guest"); }
  }
  reports.push(r);
}
/** Where a party was, part of the way through their drive. */
const spot = (p: Party, part: number) => p.fixes[Math.floor(p.fixes.length * part)];
const { manager, ranger1, ranger2 } = staff;
const D = byDay;
const ford = poseAlong(NET.route("gate", "choroa")!.path, pathLength(NET.route("gate", "choroa")!.path) * 0.6).pos;
report(manager, "flood", "River crossing under water after the rain. Closed until it drops", { at: clock(8, 9), ...ford }, [], ["area", 500]); // 8 days, never re-checked: the 7-day reminder fires
report(D[6][2], "tree", "Tree down across the track, cannot get past", spot(D[6][2], 0.4), [["seen", 6, ranger1], ["verify", 25, ranger1, "road"], ["clear", 26 * 60, ranger2]]);
report(ranger2, "mud", "Black cotton soil, two vehicles nearly stuck this morning", { ...spot(D[5][0], 0.55), at: clock(5, 8.2) }, [["recheck", 2 * 24 * 60, ranger2]], ["area", 500]); // still closed today
report(D[5][5], "other", "Gate at the cattle grid left open", spot(D[5][5], 0.3), [["seen", 12, ranger2], ["dismiss", 40, ranger2]]);
report(D[3][5], "flood", "Water over the road, about knee deep", spot(D[3][5], 0.35), [["also", 14, D[3][7]], ["warn", 18, ranger1], ["also", 31, D[3][12]], ["verify", 55, ranger1, "care"], ["clear", 22 * 60, ranger1]]);
report(D[3][20], "other", "Buffalo carcass beside the road, lions on it", spot(D[3][20], 0.5), [["seen", 4, manager], ["dismiss", 9, manager]]);
report(D[3][14], "mud", "Deep ruts, we slid sideways", spot(D[3][14], 0.6), [["seen", 20, ranger2], ["verify", 70, ranger2, "care"], ["clear", 30 * 60, ranger2]]);
report(D[2][1], "tree", "Big acacia branch across half the road", spot(D[2][1], 0.45), [["seen", 8, ranger1], ["verify", 35, ranger1, "road"], ["gone", 24 * 60 + 90, D[1][0]], ["gone", 24 * 60 + 200, D[1][3]]]); // two guests say it is gone: staff should clear it
report(D[1][2], "mud", "Very soft after the rain, 4x4 low range needed", spot(D[1][2], 0.5), [["seen", 15, ranger2]]); // seen yesterday, never decided: the 2-hour reminder fires
report(D[0][0], "tree", "Fallen tree, we turned round", spot(D[0][0], 0.6), []); // waiting: unseen
report(D[0][3], "flood", "Stream is rising fast at the crossing", spot(D[0][3], 0.95), []); // new in the last minutes

// ---- help alerts -----------------------------------------------------------------------------
const alerts: Record<string, any>[] = [];
function alert(who: Party | null, kind: HelpKind, note: string, where: { at: number; lat: number; lng: number }, owner: typeof staff.manager, ackMin: number, onwayMin: number | null, doneMin: number, done: string, more: Record<string, any> = {}) {
  const id = `seed-a${alerts.length}`, at = where.at;
  const a = { id, kind, note, lat: where.lat, lng: where.lng, acc: who ? 8 : null, pos_at: at, raiser_id: who?.id ?? null, party: who?.name ?? "Unknown party", phone: who?.phone ?? "", state: "resolved", owner_id: owner.id, logged_by: null, practice: 0,
    created_at: at, received_at: at, esc_from: at, acked_at: at + ackMin * MIN, onway_at: onwayMin === null ? null : at + onwayMin * MIN, resolved_at: at + doneMin * MIN, resolve_note: done, ...more };
  alerts.push(a);
  if (a.practice) say("alert", id, at, manager.name, "Practice alert sent to every staff phone");
  else if (a.logged_by) say("alert", id, at, owner.name, `Logged by ${owner.name} from a phone call, radio or text message: ${HELP_KINDS[kind].toLowerCase()}`);
  else {
    say("alert", id, at, a.party, `Help alert: ${HELP_KINDS[kind].toLowerCase()} near ${near(where)}`);
    say("alert", id, at, "Automatic", "Sent to every staff phone on duty");
    if (kind === "hurt") say("alert", id, at, "Automatic", "Someone is hurt: sent to every manager at once");
    say("alert", id, a.acked_at, owner.name, `Taken by ${owner.name}`);
  }
  if (a.onway_at) say("alert", id, a.onway_at, owner.name, "Help is on the way");
  say("alert", id, a.resolved_at, owner.name, `Resolved: ${done}`);
}
const stuck = D[4][0].fixes.find((f) => f.kmh === 0)!, hurt = D[3][11].fixes.find((f) => f.kmh === 0)!;
alert(D[4][0], "stuck", "Back wheels in a ditch", { ...stuck, at: stuck.at + 3 * MIN }, ranger1, 1.5, 5, 44, "Towed out with the Land Cruiser. No damage, they carried on");
alert(D[3][11], "hurt", "My son was stung, his face is swelling", { ...hurt, at: hurt.at + MIN }, manager, 0.6, 2, 31, "Bee sting. Met them on the road, antihistamine given, checked again at reception");
const hq = poiWorld(POIS.find((p) => p.id === "reception")!);
alert(null, "stuck", "Practice alert. Nobody needs help.", { at: clock(2, 8), ...hq }, ranger2, 0.4, null, 3, "Practice: every phone rang", { practice: 1, party: "PRACTICE", owner_id: ranger2.id });
alert(null, "broken", "Flat tyre and no jack, called the office", { ...spot(D[1][4], 0.5) }, ranger2, 0, 6, 52, "Wheel changed, followed them to the gate", { party: `${D[1][4].name} (by phone)`, phone: D[1][4].phone, logged_by: ranger2.id });

// ---- write it --------------------------------------------------------------------------------
const OUTCOMES = ["Spoken to at the gate on the way out", "Warned by radio through their guide", "Short stretch on the open plain, no action", "Followed a ranger to a sighting, allowed"];
const insert = (table: string, row: Record<string, any>) => run(`insert into ${table} (${Object.keys(row).join(",")}) values (${Object.keys(row).map(() => "?").join(",")})`, ...Object.values(row));
const count = { positions: 0, speed: 0, offroad: 0, open: 0 };
db.exec("begin");
try {
  clear();
  for (const p of parties) {
    insert("users", { id: p.id, role: "guest", name: p.name, phone: p.phone, people: p.people, vehicle_reg: p.reg, stay: p.stay, lodge: p.stay === "lodge" ? "Solio Lodge" : "", terms_at: p.byHand ? null : p.arrive, created_at: p.arrive, left_at: p.left, by_hand: p.byHand ? 1 : 0 });
    p.fixes.sort((a, b) => a.at - b.at);
    for (const f of flagsOf(p.fixes)) {
      const reviewed = f.start < clock(2, 0) && count.speed + count.offroad !== 4; // the last two days, and one older one, still wait for a manager
      const id = Number(insert("flags", { user_id: p.id, kind: f.kind, start_at: f.start, end_at: f.end, peak: f.peak, lat: f.lat, lng: f.lng, ...(reviewed ? { reviewed_by: manager.id, reviewed_at: f.end + 50 * MIN, outcome: OUTCOMES[(count.speed + count.offroad) % OUTCOMES.length] } : {}) }).lastInsertRowid);
      if (reviewed) say("flag", String(id), f.end + 50 * MIN, manager.name, `Rule flag reviewed: ${OUTCOMES[(count.speed + count.offroad) % OUTCOMES.length]}`);
      else count.open++;
      count[f.kind as "speed" | "offroad"]++;
    }
  }
  for (const { id, fixes } of [...parties.map((p) => ({ id: p.id, fixes: p.fixes })), ...patrols]) for (const f of fixes) {
    if (f.at < NOW - 14 * DAY) continue;
    insert("positions", { user_id: id, at: f.at, lat: f.lat, lng: f.lng, acc: f.acc, kmh: f.kmh, off_m: f.off });
    count.positions++;
  }
  for (const r of reports) insert("reports", r);
  for (const [r, u] of gone) insert("report_gone", { report_id: r, user_id: u });
  for (const a of alerts) insert("alerts", a);
  for (const e of events.sort((a, b) => a.at - b.at)) insert("events", e); // the History shows the newest row first
  // The data has to show what it is for: both rules broken, some still waiting, and things on the map today.
  assert(count.speed >= 8 && count.offroad >= 4 && count.open >= 3, `too few rule flags: ${JSON.stringify(count)}`);
  assert(reports.every((r) => r.effect === "care" || r.state !== "verified" || JSON.parse(r.edge_ids).length > 0), "a blocked road blocks nothing");
  assert(new Set(parties.map((p) => p.name)).size === parties.length, "two parties share a name");
  assert(byDay[0].every((p) => p.fixes.length > 20 && NOW - p.fixes.at(-1)!.at < 2 * MIN), "today's vehicles are not out now");
  db.exec("commit");
} catch (e) { db.exec("rollback"); throw e; }

const open = reports.filter((r) => !r.joined_to && ["reported", "seen", "warned", "verified"].includes(r.state)).length;
console.log(`Seeded a week ending now:
  ${parties.length} parties: ${COUNT[3]} vehicles on the busy day (${new Date(clock(3, 12)).toDateString()}), ${byDay[0].length + 2} out on the reserve now, 2 lodge parties staying
  ${count.positions} recorded positions for the Movements tab and the export, guests and both rangers
  ${count.speed} speeding and ${count.offroad} off-road flags, ${count.open} still waiting for a manager
  ${reports.filter((r) => !r.joined_to).length} road reports (${open} open: new, seen, verified, one that guests say is gone, one not re-checked for 8 days)
  ${alerts.length} help alerts, all resolved (stuck, someone hurt, one taken by phone, one practice)
Nobody is moving: for live vehicles and a ringing alert run  npm run poc:scenario -- help
Take it out again with  npm run poc:week -- clear`);

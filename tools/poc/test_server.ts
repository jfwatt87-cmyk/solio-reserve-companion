/**
 * Proof for the proof-of-concept server: the checks in section 9 of the reports spec that a server
 * can prove by itself.   npm run test:poc   (exit 0 = all pass)
 *
 * Starts the server on a spare port with an empty database and timers 1200x faster
 * (one escalation minute = 50 ms), then drives it over HTTP as two guests and five staff.
 */
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRoadNetwork } from "../../src/data/roads.gis";
import { insideReserve } from "../../src/data/boundary";
import { poseAlong } from "../../src/lib/sim";
import type { LatLng } from "../../src/lib/geo";

const PORT = 8900 + Math.floor(Math.random() * 90);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "solio-poc-"));
const MIN = 50; // ms per escalation minute at POC_SPEED=1200
const server = spawn("node", ["--disable-warning=ExperimentalWarning", "node_modules/.cache/poc/server.mjs"], {
  env: { ...process.env, POC_PORT: String(PORT), POC_DATA: DATA, POC_SPEED: "1200", POC_PIN: "246810" }, stdio: ["ignore", "ignore", "inherit"],
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async (pathname: string, token?: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  return { status: r.status, ...(await r.json()) } as Record<string, any>;
};
const op = (token: string, type: string, rest: Record<string, unknown> = {}) => api("/api/op", token, { id: crypto.randomUUID(), at: Date.now(), type, ...rest });
const state = (token: string) => api("/api/state", token);
let passed = 0;
const ok = (name: string) => { passed++; console.log(`  ok  ${name}`); };

// Real places to test with: a drive along a real road, and a spot inside the fence far from any road.
const net = createRoadNetwork();
const drive = net.route("gate", "rhinogate")!;
assert(drive.totalM > 8000, `test drive too short: ${drive.totalM} m`);
const onRoad = (m: number): LatLng => poseAlong(drive.path, m).pos;
let wild: LatLng | null = null;
for (let lat = -0.30; lat < -0.10 && !wild; lat += 0.004) for (let lng = 36.85; lng < 37.0; lng += 0.004) {
  const p = { lat, lng };
  if (insideReserve(p) && (net.nearestRoadPoint(p)?.gapM ?? 0) > 400) { wild = p; break; }
}
assert(wild, "no off-road test spot found inside the reserve");

async function signup(name: string) {
  const g = { id: crypto.randomUUID(), token: crypto.randomBytes(32).toString("hex"), name, phone: "+254 700 000 001", people: 2, vehicleReg: "KAA 001A", stay: "day", terms: true, at: Date.now() };
  assert.equal((await api("/api/signup", undefined, g)).status, 200);
  return g;
}
const login = async (username: string) => (await api("/api/login", undefined, { username, pin: "246810" })).token as string;

try {
  for (let i = 0; i < 50; i++) { try { if ((await api("/api/health")).ok) break; } catch { /* not up yet */ } await sleep(100); }

  // ---- sign-up form
  const a = await signup("Guest A");
  assert.equal((await api("/api/signup", undefined, { ...a })).status, 200, "the same form sent twice is one guest");
  assert.equal((await api("/api/signup", undefined, { ...a, token: crypto.randomBytes(32).toString("hex") })).status, 409, "someone else's id cannot be claimed");
  assert.equal((await api("/api/signup", undefined, { ...a, id: crypto.randomUUID(), terms: false })).error, "terms");
  ok("guest details form: saved once, terms required, another phone cannot take the entry");

  // ---- an alert raised while no staff phone is reachable goes straight to the managers
  const first = await op(a.token, "alert.create", { kind: "stuck", ...onRoad(500), acc: 10 });
  assert.equal(first.status, 200);
  await sleep(3 * MIN);
  assert.equal((await api("/api/login", undefined, { username: "manager", pin: "000000" })).status, 401);
  const [manager, r1, r2, guide, wall] = await Promise.all(["manager", "ranger1", "ranger2", "guide", "wall"].map(login));
  let s = await state(manager);
  assert(s.alerts[0].events.some((e: any) => e.text.includes("No staff phone received it")), "skipped to the managers");
  await op(manager, "alert.resolve", { aid: first.id, note: "test" });
  assert.equal((await state(a.token)).alert.state, "resolved", "the guest sees it closed");
  ok("help alert with no staff phone reachable skips to the managers; a manager can close it");

  // ---- reports: who can see and do what
  const b = await signup("Guest B");
  const at = onRoad(1500);
  const rep = await op(a.token, "report.create", { kind: "tree", note: "Across the whole track", ...at, acc: 8 });
  assert.equal(rep.status, 200);
  assert.equal((await state(a.token)).reports[0].state, "reported");
  s = await state(b.token);
  assert.deepEqual([s.reports.length, s.feed.length], [0, 0], "another guest sees nothing of an unverified report");
  assert.equal(s.guests, undefined, "a guest is never sent the guest list");
  for (const [who, token] of [["guest", b.token], ["guide", guide], ["wall screen", wall]] as const)
    assert.equal((await op(token, "report.verify", { rid: rep.id, effect: "road", how: "there" })).status, 403, `${who} cannot verify`);
  assert.equal((await api("/api/track?uid=" + a.id, b.token)).status, 403, "a guest cannot read a track");
  ok("an unverified report is private to its reporter; guests, guides and the wall screen cannot verify");

  await op(r1, "report.seen", { rid: rep.id });
  assert.equal((await state(a.token)).reports[0].state, "seen");
  const hourAgo = Date.now() - 3600_000;
  const ver = await api("/api/op", r1, { id: crypto.randomUUID(), at: hourAgo, type: "report.verify", rid: rep.id, effect: "road", how: "there" });
  assert.equal(ver.edgeIds.length, 1, "the server turns the place into one road section");
  s = await state(b.token);
  assert.equal(s.feed.length, 1);
  assert.deepEqual(Object.keys(s.feed[0]).sort(), ["at", "edgeIds", "effect", "id", "lat", "lng", "radius", "state", "type"], "the feed carries no name, note or reporter");
  assert.equal((await state(r1)).reports[0].verifiedAt, hourAgo, "a Verify made with no signal keeps its real time");
  ok("staff verify publishes it to every guest, with the road id and nothing personal; an offline Verify keeps its time");

  const twice = { id: crypto.randomUUID(), at: Date.now(), type: "report.create", kind: "flood", ...onRoad(4000), acc: 8 };
  await api("/api/op", b.token, twice);
  assert.equal((await api("/api/op", b.token, twice)).dup, true);
  assert.equal((await state(b.token)).reports.length, 1, "sent twice, stored once");
  await op(b.token, "report.create", { kind: "tree", ...onRoad(1550), acc: 8 });
  s = await state(r1);
  assert.equal(s.reports.find((r: any) => r.id === rep.id).also, 1, "a second guest's report of the same thing joins the first");
  assert.equal((await state(b.token)).reports.find((r: any) => r.type === "tree").state, "verified", "and follows its state");
  ok("a report sent twice arrives once; the same thing reported by two guests is one report");

  await op(b.token, "report.gone", { rid: rep.id });
  assert.equal((await state(b.token)).feed.length, 1, "a guest saying it is gone removes nothing");
  assert.equal((await op(b.token, "report.clear", { rid: rep.id, how: "there" })).status, 403);
  await op(r2, "report.effect", { rid: rep.id, effect: "care" });
  assert.deepEqual((await state(b.token)).feed[0].edgeIds, [], "take care blocks nothing");
  await op(r2, "report.clear", { rid: rep.id, how: "told", toldBy: "Ranger 1" });
  assert.equal((await state(b.token)).feed.length, 0);
  assert.equal((await state(a.token)).reports[0].state, "cleared");
  ok("only staff clear a report; the effect can change without clearing it");

  await op(manager, "guest.mute", { uid: b.id, on: true });
  assert.equal((await op(b.token, "report.create", { kind: "mud", ...onRoad(6000) })).error, "muted");
  assert.equal((await op(r1, "guest.mute", { uid: b.id, on: false })).status, 403, "only a manager mutes");

  // ---- help alert: escalation with nobody acknowledging, then two taps at once
  await state(r1); // a staff phone is reachable
  const help = await op(b.token, "alert.create", { kind: "lost", ...onRoad(6000), acc: 12 });
  assert.equal(help.status, 200, "a muted guest can still raise a help alert");
  assert.equal((await op(b.token, "alert.create", { kind: "lost" })).joined, true, "raised twice: joined to the open one");
  const texts = async () => (await state(manager)).alerts.find((x: any) => x.id === help.id).events.map((e: any) => e.text).join(" | ");
  assert(!(await texts()).includes("every manager"), "a reachable alert starts with staff, not managers");
  for (let i = 0; i < 14; i++) { await sleep(MIN); await state(r1); }
  const log = await texts();
  for (const step of ["2 min", "5 min", "10 min"]) assert(log.includes(step), `escalation step fired: ${step}`);
  ok("help alert nobody takes: 2, 5 and 10 minute steps fire on the server's own clock");

  const [x, y] = await Promise.all([op(r1, "alert.ack", { aid: help.id }), op(r2, "alert.ack", { aid: help.id })]);
  assert.equal(x.owner, y.owner, "both are told the same owner");
  const winner = x.owner === "Test Ranger 1" ? r1 : r2, loser = winner === r1 ? r2 : r1;
  assert.equal((await op(loser, "alert.onway", { aid: help.id })).status, 403, "the other cannot act on it");
  assert.equal((await state(b.token)).alert.owner, x.owner, "the guest sees who took it");
  ok("two staff tap “I've got it” at once: one wins, the other is told who");

  for (let i = 0; i < 24; i++) { await sleep(MIN); await state(winner); }
  s = await state(manager);
  assert((await texts()).includes("10 min with no “help on the way”"), "the owner is reminded at 10 minutes");
  assert((await texts()).includes("20 min with no “help on the way”"), "the managers are told at 20");
  assert(s.notices.some((n: any) => n.text.includes("20 min ago, nothing since")));
  ok("acknowledged then nothing: owner reminded at 10 minutes, managers told at 20");

  await op(b.token, "alert.note", { aid: help.id, text: "We got out, no help needed" });
  assert.equal((await state(b.token)).alert.state, "acked", "the guest's “no help needed” does not close it");
  await op(manager, "alert.assign", { aid: help.id, to: (await state(manager)).staff.find((p: any) => p.name === "Test Ranger 2").id });
  await op(r2, "alert.onway", { aid: help.id });
  assert.equal((await state(b.token)).alert.state, "onway");
  await op(r2, "alert.resolve", { aid: help.id, note: "Spoke to them, all fine" });
  assert.equal((await state(b.token)).alert.state, "resolved");
  ok("hand-over by a manager; only staff close an alert");

  const hurt = await op(a.token, "alert.create", { kind: "hurt", ...onRoad(800) });
  assert((await state(manager)).alerts.find((z: any) => z.id === hurt.id).events.some((e: any) => e.text.includes("Someone is hurt")));
  // Two taps arriving out of order: ranger 1's reaches the server first, but ranger 2 tapped earlier with no signal.
  await op(r1, "alert.ack", { aid: hurt.id });
  await api("/api/op", r2, { id: crypto.randomUUID(), at: Date.now() - 60_000, type: "alert.ack", aid: hurt.id });
  assert.equal((await state(manager)).alerts.find((z: any) => z.id === hurt.id).owner, "Test Ranger 2");
  await op(r2, "alert.resolve", { aid: hurt.id, note: "test" });
  ok("“someone is hurt” goes to the managers at once; the tap that really happened first keeps the alert");

  const practice = await op(manager, "alert.practice");
  await sleep(4 * MIN);
  s = await state(manager);
  const pr = s.alerts.find((z: any) => z.id === practice.id);
  assert(pr.practice && pr.events.length === 1, "a practice alert is marked as practice and never escalates");
  await op(r1, "alert.resolve", { aid: practice.id, note: "rang" });
  ok("practice alert is marked as practice everywhere and does not escalate");

  // ---- the two rule checks: 40 km/h and no off-road driving
  const t0 = Date.now() - 120_000;
  const fixes = (from: number, n: number, where: (i: number) => LatLng, speed?: number) =>
    Array.from({ length: n }, (_, i) => ({ at: t0 + (from + i) * 1000, ...where(i), acc: 6, speed }));
  // 30 km/h along the road with one wild reading, then 15 s at 60 km/h (reported by the phone)
  await op(a.token, "pos", { fixes: fixes(0, 12, (i) => onRoad(2000 + i * 8.3), 8.3).map((f, i) => (i === 5 ? { ...f, speed: 30 } : f)) });
  assert.equal((await state(manager)).flags.length, 0, "one spike is not a flag, and 30 km/h is legal");
  await op(a.token, "pos", { fixes: fixes(12, 15, (i) => onRoad(2100 + i * 16.7), 16.7) });
  s = await state(manager);
  assert.deepEqual(s.flags.map((f: any) => [f.kind, Math.round(f.peak)]), [["speed", 60]], "sustained 60 km/h is one flag");
  // speed worked out by the server when the phone gives none: 25 m a second is 90 km/h
  await op(b.token, "pos", { fixes: fixes(0, 14, (i) => onRoad(3000 + i * 25)) });
  assert.equal((await state(manager)).flags.filter((f: any) => f.kind === "speed").length, 2);
  await op(a.token, "pos", { fixes: fixes(40, 30, () => wild!, 0) });
  s = await state(manager);
  assert.equal(s.flags.filter((f: any) => f.kind === "offroad").length, 1, "off the road for 30 s is one flag");
  const out = await op(a.token, "pos", { fixes: fixes(80, 5, () => ({ lat: 0.5, lng: 37.5 }), 30) });
  assert.deepEqual([out.kept, out.outside], [0, 5], "nothing is recorded outside the reserve");
  await op(r1, "pos", { fixes: fixes(0, 30, () => wild!, 30) });
  assert.equal((await state(manager)).flags.length, 3, "staff vehicles are shown, never flagged");
  assert.equal((await api("/api/track?uid=" + a.id, r1)).fixes.length, 57);
  const fl = (await state(manager)).flags.find((f: any) => f.kind === "speed");
  const stretch = (await api("/api/flag?fid=" + fl.id, r1)).fixes;
  assert(stretch.length > 3 && stretch.every((p: any) => p.at >= fl.startAt - 60_000 && p.at <= fl.endAt + 60_000) && stretch.some((p: any) => p.kmh > 40), "a flag shows the stretch behind it");
  assert.equal((await api("/api/flag?fid=" + fl.id, a.token)).status, 403, "not to a guest");
  assert.equal(s.guests.find((g: any) => g.id === a.id).phone, "+254 700 000 001");
  assert.equal((await state(wall)).guests[0].phone, null, "the wall screen is not sent phone numbers");
  ok("40 km/h and off-road checks: sustained breaches flag once, a spike does not, nothing outside the fence, staff exempt");

  // ---- the audit trail: where was this person at time X
  const trail = await api(`/api/trail?uid=${a.id}&from=${t0 + 12_000}&to=${t0 + 26_000}`, manager);
  assert.equal(trail.fixes.length, 15, "every recorded position in the window, and none outside it");
  assert.deepEqual([trail.fixes[0].at, trail.fixes[14].at], [t0 + 12_000, t0 + 26_000]);
  assert(Math.abs(trail.fixes[3].kmh - 60) < 1, "each with its speed");
  const r1Id = (await state(manager)).staff.find((x: any) => x.name === "Test Ranger 1").id;
  assert.equal((await api(`/api/trail?uid=${r1Id}&from=${t0}&to=${t0 + 60_000}`, manager)).fixes.length, 30, "staff are on the trail too");
  assert.equal((await api(`/api/trail?uid=${a.id}&from=${t0}&to=${t0 + 60_000}`, r1)).status, 403, "managers only");
  assert.equal((await api(`/api/trail?uid=${a.id}&from=${t0}&to=${t0 + 60_000}`, a.token)).status, 403);
  assert((await state(manager)).history.some((e: any) => e.kind === "audit" && e.text.includes("Guest A")), "looking at a trail is written in the history");
  // export for an investigation
  assert.equal((await api("/api/export", r1, { reason: "Poaching investigation, case 12", from: t0, to: t0 + 120_000 })).status, 403, "managers only");
  assert.equal((await api("/api/export", manager, { reason: "why not", from: t0, to: t0 + 120_000 })).error, "reason-needed");
  const exp = await api("/api/export", manager, { reason: "Poaching investigation, case 12", from: t0, to: t0 + 120_000 });
  assert(exp.rows.length > 80 && exp.people.some((p: any) => p.name === "Guest A" && p.vehicleReg === "KAA 001A") && exp.people.some((p: any) => p.role === "ranger"), "everyone's positions, with who they are");
  const one = await api("/api/export", manager, { reason: "Poaching investigation, case 12", from: t0, to: t0 + 120_000, who: [a.id] });
  assert(one.people.length === 1 && one.rows.every((r: any) => r.userId === a.id), "or of the people named only");
  assert.equal((await state(manager)).history.filter((e: any) => e.ref === "export" && e.text.includes("Reason: Poaching investigation, case 12")).length, 2, "each export is in the history with its reason");

  // kept for two weeks, then deleted
  const c = await signup("Guest C");
  const DAY = 86400_000, stale = Date.now() - 15 * DAY, recent = Date.now() - 13 * DAY;
  await op(c.token, "pos", { fixes: [0, 1, 2].map((i) => ({ at: stale + i * 1000, ...onRoad(1000 + i * 8), acc: 6 })) });
  await op(c.token, "pos", { fixes: [0, 1].map((i) => ({ at: recent + i * 1000, ...onRoad(1100 + i * 8), acc: 6 })) });
  await sleep(600);
  const kept = (await api(`/api/trail?uid=${c.id}&from=${Date.now() - 20 * DAY}&to=${Date.now()}`, manager)).fixes;
  assert.deepEqual(kept.map((f: any) => f.at), [recent, recent + 1000], "positions older than 14 days are gone, newer ones stay");
  ok("audit trail and export: every position by the clock, managers only, each look and each export logged with its reason, deleted after two weeks");

  // ---- report ageing
  await op(manager, "guest.mute", { uid: b.id, on: false });
  const old = await op(b.token, "report.create", { kind: "mud", ...onRoad(7000) });
  for (let i = 0; i < 50; i++) { await sleep(MIN); }
  s = await state(manager);
  const aged = s.reports.find((r: any) => r.id === old.id).events.map((e: any) => e.text).join(" | ");
  assert(aged.includes("15 min unseen") && aged.includes("45 min unseen"), "an unseen report is chased at 15 and 45 minutes");
  assert.equal(s.reports.find((r: any) => r.id === old.id).state, "reported", "and is never removed by the clock");
  ok("a report nobody looks at is chased at 15 and 45 minutes, and never removed");

  console.log(`\n${passed} checks passed`);
} finally {
  server.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}

/**
 * PROOF OF CONCEPT — test data for the staff console: four made-up guest vehicles drive the reserve for about
 * 90 seconds against the server that is already running, so a manager has something to look at.
 *
 *   npm run poc:scenario            one speeds, one leaves the road, two send road reports
 *   npm run poc:scenario -- help    the same, and one of them asks for help (the alarm rings on staff screens)
 *
 * Each run adds four new guests. Clear them from Check-in ("has left"), or delete tools/poc/data/ to start again.
 */
import crypto from "node:crypto";
import { createRoadNetwork } from "../../src/data/roads.gis";
import { insideReserve } from "../../src/data/boundary";
import { poseAlong } from "../../src/lib/sim";
import { distanceMeters, type LatLng } from "../../src/lib/geo";

const BASE = `http://127.0.0.1:${process.env.POC_PORT ?? 8787}`;
const WITH_HELP = process.argv.includes("help");
const SECONDS = 90;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = async (path: string, body: unknown, token?: string) => {
  const r = await fetch(BASE + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  const out = (await r.json()) as Record<string, unknown>;
  if (!r.ok) throw new Error(`${path} refused: ${JSON.stringify(out)}`);
  return out;
};

const net = createRoadNetwork();
const road = (from: string, to: string) => {
  const r = net.route(from, to);
  if (!r) throw new Error(`no road from ${from} to ${to}`);
  return r;
};
/** The nearest spot inside the fence that is well away from any road. */
function wildNear(p: LatLng): LatLng {
  let best: LatLng | null = null, d = Infinity;
  for (let lat = -0.31; lat < -0.09; lat += 0.002) for (let lng = 36.85; lng < 37.0; lng += 0.002) {
    const q = { lat, lng };
    const x = distanceMeters(p, q);
    if (x < d && insideReserve(q) && (net.nearestRoadPoint(q)?.gapM ?? 0) > 250) { best = q; d = x; }
  }
  if (!best) throw new Error("no off-road spot found");
  return best;
}

interface Car {
  name: string; reg: string; people: number; stay: "day" | "lodge"; lodge?: string;
  path: LatLng[]; startM: number;
  /** km/h at second t. */
  kmh: (t: number) => number;
  /** From this second the vehicle leaves the road. */
  leaveAt?: number;
  /** Things the guest sends, by second. */
  sends?: { at: number; type: string; body: Record<string, unknown>; say: string }[];
}
const cars: Car[] = [
  { name: "Wanjiru Kamau (test)", reg: "KCA 214B", people: 2, stay: "lodge", lodge: "Solio Lodge", path: road("gate", "lodge").path, startM: 300, kmh: () => 30,
    sends: [{ at: 20, type: "report.create", body: { kind: "tree", note: "Tree down across the track, cannot get past" }, say: "new report: fallen tree" }] },
  { name: "Otieno family (test)", reg: "KDG 880X", people: 5, stay: "day", path: road("gate", "rhinogate").path, startM: 2500, kmh: (t) => (t >= 15 && t < 45 ? 62 : 35) },
  { name: "Mueller party (test)", reg: "KBZ 407K", people: 4, stay: "day", path: road("orphanage", "kingfisher").path, startM: 800, kmh: () => 25, leaveAt: 30 },
  { name: "Achieng Odhiambo (test)", reg: "KCY 551D", people: 3, stay: "day", path: road("choroa", "naribo").path, startM: 400, kmh: (t) => (t < 40 ? 20 : 0),
    sends: [
      { at: 45, type: "report.create", body: { kind: "mud", note: "Deep mud, we nearly got stuck" }, say: "new report: muddy terrain" },
      ...(WITH_HELP ? [{ at: 65, type: "alert.create", body: { kind: "stuck" }, say: "help alert: stuck" }] : []),
    ] },
];

await fetch(`${BASE}/api/health`).catch(() => { console.error(`The proof of concept is not running (${BASE}). Start it with: npm run poc`); process.exit(1); });

const live = await Promise.all(cars.map(async (c, i) => {
  const g = { id: crypto.randomUUID(), token: crypto.randomBytes(32).toString("hex"), name: c.name, phone: `+254 700 000 10${i}`, people: c.people, vehicleReg: c.reg, stay: c.stay, lodge: c.lodge ?? "", terms: true, at: Date.now() };
  await post("/api/signup", g);
  return { c, token: g.token, m: c.startM, pos: poseAlong(c.path, c.startM).pos, wild: null as LatLng | null };
}));
console.log(`Four test vehicles are driving for ${SECONDS} seconds. Watch the staff console.`);

for (let t = 0; t <= SECONDS; t++) {
  await Promise.all(live.map(async (v) => {
    const speed = v.c.kmh(t) / 3.6; // metres a second
    if (v.c.leaveAt !== undefined && t >= v.c.leaveAt) {
      v.wild ??= wildNear(v.pos);
      const left = distanceMeters(v.pos, v.wild), step = Math.min(speed, left);
      if (left > 1) v.pos = { lat: v.pos.lat + ((v.wild.lat - v.pos.lat) * step) / left, lng: v.pos.lng + ((v.wild.lng - v.pos.lng) * step) / left };
    } else {
      v.m += speed;
      v.pos = poseAlong(v.c.path, v.m).pos;
    }
    const op = (type: string, body: Record<string, unknown>) => post("/api/op", { id: crypto.randomUUID(), at: Date.now(), type, ...body }, v.token);
    await op("pos", { fixes: [{ at: Date.now(), lat: v.pos.lat, lng: v.pos.lng, acc: 8, speed }] });
    for (const s of v.c.sends ?? []) if (s.at === t) { await op(s.type, { ...s.body, lat: v.pos.lat, lng: v.pos.lng, acc: 8 }); console.log(`  ${String(t).padStart(2)} s  ${v.c.name}, ${s.say}`); }
    if (v.c.leaveAt === t) console.log(`  ${String(t).padStart(2)} s  ${v.c.name} leaves the road`);
  }));
  if (t === 15) console.log("  15 s  Otieno family (test) speeds up to 62 km/h");
  await sleep(1000);
}
console.log("Done. The vehicles stay on the map where they stopped.");

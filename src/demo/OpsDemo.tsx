/**
 * DEMO ONLY — the ops console as Solio's staff might see it, with made-up guests on the real
 * map and road network. No backend, nothing saved, nothing sent. Opened from ops-demo.html in
 * dev; not part of the production build (vite builds index.html only).
 */

import { useEffect, useRef, useState, type FormEvent } from "react";
import maplibregl from "maplibre-gl";
import type { GeoJSONSource, Map as MLMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import tilesMeta from "../assets/tiles-meta.json";
import { BOUNDS, toDisplay } from "../components/ReserveMap";
import { createRoadNetwork } from "../data/roadSource";
import { POIS } from "../data/pois";
import { WATER_CROSSINGS, type WaterCrossing } from "../data/waterCrossings";
import { distanceMeters, formatDistance, insidePolygon, pointToPathMeters, type LatLng } from "../lib/geo";
import { poseAlong } from "../lib/sim";
import type { RoadNetwork } from "../lib/routing";
import { CORE_FORDS, GUESTS, SEED_HISTORY, START_MIN, type Guest, type Vehicle } from "./scenario";
import "./ops-demo.css";

type CrossState = "open" | "caution" | "closed";
type Restricted = Exclude<CrossState, "open">;
type Ring = [number, number][]; // display coordinates, ready to draw
/** One thing staff have restricted: a single road section, or every road inside an area. */
interface Restriction { id: number; label: string; state: Restricted; reason: string; edgeIds: number[]; ring?: Ring }
interface SavedArea { name: string; edgeIds: number[]; ring: Ring }
type Tab = "guests" | "crossings" | "notices" | "checkin" | "closeout" | "settings" | "history";
type RoadMode = "area" | "draw" | "road";
type Role = "manager" | "guide";
/** Something staff sent out: a road change, a notice, a message, or a re-route it caused on one phone. */
interface Sent { min: number; text: string; kind: "road" | "notice" | "msg" | "reroute"; to?: string; urgent?: boolean }
interface Log { min: number; who: string; text: string }

const ROAD_REASONS = ["Soft ground", "Flooded", "Fallen tree", "Stuck vehicle", "Works", "Other"];
const RADII = [500, 1000, 2000, 3000];
const STATE_LABEL: Record<CrossState, string> = { open: "Normal cars OK", caution: "4×4 only", closed: "Fully blocked" };
const SPEED_M_PER_MIN = 420; // ~25 km/h
const PLAN_SPEED_M_PER_MIN = 250; // ~15 km/h, a typical game-drive pace, for "if still on plan" estimates
const TICK_MS = 250;
const MIN_PER_TICK = 0.125; // 30x: one real second = 30 demo seconds
const GATES_CLOSE_MIN = 17 * 60; // gate hours 06:30 to 17:00
/** Staff vehicles (made up), placed along real roads. */
const RANGERS = [
  { id: "r1", name: "Ranger 1", from: "gate", to: "choroa", frac: 0.5 },
  { id: "r2", name: "Ranger 2", from: "rhinogate", to: "kingfisher", frac: 0.3 },
];

const [BW, BS, BE, BN] = BOUNDS as [number, number, number, number];
// The guest app's max bounds hug the tall poster, which stops a wide screen zooming out far
// enough to see all of it. The demo allows generous side room instead.
const DEMO_MAX_BOUNDS: [[number, number], [number, number]] = [
  [BW - (BE - BW) * 2, BS - (BN - BS) * 0.15],
  [BE + (BE - BW) * 2, BN + (BN - BS) * 0.15],
];

// Map taps arrive in the artwork's display grid. Over the reserve that grid is, near enough,
// a straight-line transform of lng/lat, so invert it from three samples.
const fromDisplay = (() => {
  const o = { lng: 36.92, lat: -0.2 }; const h = 0.01;
  const d0 = toDisplay(o.lng, o.lat); const dx = toDisplay(o.lng + h, o.lat); const dy = toDisplay(o.lng, o.lat + h);
  const a = (dx[0] - d0[0]) / h, b = (dy[0] - d0[0]) / h, c = (dx[1] - d0[1]) / h, d = (dy[1] - d0[1]) / h;
  const det = a * d - b * c;
  return (x: number, y: number): LatLng => {
    const u = x - d0[0], v = y - d0[1];
    return { lng: o.lng + (d * u - b * v) / det, lat: o.lat + (-c * u + a * v) / det };
  };
})();

const fmt = (min: number) => {
  const m = Math.floor(min);
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const pairKey = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);
const PAIR_TO_CROSSING = new Map<string, string>();
for (const w of WATER_CROSSINGS) for (const [a, b] of w.edges) PAIR_TO_CROSSING.set(pairKey(a, b), w.key);
const poiName = (nodeId?: string) => POIS.find((p) => p.nodeId === nodeId)?.name ?? "the reserve";

const INITIAL_STATES: Record<string, CrossState> = Object.fromEntries(
  WATER_CROSSINGS.map((w) => [w.key, w.kind === "bridge" || CORE_FORDS.includes(w.key) ? "open" : "caution"]),
);

// shortcut: reads and masks the network's private adjacency, fine for a demo; the real build
// does this inside RoadNetwork's search and keys roads by stable ids (Crossing Control C3,
// whole-road registry). Edge ids here are the runtime index, which the real build must not use.
type RawAdj = Map<string, { to: string; edgeId: number; geom: LatLng[]; distanceM: number }[]>;
const rawAdj = (n: RoadNetwork) => (n as unknown as { adj: RawAdj }).adj;

const netCache = new Map<string, RoadNetwork>();
function netWithout(blocked: readonly number[]): RoadNetwork {
  const id = [...new Set(blocked)].sort((x, y) => x - y).join(",");
  let net = netCache.get(id);
  if (!net) {
    net = createRoadNetwork();
    const set = new Set(blocked);
    const adj = rawAdj(net);
    for (const [node, links] of adj) adj.set(node, links.filter((l) => !set.has(l.edgeId)));
    netCache.set(id, net);
  }
  return net;
}
const BASE_NET = netWithout([]);

interface Edge { id: number; geom: LatLng[]; lengthM: number; crossing?: string }
const EDGES = new Map<number, Edge>();
const CROSSING_EDGES = new Map<string, number[]>();
for (const [a, links] of rawAdj(BASE_NET)) {
  for (const l of links) {
    if (EDGES.has(l.edgeId)) continue;
    const crossing = PAIR_TO_CROSSING.get(pairKey(a, l.to));
    EDGES.set(l.edgeId, { id: l.edgeId, geom: l.geom, lengthM: l.distanceM, crossing });
    if (crossing) CROSSING_EDGES.set(crossing, [...(CROSSING_EDGES.get(crossing) ?? []), l.edgeId]);
  }
}
const nearestPoi = (at: LatLng) => {
  let best = POIS[0]; let bestD = Infinity;
  for (const p of POIS) { const n = BASE_NET.node(p.nodeId); if (!n) continue; const d = distanceMeters(at, n); if (d < bestD) { bestD = d; best = p; } }
  return best.name;
};
// Any road that enters the area at all is restricted: nothing may cut through it.
const edgesInCircle = (centre: LatLng, radiusM: number) =>
  [...EDGES.values()].filter((e) => pointToPathMeters(centre, e.geom) <= radiusM).map((e) => e.id);
// shortcut: a road counts as entering a drawn outline when one of its points (or a midpoint
// between two) is inside; the real build intersects the geometry properly.
const edgesInOutline = (pts: LatLng[]) =>
  [...EDGES.values()].filter((e) => e.geom.some((p, i) =>
    insidePolygon(p, pts) || (i > 0 && insidePolygon({ lat: (p.lat + e.geom[i - 1].lat) / 2, lng: (p.lng + e.geom[i - 1].lng) / 2 }, pts)))).map((e) => e.id);
const circleRing = (c: LatLng, radiusM: number): Ring =>
  Array.from({ length: 49 }, (_, k) => {
    const t = (k / 48) * 2 * Math.PI;
    return toDisplay(c.lng + (radiusM * Math.sin(t)) / 111320, c.lat + (radiusM * Math.cos(t)) / 110574);
  });
const outlineRing = (pts: LatLng[]): Ring => [...pts, pts[0]].map((p) => toDisplay(p.lng, p.lat));
const centreOf = (pts: LatLng[]): LatLng => ({ lat: pts.reduce((t, p) => t + p.lat, 0) / pts.length, lng: pts.reduce((t, p) => t + p.lng, 0) / pts.length });
/** Strictest status per road section across every restriction in force. */
const roadsOf = (rs: Restriction[]): Record<number, Restricted> => {
  const out: Record<number, Restricted> = {};
  for (const r of rs) for (const id of r.edgeIds) if (out[id] !== "closed") out[id] = r.state;
  return out;
};

function blockedFor(states: Record<string, CrossState>, roads: Record<number, Restricted>, vehicle: Vehicle, normalCarsBarred: boolean): number[] {
  const out: number[] = [];
  for (const w of WATER_CROSSINGS) {
    const st = states[w.key];
    if (st === "closed" || (vehicle === "normal" && (st === "caution" || (normalCarsBarred && w.kind === "ford")))) {
      out.push(...(CROSSING_EDGES.get(w.key) ?? []));
    }
  }
  for (const [id, st] of Object.entries(roads)) {
    if (st === "closed" || vehicle === "normal") out.push(Number(id));
  }
  return out;
}

/** ok: on the way · back: no way there for this vehicle, turned back · exit: was inside a
 *  restricted area when it was set, guided out the shortest way · held: no way out at all */
interface Drive { path: LatLng[]; totalM: number; mode: "ok" | "back" | "exit" | "held"; then?: "on" | "back" }

/** Route from a position to a place under the vehicle's rules, or null. Never through a restriction. */
function strictRoute(pos: LatLng, destNode: string, blocked: number[]): { path: LatLng[]; totalM: number } | null {
  const net = netWithout(blocked);
  const snap = net.nearestRoadPoint(pos);
  const r = snap ? net.routeFrom(snap, destNode) : null;
  return r && r.path.length > 1 ? { path: r.path, totalM: r.totalM } : null;
}

/** The drive a guest's sat nav would now give. */
function driveFrom(pos: LatLng, destNode: string, homeNode: string | undefined, blocked: number[]): Drive {
  const here = BASE_NET.nearestRoadPoint(pos);
  if (here && blocked.includes(here.edgeId)) {
    // Already on a restricted road: leave by the shortest way to a point the rules allow a way on from.
    const masked = netWithout(blocked);
    const exits = BASE_NET.allNodes()
      .map((n) => ({ id: n.id, r: BASE_NET.routeFrom(here, n.id) }))
      .filter((x): x is { id: string; r: NonNullable<typeof x.r> } => !!x.r && x.r.path.length > 1)
      .sort((x, y) => x.r.totalM - y.r.totalM);
    for (const x of exits.slice(0, 80)) {
      for (const [target, then] of [[destNode, "on"], [homeNode, "back"]] as const) {
        if (!target) continue;
        const onward = x.id === target ? { path: [] as LatLng[], totalM: 0 } : masked.route(x.id, target);
        if (!onward) continue;
        return { path: [...x.r.path, ...onward.path.slice(1)], totalM: x.r.totalM + onward.totalM, mode: "exit", then };
      }
    }
    return { path: [pos, pos], totalM: 0, mode: "held" };
  }
  const on = strictRoute(pos, destNode, blocked);
  if (on) return { ...on, mode: "ok" };
  const back = homeNode ? strictRoute(pos, homeNode, blocked) : null;
  if (back) return { ...back, mode: "back" };
  return { path: [pos, pos], totalM: 0, mode: "held" };
}

/** Where each guest was last known to be, from the scenario's drive and fraction. */
function initialPosition(g: Guest): LatLng | null {
  if (!g.from || !g.to) return null;
  const r = BASE_NET.route(g.from, g.to);
  if (!r) return BASE_NET.node(g.from) ?? null;
  return poseAlong(r.path, (g.frac ?? 0) * r.totalM).pos;
}
const rangerPos = (r: (typeof RANGERS)[number]): LatLng => {
  const route = BASE_NET.route(r.from, r.to)!;
  return poseAlong(route.path, r.frac * route.totalM).pos;
};
/** By road from each staff vehicle to a point; nearest first. */
const rangersTo = (at: LatLng) => RANGERS.map((r) => {
  const snap = BASE_NET.nearestRoadPoint(rangerPos(r));
  const route = snap ? BASE_NET.routeFrom(snap, BASE_NET.nearestNode(at).id) : null;
  return { ...r, m: route ? route.totalM : distanceMeters(rangerPos(r), at) };
}).sort((x, y) => x.m - y.m);

export default function OpsDemo() {
  const [guests, setGuests] = useState<Guest[]>(GUESTS);
  const [states, setStates] = useState<Record<string, CrossState>>(INITIAL_STATES);
  const [beforeWet, setBeforeWet] = useState<Record<string, CrossState> | null>(null);
  const [now, setNow] = useState(START_MIN);
  const [paused, setPaused] = useState(false);
  const [tab, setTab] = useState<Tab>("guests");
  const [role, setRole] = useState<Role>("manager");
  const [selGuest, setSelGuest] = useState<string | null>(null);
  const [selCrossing, setSelCrossing] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sent, setSent] = useState<Sent[]>([]);
  const [history, setHistory] = useState<Log[]>(SEED_HISTORY);
  const [lastChange, setLastChange] = useState<string | null>(null);
  const [restrictions, setRestrictions] = useState<Restriction[]>([]);
  const roads = roadsOf(restrictions);
  const [names, setNames] = useState<Record<string, string>>({});
  const [renaming, setRenaming] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedArea[]>([]);
  const [roadMode, setRoadMode] = useState<RoadMode>("area");
  const [selRoad, setSelRoad] = useState<number | null>(null);
  const [areaCentre, setAreaCentre] = useState<LatLng | null>(null);
  const [areaRadius, setAreaRadius] = useState(1000);
  const [outline, setOutline] = useState<LatLng[]>([]);
  const [savedSel, setSavedSel] = useState<number | null>(null);
  const [trustH, setTrustH] = useState(24);
  const [allowNormal, setAllowNormal] = useState(true);
  const [season, setSeason] = useState<{ from: string; to: string } | null>(null);
  const [escalateMin, setEscalateMin] = useState(5);
  const [dayClosed, setDayClosed] = useState<number | null>(null);

  const me = role === "manager" ? "Callan (manager)" : "Guide";
  const today = new Date().toISOString().slice(0, 10);
  const seasonActive = !!season && season.from <= today && today <= season.to;
  const normalCarsBarred = !allowNormal || seasonActive;

  const crossingName = (w: WaterCrossing) => names[w.key] ?? (w.kind === "bridge" ? w.name : `Ford ${w.key}`);
  /** Until Solio gives a ford its own name, say roughly where it is. */
  const crossingHint = (w: WaterCrossing) => (w.kind === "bridge" || names[w.key] ? "" : `near ${nearestPoi(w.at)}`);

  // What is picked on the map right now, ready to restrict.
  const picked: { edgeIds: number[]; ring?: Ring; at?: LatLng; saved?: SavedArea } =
    savedSel !== null ? { edgeIds: saved[savedSel].edgeIds, ring: saved[savedSel].ring, saved: saved[savedSel] }
    : roadMode === "road" ? (selRoad !== null ? { edgeIds: [selRoad], at: EDGES.get(selRoad)!.geom[Math.floor(EDGES.get(selRoad)!.geom.length / 2)] } : { edgeIds: [] })
    : roadMode === "area" ? (areaCentre ? { edgeIds: edgesInCircle(areaCentre, areaRadius), ring: circleRing(areaCentre, areaRadius), at: areaCentre } : { edgeIds: [] })
    : outline.length >= 3 ? { edgeIds: edgesInOutline(outline), ring: outlineRing(outline), at: centreOf(outline) } : { edgeIds: [] };
  const clearPick = () => { setSelRoad(null); setAreaCentre(null); setOutline([]); setSavedSel(null); };

  // Positions: fixed for quiet guests, advancing for live ones.
  const [pos, setPos] = useState<Record<string, LatLng>>(() => {
    const p: Record<string, LatLng> = {};
    for (const g of GUESTS) { const at = initialPosition(g); if (at && !g.returned) p[g.id] = at; }
    return p;
  });
  const posRef = useRef(pos);
  posRef.current = pos;
  const [drives, setDrives] = useState<Record<string, Drive & { doneM: number }>>({});
  const drivesRef = useRef(drives);
  drivesRef.current = drives;

  const log = (text: string, who = me) => setHistory((h) => [...h, { min: now, who, text }]);
  const send = (...items: Omit<Sent, "min">[]) => setSent((s) => [...s, ...items.map((i) => ({ ...i, min: now }))]);

  /** Re-plan every live guest under the given rules. Returns the guests whose drive changed. */
  const replan = (st: Record<string, CrossState>, rd: Record<number, Restricted>, barred: boolean): Guest[] => {
    const changed: Guest[] = [];
    const next: Record<string, Drive & { doneM: number }> = {};
    for (const g of guests) {
      if (g.signal !== "live" || !g.to || g.returned) continue;
      const at = posRef.current[g.id];
      if (!at) continue;
      const dest = BASE_NET.node(g.to);
      const arrived = !!dest && distanceMeters(at, dest) < 60;
      const d: Drive = arrived ? { path: [at, at], totalM: 0, mode: "ok" } : driveFrom(at, g.to, g.from, blockedFor(st, rd, g.vehicle, barred));
      const old = drivesRef.current[g.id];
      if (old && (old.mode !== d.mode || Math.abs(old.totalM - old.doneM - d.totalM) > 150)) changed.push(g);
      next[g.id] = { ...d, doneM: 0 };
    }
    setDrives(next);
    return changed;
  };
  useEffect(() => { replan(states, roads, normalCarsBarred); /* first plan */ }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The demo clock.
  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => {
      setNow((n) => n + MIN_PER_TICK);
      const cur = drivesRef.current;
      const nextPos: Record<string, LatLng> = {};
      const nextDrives: typeof cur = {};
      for (const [id, d] of Object.entries(cur)) {
        const doneM = Math.min(d.totalM, d.doneM + SPEED_M_PER_MIN * MIN_PER_TICK);
        nextDrives[id] = { ...d, doneM };
        nextPos[id] = poseAlong(d.path, doneM).pos;
      }
      setDrives(nextDrives);
      setPos((p) => ({ ...p, ...nextPos }));
    }, TICK_MS);
    return () => clearInterval(t);
  }, [paused]);

  // ---- derived status ------------------------------------------------------
  const out = guests.filter((g) => !g.returned);
  const unreached = out.filter((g) => g.signal === "none" || g.signal === "stale").length;
  const reachable = out.filter((g) => g.signal === "live").length;
  const lastContact = (g: Guest) => g.lastSeenMin ?? g.checkedInMin;

  const nearRestricted = (g: Guest): WaterCrossing | null => {
    if (g.vehicle !== "normal" || g.signal !== "stale") return null;
    const at = pos[g.id];
    if (!at) return null;
    let best: WaterCrossing | null = null;
    let bestD = 800;
    for (const w of WATER_CROSSINGS) {
      if (states[w.key] === "open" && !(normalCarsBarred && w.kind === "ford")) continue;
      const d = distanceMeters(at, w.at);
      if (d < bestD) { bestD = d; best = w; }
    }
    return best;
  };

  /** An alert nobody has picked up yet, and when it was raised. */
  const openAlert = (g: Guest): { sinceMin: number; what: string } | null => {
    if (g.returned) return null;
    if (g.sos && !g.sos.acked) return { sinceMin: g.sos.atMin, what: "Stuck, needs assistance" };
    if (g.plan && now > g.plan.dueMin + 15 && g.signal !== "live" && !g.overdueAck) return { sinceMin: g.plan.dueMin + 15, what: "Overdue" };
    return null;
  };
  const alerts = guests.map((g) => ({ g, a: openAlert(g) })).filter((x): x is { g: Guest; a: { sinceMin: number; what: string } } => !!x.a)
    .sort((x, y) => x.a.sinceMin - y.a.sinceMin);

  const status = (g: Guest): { level: "alert" | "warn" | "ok" | "quiet"; text: string } => {
    if (g.returned) return { level: "quiet", text: g.stay === "lodge" ? `Back at the lodge ${fmt(g.returnedMin ?? now)}` : `Left the reserve ${fmt(g.returnedMin ?? now)}` };
    if (g.sos && !g.sos.acked) return { level: "alert", text: `Stuck, needs assistance · sent ${fmt(g.sos.atMin)}` };
    if (g.plan && now > g.plan.dueMin + 15 && g.signal !== "live") {
      const late = `Overdue by ${Math.round(now - g.plan.dueMin)} min · due back ${fmt(g.plan.dueMin)}`;
      return g.overdueAck ? { level: "warn", text: `${late} · being handled${g.helper ? `, ${g.helper} sent` : ""}` } : { level: "alert", text: late };
    }
    if (g.sos?.acked) return { level: "warn", text: `Stuck · acknowledged ${g.helper ? `· ${g.helper} sent` : "· guest told Solio has seen it"}` };
    const near = nearRestricted(g);
    if (near) return { level: "warn", text: `Normal car last seen near ${crossingName(near)} (${STATE_LABEL[states[near.key] === "open" ? "caution" : states[near.key]].toLowerCase()})` };
    if (g.signal === "live") {
      const d = drives[g.id];
      const car = g.vehicle === "normal" ? "a normal car" : "any vehicle";
      if (d?.mode === "held") return { level: "alert", text: `Live · shut in: no way out for ${car} without crossing a restriction · told to wait and call the lodge` };
      if (d?.mode === "exit" && d.doneM < d.totalM) return { level: "warn", text: `Live · was inside the area when it was restricted · being guided out the shortest way, then ${d.then === "on" ? `on to ${poiName(g.to)}` : `back to ${poiName(g.from)}`}` };
      if (d?.mode === "back") return { level: "warn", text: `Live · no way to ${poiName(g.to)} for ${car} now · sat nav has turned them back to ${poiName(g.from)}` };
      if (d && d.doneM >= d.totalM) return { level: "ok", text: `Live · at ${poiName(d.then === "back" ? g.from : g.to)}` };
      return { level: "ok", text: `Live · heading to ${poiName(g.to)}` };
    }
    if (g.signal === "stale") return { level: "quiet", text: `Last seen ${Math.round(now - (g.lastSeenMin ?? now))} min ago` };
    if (g.signal === "none") return { level: "quiet", text: `No live position · plan filed, due back ${fmt(g.plan?.dueMin ?? 0)}` };
    if (g.signal === "unshared") return { level: "quiet", text: "On the reserve · location not shared" };
    return { level: "quiet", text: "Checked in · app not opened yet" };
  };

  const order = { alert: 0, warn: 1, ok: 2, quiet: 3 };
  const q = search.trim().toLowerCase();
  const matches = (g: Guest) => !q || [g.party, g.car, g.phone, g.vehicle === "normal" ? "normal car" : "4x4"].some((t) => t.toLowerCase().includes(q));
  const sorted = out.filter(matches).sort((a, b) => order[status(a).level] - order[status(b).level]);
  const attention = sorted.filter((g) => ["alert", "warn"].includes(status(g).level));
  const others = sorted.filter((g) => !["alert", "warn"].includes(status(g).level));

  /** For a guest who is not reporting: the rest of their planned route from where they were last
   *  known, and an honest estimate of where they would be now if they simply kept driving it. */
  const planOf = (g: Guest) => {
    if (g.signal === "live" || !g.to || g.returned) return null;
    const at = pos[g.id];
    if (!at) return null;
    const r = strictRoute(at, g.to, blockedFor(states, roads, g.vehicle, normalCarsBarred)) ?? strictRoute(at, g.to, []);
    if (!r) return null;
    const doneM = (now - lastContact(g)) * PLAN_SPEED_M_PER_MIN;
    return { path: r.path, arriveMin: lastContact(g) + r.totalM / PLAN_SPEED_M_PER_MIN, estimate: g.sos || doneM >= r.totalM ? null : poseAlong(r.path, doneM).pos };
  };

  // ---- actions -------------------------------------------------------------
  /** One road-rules change: apply it, re-plan live guests, tell their phones, record it. */
  const change = (short: string, next: { states?: Record<string, CrossState>; restrictions?: Restriction[]; barred?: boolean }, reroute = true) => {
    if (next.states) setStates(next.states);
    if (next.restrictions) setRestrictions(next.restrictions);
    const changed = reroute ? replan(next.states ?? states, roadsOf(next.restrictions ?? restrictions), next.barred ?? normalCarsBarred) : [];
    send({ kind: "road", text: short }, ...changed.map((g) => ({ kind: "reroute" as const, to: g.id, text: `Route changed. ${short}.` })));
    const n = changed.length;
    setLastChange(`${short} at ${fmt(now)}. ${reroute ? `${n} ${n === 1 ? "vehicle" : "vehicles"} re-routed${n ? ` (${changed.map((g) => g.party).join(", ")})` : ""}` : "Guests are offered shorter routes; nobody is re-routed automatically"} · ${unreached} ${unreached === 1 ? "phone has" : "phones have"} not received it yet (no signal).`);
    log(short);
  };

  const setCrossing = (w: WaterCrossing, s: CrossState) => {
    if (states[w.key] === s) return;
    change(`${crossingName(w)} is now ${STATE_LABEL[s].toLowerCase()}`, { states: { ...states, [w.key]: s } }, s !== "open");
  };

  const restrict = (state: Restricted, reason: string) => {
    if (picked.edgeIds.length === 0) return;
    const km = formatDistance(picked.edgeIds.reduce((t, id) => t + EDGES.get(id)!.lengthM, 0));
    const label = picked.saved ? picked.saved.name
      : picked.ring ? `Area near ${nearestPoi(picked.at!)} · ${picked.edgeIds.length} road sections, ${km}`
      : `Road near ${nearestPoi(picked.at!)} · ${km}`;
    const r: Restriction = { id: Date.now(), label, state, reason, edgeIds: picked.edgeIds, ring: picked.ring };
    change(`${label}: ${STATE_LABEL[state].toLowerCase()} (${reason.toLowerCase()})`, { restrictions: [...restrictions, r] });
    clearPick();
  };
  const lift = (r: Restriction) => change(`${r.label}: restriction lifted`, { restrictions: restrictions.filter((x) => x.id !== r.id) }, false);

  /** Before a restriction is applied: which places it would cut off from the main gate. */
  const impact = (edgeIds: number[]): string => {
    const lost = (vehicle: Vehicle, extra: number[]) => {
      const base = blockedFor(states, roads, vehicle, normalCarsBarred);
      const before = netWithout(base); const after = netWithout([...base, ...extra]);
      return POIS.filter((p) => p.nodeId !== "gate" && before.route("gate", p.nodeId) && !after.route("gate", p.nodeId)).map((p) => p.name);
    };
    const all = lost("4x4", edgeIds);
    const normal = lost("normal", edgeIds).filter((n) => !all.includes(n));
    const ids = new Set(edgeIds);
    const inside = out.filter((g) => g.signal === "live" && pos[g.id] && ids.has(BASE_NET.nearestRoadPoint(pos[g.id])?.edgeId ?? -1)).map((g) => g.party);
    const onRoute = out.filter((g) => g.signal === "live" && !inside.includes(g.party) && drives[g.id]?.path.some((pt) => edgeIds.some((id) => pointToPathMeters(pt, EDGES.get(id)!.geom) < 15))).map((g) => g.party);
    return [
      all.length ? `Blocked for everyone, nobody can reach ${all.join(", ")} from the Main Gate.` : "",
      normal.length ? `Blocked or 4×4 only, normal cars ${all.length ? "also " : ""}lose ${normal.join(", ")}.` : "",
      !all.length && !normal.length ? "Every place stays reachable another way." : "",
      inside.length ? `Inside it right now: ${inside.join(", ")} (they will be guided out).` : "",
      onRoute.length ? `Heading through it: ${onRoute.join(", ")}.` : "",
      !inside.length && !onRoute.length ? "No vehicle is in it or heading through it right now." : "",
    ].filter(Boolean).join(" ");
  };

  const toggleWet = () => {
    if (beforeWet) {
      setBeforeWet(null);
      change("Wet conditions switched off", { states: beforeWet }, false);
    } else {
      const next = { ...states };
      for (const w of WATER_CROSSINGS) if (w.kind === "ford" && next[w.key] === "open") next[w.key] = "caution";
      setBeforeWet(states);
      change("Wet conditions on: every ford is 4×4 only", { states: next });
    }
  };

  const setNormalRule = (allow: boolean, s: typeof season, text: string) => {
    setAllowNormal(allow); setSeason(s);
    const barred = !allow || (!!s && s.from <= today && today <= s.to);
    change(text, { barred }, barred);
  };

  const patchGuest = (id: string, patch: Partial<Guest>) =>
    setGuests((gs) => gs.map((g) => (g.id === id ? { ...g, ...patch } : g)));

  // ---- map -----------------------------------------------------------------
  const mapEl = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const extraMarkers = useRef<maplibregl.Marker[]>([]);
  const guestMarkers = useRef(new Map<string, { marker: maplibregl.Marker; el: HTMLButtonElement }>());
  const crossMarkers = useRef(new Map<string, HTMLButtonElement>());
  const pick = useRef({ guest: (_: string) => {}, crossing: (_: string) => {}, road: (_: number) => {}, point: (_: LatLng) => {} });
  pick.current = {
    guest: (id) => { setSelGuest(id); setTab("guests"); },
    crossing: (key) => { setSelCrossing(key); setTab("crossings"); },
    road: (id) => { if (tab === "crossings" && roadMode === "road") { setSavedSel(null); setSelRoad(id); } },
    point: (at) => {
      if (tab !== "crossings") return;
      if (roadMode === "area") { setSavedSel(null); setAreaCentre(at); }
      if (roadMode === "draw") { setSavedSel(null); setOutline((o) => [...o, at]); }
    },
  };

  useEffect(() => {
    if (!mapEl.current) return;
    const tileBase = new URL(".", document.baseURI).href;
    const map = new maplibregl.Map({
      container: mapEl.current,
      style: {
        version: 8,
        sources: {
          solio: {
            type: "raster", tiles: [`${tileBase}tiles/{z}/{x}/{y}.jpg`], tileSize: tilesMeta.tileSize,
            minzoom: tilesMeta.minzoom, maxzoom: tilesMeta.maxzoom,
            bounds: tilesMeta.bounds as [number, number, number, number], scheme: "xyz",
            attribution: "Illustration © Solio Game Reserve — Jen Carr-Hartley, Kim K’ Art",
          },
        },
        layers: [
          { id: "bg", type: "background", paint: { "background-color": "#fffef9" } }, // the artwork's own paper colour, so no border shows
          { id: "solio", type: "raster", source: "solio", paint: { "raster-fade-duration": 0 } },
        ],
      },
      bounds: BOUNDS, fitBoundsOptions: { padding: 24 }, maxBounds: DEMO_MAX_BOUNDS, minZoom: 9, maxZoom: 18,
      attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false, renderWorldCopies: false,
    });
    mapRef.current = map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.on("load", () => {
      const empty = { type: "FeatureCollection" as const, features: [] };
      const round = { "line-cap": "round" as const, "line-join": "round" as const };
      // Areas and road sections: every road is tappable; ones with a status are drawn in its colour.
      map.addSource("area", { type: "geojson", data: empty });
      map.addLayer({ id: "area-fill", type: "fill", source: "area", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": ["match", ["get", "state"], "closed", "#a6442e", "caution", "#c8932f", "#2b2417"], "fill-opacity": 0.18 } });
      map.addLayer({ id: "area-line", type: "line", source: "area", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": ["match", ["get", "state"], "closed", "#a6442e", "caution", "#b07f22", "#2b2417"], "line-width": 2, "line-dasharray": [2, 1.5] } });
      map.addLayer({ id: "area-pts", type: "circle", source: "area", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": "#2b2417", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
      map.addSource("roads", { type: "geojson", data: empty });
      map.addLayer({ id: "roads-status", type: "line", source: "roads", filter: ["!=", ["get", "state"], "open"], layout: round, paint: { "line-color": ["match", ["get", "state"], "closed", "#a6442e", "#c8932f"], "line-width": 5 } });
      map.addLayer({ id: "roads-sel", type: "line", source: "roads", filter: ["get", "sel"], layout: round, paint: { "line-color": "#2b2417", "line-width": 3 } });
      map.addLayer({ id: "roads-hit", type: "line", source: "roads", paint: { "line-color": "#000", "line-opacity": 0.01, "line-width": 16 } });
      map.on("click", "roads-hit", (e) => { const id = e.features?.[0]?.properties?.id; if (typeof id === "number") pick.current.road(id); });
      map.on("click", (e) => pick.current.point(fromDisplay(e.lngLat.lng, e.lngLat.lat)));
      map.on("mouseenter", "roads-hit", () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", "roads-hit", () => { map.getCanvas().style.cursor = ""; });
      // The selected guest's route.
      map.addSource("route", { type: "geojson", data: empty });
      map.addLayer({ id: "route-casing", type: "line", source: "route", layout: round, paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.9 } });
      map.addLayer({ id: "route-line", type: "line", source: "route", filter: ["!", ["get", "planned"]], layout: round, paint: { "line-color": "#2a3122", "line-width": 4 } });
      map.addLayer({ id: "route-planned", type: "line", source: "route", filter: ["get", "planned"], layout: round, paint: { "line-color": "#a6442e", "line-width": 4, "line-dasharray": [1.2, 1.4] } });
      for (const w of WATER_CROSSINGS) {
        const el = document.createElement("button");
        el.type = "button";
        el.addEventListener("click", (e) => { e.stopPropagation(); pick.current.crossing(w.key); });
        crossMarkers.current.set(w.key, el);
        const wrap = document.createElement("div"); // maplibre owns the wrapper's class and transform
        wrap.appendChild(el);
        new maplibregl.Marker({ element: wrap, anchor: "center" }).setLngLat(toDisplay(w.at.lng, w.at.lat)).addTo(map);
      }
      for (const r of RANGERS) {
        const el = document.createElement("div");
        el.className = "r-mark"; el.textContent = r.name.replace("Ranger ", "R"); el.title = `${r.name} (staff vehicle)`;
        const at = rangerPos(r);
        new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(toDisplay(at.lng, at.lat)).addTo(map);
      }
      map.resize(); // the layout settles after the map is created; fit the whole reserve once it has
      map.fitBounds(BOUNDS, { padding: 24, duration: 0 });
      setMapReady(true);
    });
    return () => {
      map.remove(); mapRef.current = null;
      guestMarkers.current.clear(); crossMarkers.current.clear(); extraMarkers.current = []; setMapReady(false);
    };
  }, []);

  // Crossing markers follow their state.
  useEffect(() => {
    if (!mapReady) return;
    for (const w of WATER_CROSSINGS) {
      const el = crossMarkers.current.get(w.key)!;
      el.className = `x-mark x-${states[w.key]}${w.kind === "bridge" ? " x-bridge" : ""}${selCrossing === w.key ? " sel" : ""}`;
      el.setAttribute("aria-label", `${crossingName(w)}: ${STATE_LABEL[states[w.key]]}`);
      el.title = `${crossingName(w)}: ${STATE_LABEL[states[w.key]]}`;
    }
  }, [mapReady, states, selCrossing, names]); // eslint-disable-line react-hooks/exhaustive-deps

  // Road sections and areas follow their status and the current pick.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    const sel = new Set(picked.edgeIds);
    (map.getSource("roads") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: [...EDGES.values()].map((e) => ({
        type: "Feature", properties: { id: e.id, state: roads[e.id] ?? "open", sel: sel.has(e.id) },
        geometry: { type: "LineString", coordinates: e.geom.map((p) => toDisplay(p.lng, p.lat)) },
      })),
    });
    const features: GeoJSON.Feature[] = restrictions.filter((r) => r.ring).map((r) => ({ type: "Feature", properties: { state: r.state }, geometry: { type: "Polygon", coordinates: [r.ring!] } }));
    if (picked.ring) features.push({ type: "Feature", properties: { state: "draft" }, geometry: { type: "Polygon", coordinates: [picked.ring] } });
    if (roadMode === "draw" && savedSel === null) {
      if (outline.length === 2) features.push({ type: "Feature", properties: { state: "draft" }, geometry: { type: "LineString", coordinates: outline.map((p) => toDisplay(p.lng, p.lat)) } });
      for (const p of outline) features.push({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: toDisplay(p.lng, p.lat) } });
    }
    (map.getSource("area") as GeoJSONSource).setData({ type: "FeatureCollection", features });
  }, [mapReady, restrictions, selRoad, areaCentre, areaRadius, outline, savedSel, roadMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Guest markers.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    for (const g of guests) {
      const at = pos[g.id];
      let m = guestMarkers.current.get(g.id);
      if (!at || g.returned) { m?.marker.remove(); guestMarkers.current.delete(g.id); continue; }
      if (!m) {
        const el = document.createElement("button");
        el.type = "button";
        el.addEventListener("click", (e) => { e.stopPropagation(); pick.current.guest(g.id); });
        const wrap = document.createElement("div");
        wrap.appendChild(el);
        m = { el, marker: new maplibregl.Marker({ element: wrap, anchor: "center" }).setLngLat(toDisplay(at.lng, at.lat)).addTo(map) };
        guestMarkers.current.set(g.id, m);
      }
      m.marker.setLngLat(toDisplay(at.lng, at.lat));
      const st = status(g);
      const focus = tab === "guests" ? selGuest : null; // only fade the others while looking at one guest
      m.el.className = `g-mark g-${g.signal} g-${st.level}${focus === g.id ? " sel" : focus ? " dim" : ""}`;
      m.el.textContent = g.party.split(" ")[0].slice(0, 2);
      m.el.dataset.name = g.party;
      m.el.setAttribute("aria-label", `${g.party}: ${st.text}`);
      if (m.el.parentElement) m.el.parentElement.style.zIndex = focus === g.id ? "5" : "2";
    }
  });

  // Selected guest: their sat nav route (live), or the route they planned plus an estimate (quiet).
  const sel = guests.find((g) => g.id === selGuest) ?? null;
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    const show = tab === "guests" ? sel : null;
    const d = show ? drives[show.id] : undefined;
    const plan = show && !d ? planOf(show) : null;
    const path = d && d.path.length > 1 && d.totalM > 0 ? d.path : plan?.path ?? null;
    (map.getSource("route") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: path ? [{ type: "Feature", properties: { planned: !d }, geometry: { type: "LineString", coordinates: path.map((p) => toDisplay(p.lng, p.lat)) } }] : [],
    });
    extraMarkers.current.forEach((m) => m.remove());
    extraMarkers.current = [];
    const mark = (at: LatLng, cls: string, text: string) => {
      const el = document.createElement("div");
      el.className = cls; el.textContent = text;
      extraMarkers.current.push(new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(toDisplay(at.lng, at.lat)).addTo(map));
    };
    if (show && path) mark(path[path.length - 1], "flag", d?.mode === "back" || d?.then === "back" ? `Turned back to ${poiName(show.from)}` : `Heading to ${poiName(show.to)}`);
    if (plan?.estimate) mark(plan.estimate, "flag flag-est", "About here now, if still on plan");
  }, [mapReady, tab, selGuest, drives[selGuest ?? ""]?.path, states, restrictions, normalCarsBarred, Math.floor(now)]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const at = selGuest ? posRef.current[selGuest] : null;
    if (at && mapRef.current) mapRef.current.easeTo({ center: toDisplay(at.lng, at.lat), zoom: Math.max(mapRef.current.getZoom(), 13.2), duration: 250 });
  }, [selGuest]);
  useEffect(() => {
    const w = WATER_CROSSINGS.find((x) => x.key === selCrossing);
    if (w && mapRef.current) mapRef.current.easeTo({ center: toDisplay(w.at.lng, w.at.lat), zoom: Math.max(mapRef.current.getZoom(), 13.5), duration: 250 });
    if (selCrossing) document.getElementById(`row-${selCrossing}`)?.scrollIntoView({ block: "center" });
  }, [selCrossing]);

  // ---- panels --------------------------------------------------------------
  const guestRow = (g: Guest) => {
    const st = status(g);
    return (
      <li key={g.id}>
        <button type="button" className={`row row-${st.level}${selGuest === g.id ? " sel" : ""}`} onClick={() => { setSelGuest(g.id); setTab("guests"); }}>
          <span className="row-main">
            <span className="row-title">{g.party}</span>
            <span className={`badge badge-${g.vehicle}`}>{g.vehicle === "normal" ? "Normal car" : "4×4"}</span>
          </span>
          <span className="row-sub">{st.text}</span>
        </button>
      </li>
    );
  };

  /** What this guest's own phone is showing right now. */
  const phoneOf = (g: Guest) => {
    const live = g.signal === "live";
    const d = drives[g.id];
    const car = g.vehicle === "normal" ? "a normal car" : "any vehicle";
    if (g.signal === "unopened") return { head: "App not opened yet", nav: "Nothing on their phone. Tell them in person.", banners: [] as string[], pending: [] as string[] };
    const left = d ? formatDistance(Math.max(0, d.totalM - d.doneM)) : "";
    const nav = !live ? `Showing what it had at ${fmt(lastContact(g))}`
      : !d ? "Map open, no route"
      : d.mode === "held" ? "Stay where you are and call the lodge. Every way out is closed."
      : d.mode === "exit" && d.doneM < d.totalM ? `This area is now closed. Follow the route out, then ${d.then === "back" ? `back to ${poiName(g.from)}` : `on to ${poiName(g.to)}`} (${left} in all)`
      : d.mode === "back" ? `There is no way to ${poiName(g.to)} for ${car} now. Turn back: ${left} to ${poiName(g.from)}`
      : d.doneM >= d.totalM ? "You have arrived"
      : `${left} to ${poiName(g.to)}`;
    const mine = sent.filter((s) => s.kind !== "road" && (!s.to || s.to === g.id));
    const since = sent.filter((s) => s.min > lastContact(g) && s.kind !== "reroute" && (!s.to || s.to === g.id));
    const banners = live ? mine.slice(-3).reverse().map((s) => (s.kind === "notice" ? `${s.urgent ? "Urgent notice" : "Notice"}: ${s.text}` : s.kind === "msg" ? `From Solio: ${s.text}` : s.text)) : [];
    if (g.sos) banners.unshift(g.sos.acked && live ? "Solio has seen your alert" : g.sos.acked ? "Alert sent. (Acknowledgement waiting for signal)" : "Alert sent. Waiting for Solio");
    return {
      head: `${g.vehicle === "normal" ? "Normal car" : "4×4"} · road status ${live ? "just updated" : `from ${fmt(lastContact(g))}`}`,
      nav, banners, pending: live ? [] : since.map((s) => s.text),
    };
  };

  const guestDetail = sel && (() => {
    const st = status(sel);
    const d = drives[sel.id];
    const live = sel.signal === "live";
    const alert = openAlert(sel);
    const phone = phoneOf(sel);
    const needs = !sel.returned && (st.level === "alert" || st.level === "warn");
    const nearest = needs && pos[sel.id] ? rangersTo(pos[sel.id])[0] : null;
    return (
      <div className="detail">
        <button type="button" className="link" onClick={() => setSelGuest(null)}>All guests</button>
        <h2>{sel.party}</h2>
        <p className={`status status-${st.level}`}>{st.text}</p>
        {alert && (
          <p className="note" role="status">
            {fmt(alert.sinceMin)} sent to the duty phone.{" "}
            {now - alert.sinceMin >= escalateMin
              ? `Nobody acknowledged it within ${escalateMin} min, so at ${fmt(alert.sinceMin + escalateMin)} it went to every manager by push and WhatsApp.`
              : `If nobody acknowledges it by ${fmt(alert.sinceMin + escalateMin)}, it goes to every manager.`}
          </p>
        )}
        <dl>
          <dt>Vehicle</dt><dd>{sel.car} · {sel.vehicle === "normal" ? "normal car" : "4×4"} · {sel.people} people · {sel.stay === "lodge" ? "staying at the lodge" : "day visitor"}</dd>
          <dt>Phone</dt><dd>{role === "manager" ? <a href={`tel:${sel.phone.replace(/\s/g, "")}`}>{sel.phone}</a> : "Shown to managers only"}</dd>
          <dt>Checked in</dt>
          <dd>{fmt(sel.checkedInMin)}, {sel.gate}{sel.checkIn === "auto" ? " · recorded automatically at the gate" : ` · link code ${sel.linkCode}`}</dd>
          {sel.plan && <><dt>Trip plan</dt><dd>{poiName(sel.to)} · due back {fmt(sel.plan.dueMin)}</dd></>}
          {sel.to && !sel.returned && (
            <><dt>On the map</dt>
            <dd>{live
              ? "Solid line: the route their sat nav is giving them now"
              : (() => {
                  const pl = planOf(sel);
                  if (!pl) return "No route to show";
                  if (sel.sos) return "Dashed line: where they were heading. The marker is where the alert was sent from";
                  return pl.estimate
                    ? "Dashed line: the route they planned. The second marker is an estimate of where they would be now if still driving it"
                    : `Dashed line: the route they planned. At a normal pace they would have reached ${poiName(sel.to)} by about ${fmt(pl.arriveMin)}`;
                })()}</dd></>
          )}
          {nearest && <><dt>Nearest staff</dt><dd>{nearest.name} · {formatDistance(nearest.m)} by road</dd></>}
          {d && live && d.totalM > 0 && <><dt>Drive</dt><dd>{formatDistance(Math.max(0, d.totalM - d.doneM))} to go</dd></>}
          {sel.sos && <><dt>Alert</dt><dd>“{sel.sos.note}”</dd></>}
        </dl>

        {!sel.returned && (
          <div className="phone" aria-label="What their phone shows">
            <p className="phone-title">Their phone</p>
            <p className="phone-head">{phone.head}</p>
            <p className="phone-nav">{phone.nav}</p>
            {phone.banners.map((b, i) => <p key={i} className="phone-banner">{b}</p>)}
            {phone.pending.length > 0 && (
              <div className="phone-pending">
                <p>Not received yet ({phone.pending.length}). It arrives when the phone next has signal:</p>
                <ul>{phone.pending.map((t, i) => <li key={i}>{t}</li>)}</ul>
              </div>
            )}
            {!live && sel.vehicle === "normal" && sel.signal !== "unshared" && sel.signal !== "unopened" && (
              <p className="phone-foot">Until it reconnects it trusts “normal cars OK” for {trustH} h, then treats every ford as 4×4 only.</p>
            )}
            {sel.signal === "unshared" && <p className="phone-foot">Location sharing is off. Road status and notices still arrive.</p>}
          </div>
        )}

        <div className="actions">
          {nearest && !sel.helper && (
            <button type="button" className="btn primary" onClick={() => { patchGuest(sel.id, { helper: nearest.name }); send({ kind: "msg", to: sel.id, text: `${nearest.name} is on the way to you` }); log(`${nearest.name} sent to ${sel.party}`); }}>
              Send {nearest.name}
            </button>
          )}
          {alert && (
            <button type="button" className="btn" onClick={() => { patchGuest(sel.id, sel.sos && !sel.sos.acked ? { sos: { ...sel.sos, acked: true } } : { overdueAck: true }); log(`${sel.party}: alert acknowledged`); }}>
              Acknowledge alert
            </button>
          )}
          {!sel.returned && (
            <button type="button" className="btn" onClick={() => { patchGuest(sel.id, { returned: true, returnedMin: now }); log(`${sel.party}: ${sel.stay === "lodge" ? "back at the lodge" : "left the reserve"} (marked by staff)`); }}>
              {sel.stay === "lodge" ? "Mark back at the lodge" : "Mark as left"}
            </button>
          )}
        </div>
        <form className="composer" onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const f = e.currentTarget; const text = (new FormData(f).get("text") as string).trim();
          if (!text) return;
          send({ kind: "msg", to: sel.id, text }); log(`Message to ${sel.party}: “${text}”`); f.reset();
        }}>
          <label htmlFor="msg">Message this vehicle</label>
          <div className="composer-row">
            <input id="msg" name="text" type="text" autoComplete="off" placeholder="Please head back, heavy rain coming" />
            <button type="submit" className="btn">Send</button>
          </div>
        </form>
      </div>
    );
  })();

  const crossingGroups: [string, WaterCrossing[]][] = [
    ["Core crossings", WATER_CROSSINGS.filter((w) => CORE_FORDS.includes(w.key))],
    ["Other fords", WATER_CROSSINGS.filter((w) => w.kind === "ford" && !CORE_FORDS.includes(w.key))],
    ["Bridges", WATER_CROSSINGS.filter((w) => w.kind === "bridge")],
  ];
  const tabs: [Tab, string][] = ([
    ["guests", `Guests (${out.length})`], ["crossings", "Roads"], ["notices", "Notices"], ["checkin", "Check-in"],
    ["closeout", "Close-out"], ["settings", "Settings"], ["history", "History"],
  ] as [Tab, string][]).filter(([id]) => role === "manager" || !["checkin", "closeout", "settings"].includes(id));
  const noticesSent = sent.filter((s) => s.kind === "notice");
  const backAtLodge = guests.filter((g) => g.returned && g.stay === "lodge");
  const leftReserve = guests.filter((g) => g.returned && g.stay === "day");

  return (
    <div className="ops">
      <header className="ops-head">
        <div>
          <h1>Solio guest safety</h1>
          <p className="demo-flag">Demonstration · made-up guests, nothing here is live</p>
        </div>
        <div className="head-right">
          {beforeWet && <span className="pill pill-wet">Wet conditions on</span>}
          {normalCarsBarred && <span className="pill pill-wet">Normal cars: no fords</span>}
          <label className="who">Signed in as{" "}
            <select value={role} onChange={(e) => { setRole(e.target.value as Role); setTab("guests"); }}>
              <option value="manager">Callan · manager</option>
              <option value="guide">A guide</option>
            </select>
          </label>
          <span className="clock" aria-label="Demo time">{fmt(now)}</span>
          <button type="button" className="btn" onClick={() => setPaused((p) => !p)}>{paused ? "Resume" : "Pause"}</button>
        </div>
      </header>

      {alerts.length > 0 && (
        <button type="button" className="alarm" onClick={() => { setSelGuest(alerts[0].g.id); setTab("guests"); }}>
          {alerts.length} {alerts.length === 1 ? "alert" : "alerts"} not acknowledged · {alerts[0].g.party}: {alerts[0].a.what.toLowerCase()}, {Math.round(now - alerts[0].a.sinceMin)} min ago
          {now - alerts[0].a.sinceMin >= escalateMin ? " · sent on to every manager" : ""} · Open
        </button>
      )}

      <div className="ops-body">
        <section className="ops-map" aria-label="Reserve map">
          <div ref={mapEl} className="map-gl" />
          <button type="button" className="btn whole" onClick={() => mapRef.current?.fitBounds(BOUNDS, { padding: 24, duration: 250 })}>Whole map</button>
          <div className="legend">
            <span><i className="lg x-open" />Normal cars OK</span>
            <span><i className="lg x-caution" />4×4 only</span>
            <span><i className="lg x-closed" />Fully blocked</span>
            <span><i className="lg g-live" />Live</span>
            <span><i className="lg g-stale" />Last seen</span>
            <span><i className="lg g-alert" />Needs attention</span>
            <span><i className="lg lg-ranger" />Staff vehicle</span>
          </div>
        </section>

        <section className="ops-panel">
          <nav className="tabs" aria-label="Sections">
            {tabs.map(([id, label]) => (
              <button key={id} type="button" className={tab === id ? "tab on" : "tab"} onClick={() => setTab(id)}>{label}</button>
            ))}
          </nav>

          <div className="panel-scroll">
            {tab === "guests" && (guestDetail || (
              <>
                <label className="search"><span>Find a party</span>
                  <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, vehicle or phone number" autoComplete="off" />
                </label>
                {attention.length > 0 && <><h3>Needs attention</h3><ul className="rows">{attention.map(guestRow)}</ul></>}
                <h3>On the reserve</h3>
                <p className="faint">
                  {out.length} parties, {out.reduce((t, g) => t + g.people, 0)} people still out · gates close {fmt(GATES_CLOSE_MIN)}
                  {now < GATES_CLOSE_MIN ? `, in ${Math.floor((GATES_CLOSE_MIN - now) / 60)} h ${Math.floor((GATES_CLOSE_MIN - now) % 60)} min` : " (closed)"}
                </p>
                <ul className="rows">{others.map(guestRow)}</ul>
                {q && sorted.length === 0 && <p className="faint">No party matches “{search}”.</p>}
              </>
            ))}

            {tab === "crossings" && (
              <>
                <div className="wet">
                  <div>
                    <strong>Wet conditions</strong>
                    <p className="faint">One switch: every ford becomes 4×4 only until you switch it off.</p>
                  </div>
                  <button type="button" className={beforeWet ? "btn primary" : "btn"} aria-pressed={!!beforeWet} onClick={toggleWet}>{beforeWet ? "Switch off" : "Switch on"}</button>
                </div>
                {lastChange && <p className="note" role="status">{lastChange}</p>}
                <div className="road-card">
                  <strong>Restrict roads</strong>
                  {saved.length > 0 && (
                    <div className="saved">
                      <span className="faint">Your saved areas</span>
                      {saved.map((a, i) => (
                        <button key={a.name} type="button" className={`btn${savedSel === i ? " primary" : ""}`} onClick={() => setSavedSel(savedSel === i ? null : i)}>{a.name}</button>
                      ))}
                    </div>
                  )}
                  <div className="seg" role="group" aria-label="What to restrict">
                    {([["area", "A circle"], ["draw", "Draw an outline"], ["road", "One road"]] as [RoadMode, string][]).map(([m, label]) => (
                      <button key={m} type="button" className={`seg-b${roadMode === m && savedSel === null ? " on seg-pick" : ""}`} aria-pressed={roadMode === m && savedSel === null} onClick={() => { clearPick(); setRoadMode(m); }}>{label}</button>
                    ))}
                  </div>
                  {savedSel !== null ? <p className="faint">{saved[savedSel].name} is selected. Restrict it below, or tap it again to let go.</p>
                    : roadMode === "area" ? (
                      <>
                        <p className="faint">Tap the map at the middle of the bad ground. Every road that enters the circle is restricted together, so guests are routed well clear of it, not onto the next track.</p>
                        <label htmlFor="radius">Size of the area</label>
                        <select id="radius" value={areaRadius} onChange={(e) => setAreaRadius(Number(e.target.value))}>
                          {RADII.map((r) => <option key={r} value={r}>{formatDistance(r)} around the point</option>)}
                        </select>
                      </>
                    ) : roadMode === "draw" ? (
                      <>
                        <p className="faint">Tap round the edge of the area on the map, three points or more. Every road that enters the outline is restricted together.</p>
                        {outline.length > 0 && (
                          <div className="actions">
                            <button type="button" className="btn" onClick={() => setOutline((o) => o.slice(0, -1))}>Undo last point</button>
                            <button type="button" className="btn" onClick={() => setOutline([])}>Start again</button>
                          </div>
                        )}
                      </>
                    ) : <p className="faint">Tap one road on the map, for a fallen tree or a stuck vehicle. Guests take the nearest way round.</p>}
                  {picked.edgeIds.length > 0 && (
                    <>
                      <p className="picked">{picked.ring ? `${picked.edgeIds.length} road sections selected, ${formatDistance(picked.edgeIds.reduce((t, id) => t + EDGES.get(id)!.lengthM, 0))} of road` : "1 road section selected"}</p>
                      <p className="note">{impact(picked.edgeIds)}</p>
                      <label htmlFor="reason">Reason</label>
                      <select id="reason" defaultValue={ROAD_REASONS[0]}>{ROAD_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
                      <div className="actions">
                        <button type="button" className="btn primary" onClick={() => restrict("closed", (document.getElementById("reason") as HTMLSelectElement).value)}>Block for everyone</button>
                        <button type="button" className="btn" onClick={() => restrict("caution", (document.getElementById("reason") as HTMLSelectElement).value)}>4×4 only</button>
                      </div>
                      {picked.ring && !picked.saved && role === "manager" && (
                        <form className="composer-row" onSubmit={(e: FormEvent<HTMLFormElement>) => {
                          e.preventDefault();
                          const name = (new FormData(e.currentTarget).get("name") as string).trim();
                          if (!name) return;
                          setSaved((s) => [...s, { name, edgeIds: picked.edgeIds, ring: picked.ring! }]);
                          log(`Saved area “${name}” (${picked.edgeIds.length} road sections)`);
                          clearPick(); setSavedSel(saved.length);
                        }}>
                          <input name="name" type="text" autoComplete="off" aria-label="Name for this area" placeholder="Name it to reuse, e.g. North-west wet ground" />
                          <button type="submit" className="btn">Save area</button>
                        </form>
                      )}
                    </>
                  )}
                </div>
                {restrictions.length > 0 && (
                  <div>
                    <h3>Restrictions in force</h3>
                    <ul className="rows">
                      {restrictions.map((r) => (
                        <li key={r.id} className="xrow">
                          <span className="xlabel">{r.label}<br /><span className={`badge badge-${r.state}`}>{STATE_LABEL[r.state]} · {r.reason}</span></span>
                          <button type="button" className="btn" onClick={() => lift(r)}>Lift</button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {crossingGroups.map(([title, list]) => (
                  <div key={title}>
                    <h3>{title}</h3>
                    <ul className="rows">
                      {list.map((w) => (
                        <li key={w.key} id={`row-${w.key}`} className={`xrow${selCrossing === w.key ? " sel" : ""}`}>
                          {renaming === w.key ? (
                            <form className="rename" onSubmit={(e: FormEvent<HTMLFormElement>) => {
                              e.preventDefault();
                              const name = (new FormData(e.currentTarget).get("name") as string).trim();
                              if (name) { setNames((n) => ({ ...n, [w.key]: name })); log(`${crossingName(w)} renamed “${name}”`); }
                              setRenaming(null);
                            }}>
                              <input name="name" type="text" autoFocus autoComplete="off" aria-label={`New name for ${crossingName(w)}`} defaultValue={names[w.key] ?? ""} placeholder="What do you call it" />
                              <button type="submit" className="btn">Save</button>
                            </form>
                          ) : (
                            <>
                              <span className="xname">
                                <button type="button" className="xname-b" onClick={() => setSelCrossing(w.key)}>{crossingName(w)}</button>
                                <span className="hint">{crossingHint(w)}{role === "manager" && <>{crossingHint(w) && " · "}<button type="button" className="link small" onClick={() => setRenaming(w.key)}>Rename</button></>}</span>
                              </span>
                              <div className="seg" role="group" aria-label={`${crossingName(w)} status`}>
                                {(["open", "caution", "closed"] as CrossState[]).map((s) => (
                                  <button key={s} type="button" className={`seg-b seg-${s}${states[w.key] === s ? " on" : ""}`} aria-pressed={states[w.key] === s} onClick={() => setCrossing(w, s)}>
                                    {s === "open" ? "Normal" : s === "caution" ? "4×4" : "Blocked"}
                                  </button>
                                ))}
                              </div>
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </>
            )}

            {tab === "notices" && (
              <>
                <form className="composer" onSubmit={(e: FormEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  const f = e.currentTarget; const fd = new FormData(f); const text = (fd.get("text") as string).trim();
                  if (!text) return;
                  send({ kind: "notice", text, urgent: fd.get("urgent") === "on" }); log(`Notice to all guests: “${text}”`); f.reset();
                }}>
                  <label htmlFor="notice">Notice to every guest</label>
                  <textarea id="notice" name="text" rows={3} placeholder="Heavy rain expected after 4 pm. Please stay off the river roads" />
                  <label className="check"><input type="checkbox" name="urgent" /> Urgent: guests must tap “Understood” before the map opens</label>
                  <button type="submit" className="btn primary">Send notice</button>
                </form>
                {noticesSent.length === 0 && <p className="faint">No notices sent today.</p>}
                <ul className="msgs">
                  {[...noticesSent].reverse().map((n, i) => (
                    <li key={i}>
                      <span>{n.urgent && <strong>Urgent · </strong>}{n.text}</span>
                      <span className="faint">{fmt(n.min)} · received by {reachable} phones · {unreached} waiting for signal · {out.length - reachable - unreached} not using the app or not sharing (tell them in person)</span>
                    </li>
                  ))}
                </ul>
              </>
            )}

            {tab === "checkin" && (
              <form className="composer" onSubmit={(e: FormEvent<HTMLFormElement>) => {
                e.preventDefault();
                const f = e.currentTarget; const fd = new FormData(f); const party = (fd.get("party") as string).trim();
                if (!party) return;
                const code = `SOL-${String(1000 + ((guests.length * 2371) % 9000))}`;
                setGuests((gs) => [...gs, {
                  id: `n${gs.length}`, party, people: Number(fd.get("people")) || 2, vehicle: fd.get("vehicle") as Vehicle, stay: fd.get("stay") as Guest["stay"],
                  car: (fd.get("car") as string) || "Vehicle not described", phone: (fd.get("phone") as string) || "No number given",
                  checkedInMin: now, gate: "Front desk", checkIn: "desk", signal: "unopened", linkCode: code,
                }]);
                log(`${party} checked in, link code ${code}`, "Front desk"); f.reset(); setSearch(""); setTab("guests");
              }}>
                <h3>Check a party in</h3>
                <label htmlFor="party">Party name</label>
                <input id="party" name="party" type="text" required autoComplete="off" />
                <label htmlFor="people">People</label>
                <input id="people" name="people" type="number" inputMode="numeric" min={1} defaultValue={2} />
                <label htmlFor="phone">Phone number</label>
                <input id="phone" name="phone" type="tel" inputMode="tel" autoComplete="off" placeholder="+254 700 000 000" />
                <label htmlFor="car">Vehicle</label>
                <input id="car" name="car" type="text" autoComplete="off" placeholder="White saloon" />
                <fieldset>
                  <legend>Vehicle type, set by Solio</legend>
                  <label className="check"><input type="radio" name="vehicle" value="normal" defaultChecked /> Normal car</label>
                  <label className="check"><input type="radio" name="vehicle" value="4x4" /> 4×4</label>
                </fieldset>
                <fieldset>
                  <legend>Visit</legend>
                  <label className="check"><input type="radio" name="stay" value="day" defaultChecked /> Day visitor, out by gate closing</label>
                  <label className="check"><input type="radio" name="stay" value="lodge" /> Staying at the lodge</label>
                </fieldset>
                <button type="submit" className="btn primary">Check in</button>
                <p className="faint">The guest scans the link code at the desk and their phone joins this record. After that, arriving at and leaving a gate is recorded automatically.</p>
              </form>
            )}

            {tab === "closeout" && (
              <>
                <h3>End of day</h3>
                <p className={out.length ? "status status-warn" : "status"}>
                  {guests.length - out.length} of {guests.length} parties accounted for.{" "}
                  {out.length ? `${out.length} still out, ${out.reduce((t, g) => t + g.people, 0)} people. Gates close ${fmt(GATES_CLOSE_MIN)}${now < GATES_CLOSE_MIN ? `, in ${Math.floor((GATES_CLOSE_MIN - now) / 60)} h ${Math.floor((GATES_CLOSE_MIN - now) % 60)} min` : " (closed)"}.` : "Nobody is still out."}
                </p>
                <button type="button" className="btn primary" disabled={out.length > 0 || dayClosed !== null}
                  onClick={() => { setDayClosed(now); log("Day closed: every party accounted for"); }}>
                  {dayClosed !== null ? `Day closed at ${fmt(dayClosed)}` : "Close the day"}
                </button>
                {out.length > 0 && <p className="faint">The day can be closed once every party is back at the lodge or has left. Open a party to call them, send staff, or mark them in.</p>}
                {out.length > 0 && <><h3>Still out</h3><ul className="rows">{[...out].sort((a, b) => order[status(a).level] - order[status(b).level]).map(guestRow)}</ul></>}
                {backAtLodge.length > 0 && <><h3>Back at the lodge</h3><ul className="msgs">{backAtLodge.map((g) => <li key={g.id}><span>{g.party}</span><span className="faint">{fmt(g.returnedMin ?? now)} · {g.people} people</span></li>)}</ul></>}
                {leftReserve.length > 0 && <><h3>Left the reserve</h3><ul className="msgs">{leftReserve.map((g) => <li key={g.id}><span>{g.party}</span><span className="faint">{fmt(g.returnedMin ?? now)} · {g.people} people · recorded at the gate</span></li>)}</ul></>}
              </>
            )}

            {tab === "settings" && (
              <div className="composer">
                <h3>Rules Solio sets</h3>
                <label htmlFor="trust">How long an offline phone trusts “normal cars OK”</label>
                <select id="trust" value={trustH} onChange={(e) => { setTrustH(Number(e.target.value)); log(`Offline trust window set to ${e.target.selectedOptions[0].text}`); }}>
                  <option value={1}>1 hour</option><option value={6}>6 hours</option><option value={24}>24 hours</option><option value={72}>3 days</option><option value={168}>7 days</option>
                </select>
                <label className="check">
                  <input type="checkbox" checked={allowNormal} onChange={(e) => setNormalRule(e.target.checked, season, e.target.checked ? "Normal cars may use fords marked normal cars OK" : "Normal cars: no fords at all")} />
                  Normal cars may use fords marked “normal cars OK”
                </label>
                <fieldset>
                  <legend>Season rule: no fords for normal cars between these dates</legend>
                  <form className="season" onSubmit={(e: FormEvent<HTMLFormElement>) => {
                    e.preventDefault();
                    const fd = new FormData(e.currentTarget); const s = { from: fd.get("from") as string, to: fd.get("to") as string };
                    if (!s.from || !s.to) return;
                    setNormalRule(allowNormal, s, `Season rule set: no fords for normal cars, ${s.from} to ${s.to}`);
                  }}>
                    <label htmlFor="from">From</label><input id="from" name="from" type="date" defaultValue={today} />
                    <label htmlFor="to">To</label><input id="to" name="to" type="date" />
                    <button type="submit" className="btn">Set rule</button>
                  </form>
                  {season && (
                    <p className="note">
                      {season.from} to {season.to} · {seasonActive ? "active now" : "not active today"}. It starts by itself; ending it needs a manager.
                      {" "}<button type="button" className="link" onClick={() => setNormalRule(allowNormal, null, "Season rule ended")}>End rule</button>
                    </p>
                  )}
                </fieldset>
                <h3>When nobody is watching this screen</h3>
                <p className="faint">An alert (stuck, emergency, overdue) goes straight to the duty phone as a push notification with a sound. If nobody acknowledges it, it goes on to every manager by push and WhatsApp.</p>
                <label htmlFor="esc">Send on to every manager after</label>
                <select id="esc" value={escalateMin} onChange={(e) => { setEscalateMin(Number(e.target.value)); log(`Alerts go on to every manager after ${e.target.value} min`); }}>
                  <option value={2}>2 minutes</option><option value={5}>5 minutes</option><option value={10}>10 minutes</option><option value={15}>15 minutes</option>
                </select>
              </div>
            )}

            {tab === "history" && (
              <ul className="msgs">
                {[...history].reverse().map((h, i) => (
                  <li key={i}><span>{h.text}</span><span className="faint">{fmt(h.min)} · {h.who}</span></li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

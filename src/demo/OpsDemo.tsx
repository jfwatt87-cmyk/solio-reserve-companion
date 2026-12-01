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
import { distanceMeters, formatDistance, pointToPathMeters, type LatLng } from "../lib/geo";
import { poseAlong } from "../lib/sim";
import type { RoadNetwork } from "../lib/routing";
import { CORE_FORDS, GUESTS, SEED_HISTORY, START_MIN, type Guest, type Vehicle } from "./scenario";
import "./ops-demo.css";

type CrossState = "open" | "caution" | "closed";
type Restricted = Exclude<CrossState, "open">;
/** One thing staff have restricted: a single road section, or every road inside an area. */
interface Restriction { id: number; label: string; state: Restricted; reason: string; edgeIds: number[]; area?: { centre: LatLng; radiusM: number } }
const ROAD_REASONS = ["Soft ground", "Flooded", "Fallen tree", "Stuck vehicle", "Works", "Other"];
const RADII = [500, 1000, 2000, 3000];
/** Strictest status per road section across every restriction in force. */
const roadsOf = (rs: Restriction[]): Record<number, Restricted> => {
  const out: Record<number, Restricted> = {};
  for (const r of rs) for (const id of r.edgeIds) if (out[id] !== "closed") out[id] = r.state;
  return out;
};
type Tab = "guests" | "crossings" | "notices" | "checkin" | "settings" | "history";

const STATE_LABEL: Record<CrossState, string> = { open: "Normal cars OK", caution: "4×4 only", closed: "Fully blocked" };
const SPEED_M_PER_MIN = 420; // ~25 km/h
const TICK_MS = 250;
const MIN_PER_TICK = 0.125; // 30x: one real second = 30 demo seconds
const ME = "Callan (manager)";
const GATES_CLOSE_MIN = 17 * 60; // gate hours 06:30 to 17:00
const PLAN_SPEED_M_PER_MIN = 250; // ~15 km/h, a typical game-drive pace, for "if still on plan" estimates
/** Staff vehicles (made up), placed along real roads. */
const RANGERS = [
  { id: "r1", name: "Ranger 1", from: "gate", to: "choroa", frac: 0.5 },
  { id: "r2", name: "Ranger 2", from: "rhinogate", to: "kingfisher", frac: 0.3 },
];

const [BW, BS, BE, BN] = BOUNDS as [number, number, number, number];
const DEMO_MAX_BOUNDS: [[number, number], [number, number]] = [
  [BW - (BE - BW) * 2, BS - (BN - BS) * 0.15],
  [BE + (BE - BW) * 2, BN + (BN - BS) * 0.15],
];

const fmt = (min: number) => {
  const m = Math.floor(min);
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const pairKey = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);
const PAIR_TO_CROSSING = new Map<string, string>();
for (const w of WATER_CROSSINGS) for (const [a, b] of w.edges) PAIR_TO_CROSSING.set(pairKey(a, b), w.key);
const poiName = (nodeId?: string) => POIS.find((p) => p.nodeId === nodeId)?.name ?? "the reserve";
const crossingName = (w: WaterCrossing) => (w.kind === "bridge" ? w.name : `Ford ${w.key}`);
/** Until Solio gives the fords their own names, say roughly where each one is. */
const crossingHint = (w: WaterCrossing) => (w.kind === "bridge" ? "" : `near ${nearestPoi(w.at)}`);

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
const edgesWithin = (centre: LatLng, radiusM: number) =>
  // any road that enters the area at all is restricted: nothing may cut through it
  [...EDGES.values()].filter((e) => pointToPathMeters(centre, e.geom) <= radiusM).map((e) => e.id);
const circleRing = (c: LatLng, radiusM: number): [number, number][] =>
  Array.from({ length: 49 }, (_, k) => {
    const t = (k / 48) * 2 * Math.PI;
    return toDisplay(c.lng + (radiusM * Math.sin(t)) / 111320, c.lat + (radiusM * Math.cos(t)) / 110574);
  });

/** ok: on the way · back: no way there for this vehicle, turned back · held: no way out without crossing a restriction */
interface Drive { path: LatLng[]; totalM: number; mode: "ok" | "back" | "held" }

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

/** Route from a position to a place under the vehicle's rules, or null. Never through a restriction. */
function strictRoute(pos: LatLng, destNode: string, blocked: number[]): { path: LatLng[]; totalM: number } | null {
  const net = netWithout(blocked);
  const snap = net.nearestRoadPoint(pos);
  const r = snap ? net.routeFrom(snap, destNode) : null;
  return r && r.path.length > 1 ? { path: r.path, totalM: r.totalM } : null;
}

/** The drive a guest's sat nav would now give: onward if it can, else back the way they came, else stay put. */
function driveFrom(pos: LatLng, destNode: string, homeNode: string | undefined, blocked: number[]): Drive {
  const on = strictRoute(pos, destNode, blocked);
  if (on) return { ...on, mode: "ok" };
  const back = homeNode ? strictRoute(pos, homeNode, blocked) : null;
  if (back) return { ...back, mode: "back" };
  return { path: [pos, pos], totalM: 0, mode: "held" };
}

/** Where each guest was last known to be, from the scenario's drive and fraction. */
function initialPosition(g: Guest): LatLng | null {
  if (!g.from || !g.to) return null;
  const net = netWithout([]);
  const r = net.route(g.from, g.to);
  if (!r) return net.node(g.from) ?? null;
  return poseAlong(r.path, (g.frac ?? 0) * r.totalM).pos;
}

interface Note { id: number; text: string; urgent: boolean; atMin: number }
interface Msg { guestId: string; text: string; atMin: number }
interface Log { min: number; who: string; text: string }

export default function OpsDemo() {
  const [guests, setGuests] = useState<Guest[]>(GUESTS);
  const [states, setStates] = useState<Record<string, CrossState>>(INITIAL_STATES);
  const [beforeWet, setBeforeWet] = useState<Record<string, CrossState> | null>(null);
  const [now, setNow] = useState(START_MIN);
  const [paused, setPaused] = useState(false);
  const [tab, setTab] = useState<Tab>("guests");
  const [selGuest, setSelGuest] = useState<string | null>(null);
  const [selCrossing, setSelCrossing] = useState<string | null>(null);
  const [notices, setNotices] = useState<Note[]>([]);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [history, setHistory] = useState<Log[]>(SEED_HISTORY);
  const [lastChange, setLastChange] = useState<string | null>(null);
  const [restrictions, setRestrictions] = useState<Restriction[]>([]);
  const roads = roadsOf(restrictions);
  const roadsRef = useRef(roads);
  roadsRef.current = roads;
  const [roadMode, setRoadMode] = useState<"road" | "area">("area");
  const [selRoad, setSelRoad] = useState<number | null>(null);
  const [areaCentre, setAreaCentre] = useState<LatLng | null>(null);
  const [areaRadius, setAreaRadius] = useState(1000);
  const selection: number[] = roadMode === "area" ? (areaCentre ? edgesWithin(areaCentre, areaRadius) : []) : selRoad !== null ? [selRoad] : [];
  const [trustH, setTrustH] = useState(24);
  const [allowNormal, setAllowNormal] = useState(true);
  const [season, setSeason] = useState<{ from: string; to: string } | null>(null);

  const today = new Date().toISOString().slice(0, 10);
  const seasonActive = !!season && season.from <= today && today <= season.to;
  const normalCarsBarred = !allowNormal || seasonActive;

  // Positions: fixed for quiet guests, advancing for live ones.
  const [pos, setPos] = useState<Record<string, LatLng>>(() => {
    const p: Record<string, LatLng> = {};
    for (const g of GUESTS) { const at = initialPosition(g); if (at) p[g.id] = at; }
    return p;
  });
  const posRef = useRef(pos);
  posRef.current = pos;
  const [drives, setDrives] = useState<Record<string, Drive & { doneM: number }>>({});
  const drivesRef = useRef(drives);
  drivesRef.current = drives;

  const log = (text: string, who = ME) => setHistory((h) => [...h, { min: now, who, text }]);

  // Re-plan every live guest whenever the rules change. Returns how many drives changed.
  const replan = (st: Record<string, CrossState>, barred: boolean, rd: Record<number, Restricted> = roadsRef.current): number => {
    let changed = 0;
    const next: Record<string, Drive & { doneM: number }> = {};
    for (const g of guests) {
      if (g.signal !== "live" || !g.to || g.returned) continue;
      const at = posRef.current[g.id];
      if (!at) continue;
      const dest = netWithout([]).node(g.to);
      const arrived = !!dest && distanceMeters(at, dest) < 60;
      const d: Drive = arrived ? { path: [at, at], totalM: 0, mode: "ok" } : driveFrom(at, g.to, g.from, blockedFor(st, rd, g.vehicle, barred));
      const old = drivesRef.current[g.id];
      if (old && (old.mode !== d.mode || Math.abs(old.totalM - old.doneM - d.totalM) > 150)) changed++;
      next[g.id] = { ...d, doneM: 0 };
    }
    setDrives(next);
    return changed;
  };
  useEffect(() => { replan(states, normalCarsBarred); /* first plan */ }, []); // eslint-disable-line react-hooks/exhaustive-deps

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
  const unreached = guests.filter((g) => !g.returned && (g.signal === "none" || g.signal === "stale")).length;
  const reachable = guests.filter((g) => !g.returned && g.signal === "live").length;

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

  const status = (g: Guest): { level: "alert" | "warn" | "ok" | "quiet"; text: string } => {
    if (g.returned) return { level: "quiet", text: "Back, trip closed" };
    if (g.sos && !g.sos.acked) return { level: "alert", text: `Stuck, needs assistance · sent ${fmt(g.sos.atMin)}` };
    if (g.plan && now > g.plan.dueMin + 15 && g.signal !== "live") {
      return { level: "alert", text: `Overdue by ${Math.round(now - g.plan.dueMin)} min · due back ${fmt(g.plan.dueMin)}` };
    }
    if (g.sos?.acked) return { level: "warn", text: `Stuck · acknowledged ${g.helper ? `· ${g.helper} sent` : "· guest told Solio has seen it"}` };
    const near = nearRestricted(g);
    if (near) return { level: "warn", text: `Normal car last seen near ${crossingName(near)} (${STATE_LABEL[states[near.key] === "open" ? "caution" : states[near.key]].toLowerCase()})` };
    if (g.signal === "live") {
      const d = drives[g.id];
      const car = g.vehicle === "normal" ? "a normal car" : "any vehicle";
      if (d?.mode === "held") return { level: "warn", text: `Live · no way out for ${car} without crossing a restriction · told to wait and call the lodge` };
      if (d?.mode === "back") return { level: "warn", text: `Live · no way to ${poiName(g.to)} for ${car} now · sat nav has turned them back to ${poiName(g.from)}` };
      if (d && d.doneM >= d.totalM) return { level: "ok", text: `Live · at ${poiName(g.to)}` };
      return { level: "ok", text: `Live · heading to ${poiName(g.to)}` };
    }
    if (g.signal === "stale") return { level: "quiet", text: `Last seen ${Math.round(now - (g.lastSeenMin ?? now))} min ago` };
    if (g.signal === "none") return { level: "quiet", text: `No live position · plan filed, due back ${fmt(g.plan?.dueMin ?? 0)}` };
    if (g.signal === "unshared") return { level: "quiet", text: "On the reserve · location not shared" };
    return { level: "quiet", text: "Checked in · app not opened yet" };
  };

  const out = guests.filter((g) => !g.returned);
  const order = { alert: 0, warn: 1, ok: 2, quiet: 3 };
  const sorted = [...guests].sort((a, b) => order[status(a).level] - order[status(b).level]);
  const attention = sorted.filter((g) => ["alert", "warn"].includes(status(g).level));
  const others = sorted.filter((g) => !["alert", "warn"].includes(status(g).level));

  // ---- actions -------------------------------------------------------------
  const describeEffect = (rerouted: number) =>
    `${rerouted} ${rerouted === 1 ? "vehicle" : "vehicles"} rerouted · ${unreached} ${unreached === 1 ? "phone has" : "phones have"} not received it yet (no signal)`;

  const setCrossing = (w: WaterCrossing, s: CrossState) => {
    if (states[w.key] === s) return;
    const next = { ...states, [w.key]: s };
    setStates(next);
    const n = replan(next, normalCarsBarred);
    setLastChange(`${crossingName(w)} set to ${STATE_LABEL[s].toLowerCase()} at ${fmt(now)}. ${describeEffect(n)}.`);
    log(`${crossingName(w)}: ${STATE_LABEL[s].toLowerCase()}`);
  };

  const restrict = (state: Restricted, reason: string) => {
    if (selection.length === 0) return;
    const at = roadMode === "area" ? areaCentre! : EDGES.get(selRoad!)!.geom[Math.floor(EDGES.get(selRoad!)!.geom.length / 2)];
    const km = selection.reduce((t, id) => t + EDGES.get(id)!.lengthM, 0);
    const label = roadMode === "area"
      ? `Area near ${nearestPoi(at)} · ${selection.length} road sections, ${formatDistance(km)}`
      : `Road near ${nearestPoi(at)} · ${formatDistance(km)}`;
    const r: Restriction = { id: Date.now(), label, state, reason, edgeIds: selection, area: roadMode === "area" ? { centre: at, radiusM: areaRadius } : undefined };
    const next = [...restrictions, r];
    setRestrictions(next);
    const n = replan(states, normalCarsBarred, roadsOf(next));
    setLastChange(`${label}: ${STATE_LABEL[state].toLowerCase()} (${reason.toLowerCase()}) at ${fmt(now)}. ${describeEffect(n)}.`);
    log(`${label}: ${STATE_LABEL[state].toLowerCase()} (${reason.toLowerCase()})`);
    setSelRoad(null); setAreaCentre(null);
  };
  const lift = (r: Restriction) => {
    const next = restrictions.filter((x) => x.id !== r.id);
    setRestrictions(next); // no replan: the app tightens by itself, loosening is offered to the guest
    setLastChange(`${r.label}: restriction lifted at ${fmt(now)}. Guests are offered shorter routes; nobody is re-routed automatically.`);
    log(`${r.label}: restriction lifted`);
  };

  /** Before a restriction is applied: which places it would cut off from the main gate. */
  const impact = (edgeIds: number[]): string => {
    const lost = (vehicle: Vehicle, extra: number[]) => {
      const before = netWithout(blockedFor(states, roads, vehicle, normalCarsBarred));
      const after = netWithout([...blockedFor(states, roads, vehicle, normalCarsBarred), ...extra]);
      return POIS.filter((p) => p.nodeId !== "gate" && before.route("gate", p.nodeId) && !after.route("gate", p.nodeId)).map((p) => p.name);
    };
    const all = lost("4x4", edgeIds);
    const normal = lost("normal", edgeIds).filter((n) => !all.includes(n));
    const onRoute = guests.filter((g) => g.signal === "live" && drives[g.id]?.path.some((pt) => edgeIds.some((id) => pointToPathMeters(pt, EDGES.get(id)!.geom) < 15))).map((g) => g.party);
    const parts = [
      all.length ? `If blocked, nobody can reach ${all.join(", ")} from the Main Gate.` : "",
      normal.length ? `If 4×4 only, normal cars can't reach ${normal.join(", ")}.` : "",
      !all.length && !normal.length ? "Every place stays reachable another way." : "",
      onRoute.length ? `On their route right now: ${onRoute.join(", ")}.` : "No vehicle is routed through it right now.",
    ];
    return parts.filter(Boolean).join(" ");
  };

  const toggleWet = () => {
    if (beforeWet) {
      setStates(beforeWet);
      setBeforeWet(null);
      const n = replan(beforeWet, normalCarsBarred);
      setLastChange(`Wet conditions switched off at ${fmt(now)}. ${describeEffect(n)}.`);
      log("Wet conditions switched off");
    } else {
      const next = { ...states };
      for (const w of WATER_CROSSINGS) if (w.kind === "ford" && next[w.key] === "open") next[w.key] = "caution";
      setBeforeWet(states);
      setStates(next);
      const n = replan(next, normalCarsBarred);
      setLastChange(`Wet conditions switched on at ${fmt(now)}: every ford is 4×4 only. ${describeEffect(n)}.`);
      log("Wet conditions switched on: every ford 4×4 only");
    }
  };

  const applyNormalRule = (allow: boolean, s: typeof season) => {
    const barred = !allow || (!!s && s.from <= today && today <= s.to);
    replan(states, barred);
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
    road: (id) => { if (tab === "crossings" && roadMode === "road") { setSelRoad(id); setTab("crossings"); } },
    point: (at) => { if (tab === "crossings" && roadMode === "area") { setAreaCentre(at); setTab("crossings"); } },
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
          { id: "bg", type: "background", paint: { "background-color": "#f2efe6" } },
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
      // Every road section is tappable; ones with a status are drawn in its colour.
      map.addSource("area", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "area-fill", type: "fill", source: "area", paint: { "fill-color": ["match", ["get", "state"], "closed", "#a6442e", "caution", "#c8932f", "#2b2417"], "fill-opacity": 0.18 } });
      map.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": ["match", ["get", "state"], "closed", "#a6442e", "caution", "#b07f22", "#2b2417"], "line-width": 2, "line-dasharray": [2, 1.5] } });
      map.addSource("roads", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "roads-status", type: "line", source: "roads", filter: ["!=", ["get", "state"], "open"], layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": ["match", ["get", "state"], "closed", "#a6442e", "#c8932f"], "line-width": 5 } });
      map.addLayer({ id: "roads-sel", type: "line", source: "roads", filter: ["get", "sel"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#2b2417", "line-width": 3 } });
      map.addLayer({ id: "roads-hit", type: "line", source: "roads", paint: { "line-color": "#000", "line-opacity": 0.01, "line-width": 16 } });
      map.on("click", "roads-hit", (e) => { const id = e.features?.[0]?.properties?.id; if (typeof id === "number") pick.current.road(id); });
      map.on("click", (e) => {
        // Area mode: centre on the road point nearest the tap (the map shows the artwork's own grid, not lat/lng).
        let best: LatLng | null = null; let bestD = Infinity;
        for (const ed of EDGES.values()) for (const p of ed.geom) {
          const [x, y] = toDisplay(p.lng, p.lat); const d = (x - e.lngLat.lng) ** 2 + (y - e.lngLat.lat) ** 2;
          if (d < bestD) { bestD = d; best = p; }
        }
        if (best) pick.current.point(best);
      });
      map.on("mouseenter", "roads-hit", () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", "roads-hit", () => { map.getCanvas().style.cursor = ""; });
      map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.9 } });
      map.addLayer({ id: "route-line", type: "line", source: "route", filter: ["!", ["get", "planned"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#2a3122", "line-width": 4 } });
      map.addLayer({ id: "route-planned", type: "line", source: "route", filter: ["get", "planned"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#a6442e", "line-width": 4, "line-dasharray": [1.2, 1.4] } });
      for (const w of WATER_CROSSINGS) {
        const el = document.createElement("button");
        el.type = "button";
        el.addEventListener("click", (e) => { e.stopPropagation(); pick.current.crossing(w.key); });
        crossMarkers.current.set(w.key, el);
        const wrap = document.createElement("div"); // maplibre owns the wrapper's class and transform
        wrap.appendChild(el);
        new maplibregl.Marker({ element: wrap, anchor: "center" }).setLngLat(toDisplay(w.at.lng, w.at.lat)).addTo(map);
      }
      map.resize(); // the layout settles after the map is created; fit the whole reserve once it has
      map.fitBounds(BOUNDS, { padding: 24, duration: 0 });
      for (const r of RANGERS) {
        const el = document.createElement("div");
        el.className = "r-mark"; el.textContent = r.name.replace("Ranger ", "R"); el.title = `${r.name} (staff vehicle)`;
        const at = rangerPos(r);
        new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(toDisplay(at.lng, at.lat)).addTo(map);
      }
      setMapReady(true);
    });
    return () => {
      map.remove(); mapRef.current = null;
      guestMarkers.current.clear(); crossMarkers.current.clear(); setMapReady(false);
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
  }, [mapReady, states, selCrossing]);

  // Road sections and areas follow their status and the current selection.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    const picked = new Set(selection);
    (map.getSource("roads") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: [...EDGES.values()].map((e) => ({
        type: "Feature", properties: { id: e.id, state: roads[e.id] ?? "open", sel: picked.has(e.id) },
        geometry: { type: "LineString", coordinates: e.geom.map((p) => toDisplay(p.lng, p.lat)) },
      })),
    });
    const rings = restrictions.filter((r) => r.area).map((r) => ({ state: r.state as string, ring: circleRing(r.area!.centre, r.area!.radiusM) }));
    if (roadMode === "area" && areaCentre) rings.push({ state: "draft", ring: circleRing(areaCentre, areaRadius) });
    (map.getSource("area") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: rings.map((r) => ({ type: "Feature", properties: { state: r.state }, geometry: { type: "Polygon", coordinates: [r.ring] } })),
    });
  }, [mapReady, restrictions, selRoad, areaCentre, areaRadius, roadMode]); // eslint-disable-line react-hooks/exhaustive-deps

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
        wrap.style.zIndex = "2"; // guests sit above crossings
        wrap.appendChild(el);
        m = { el, marker: new maplibregl.Marker({ element: wrap, anchor: "center" }).setLngLat(toDisplay(at.lng, at.lat)).addTo(map) };
        guestMarkers.current.set(g.id, m);
      }
      m.marker.setLngLat(toDisplay(at.lng, at.lat));
      const st = status(g);
      m.el.className = `g-mark g-${g.signal} g-${st.level}${selGuest === g.id ? " sel" : selGuest ? " dim" : ""}`;
      m.el.dataset.name = g.party;
      if (m.el.parentElement) m.el.parentElement.style.zIndex = selGuest === g.id ? "5" : "2";
      m.el.textContent = g.party.split(" ")[0].slice(0, 2);
      m.el.setAttribute("aria-label", `${g.party}: ${st.text}`);
    }
  });

  const rangerPos = (r: (typeof RANGERS)[number]): LatLng => {
    const route = BASE_NET.route(r.from, r.to)!;
    return poseAlong(route.path, r.frac * route.totalM).pos;
  };
  /** By road from each ranger to a point; nearest first. */
  const rangersTo = (at: LatLng) => RANGERS.map((r) => {
    const snap = BASE_NET.nearestRoadPoint(rangerPos(r));
    const route = snap ? BASE_NET.routeFrom(snap, BASE_NET.nearestNode(at).id) : null;
    return { ...r, m: route ? route.totalM : distanceMeters(rangerPos(r), at) };
  }).sort((x, y) => x.m - y.m);

  /** For a guest who is not reporting: the rest of their planned route from where they were last
   *  known, and an honest estimate of where they would be now if they simply kept driving it. */
  const planOf = (g: Guest) => {
    if (g.signal === "live" || !g.to || g.returned) return null;
    const at = pos[g.id];
    if (!at) return null;
    const r = strictRoute(at, g.to, blockedFor(states, roads, g.vehicle, normalCarsBarred)) ?? strictRoute(at, g.to, []);
    if (!r) return null;
    const since = now - (g.lastSeenMin ?? g.checkedInMin);
    const doneM = since * PLAN_SPEED_M_PER_MIN;
    const arriveMin = (g.lastSeenMin ?? g.checkedInMin) + r.totalM / PLAN_SPEED_M_PER_MIN;
    return { path: r.path, totalM: r.totalM, arriveMin, estimate: g.sos || doneM >= r.totalM ? null : poseAlong(r.path, doneM).pos };
  };

  // Selected guest: draw their drive (live) or their planned route (quiet).
  const sel = guests.find((g) => g.id === selGuest) ?? null;
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    let path: LatLng[] | null = null;
    let planned = false;
    if (sel && sel.to) {
      const d = drives[sel.id];
      if (d) path = d.path;
      else {
        path = planOf(sel)?.path ?? null;
        planned = true;
      }
    }
    (map.getSource("route") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: path ? [{ type: "Feature", properties: { planned }, geometry: { type: "LineString", coordinates: path.map((p) => toDisplay(p.lng, p.lat)) } }] : [],
    });
    // Destination flag, and the "if still on plan" estimate for a guest who isn't reporting.
    extraMarkers.current.forEach((m) => m.remove());
    extraMarkers.current = [];
    const mark = (at: LatLng, cls: string, text: string) => {
      const el = document.createElement("div");
      el.className = cls; el.textContent = text;
      extraMarkers.current.push(new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(toDisplay(at.lng, at.lat)).addTo(map));
    };
    if (sel && path && path.length > 1) mark(path[path.length - 1], "flag", drives[sel.id]?.mode === "back" ? `Turned back to ${poiName(sel.from)}` : `Heading to ${poiName(sel.to)}`);
    const est = sel ? planOf(sel)?.estimate : null;
    if (est) mark(est, "flag flag-est", "About here now, if still on plan");
  }, [mapReady, selGuest, drives[selGuest ?? ""]?.path, states, restrictions, normalCarsBarred, Math.floor(now)]); // eslint-disable-line react-hooks/exhaustive-deps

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
        <button type="button" className={`row row-${st.level}${selGuest === g.id ? " sel" : ""}`} onClick={() => setSelGuest(g.id)}>
          <span className="row-main">
            <span className="row-title">{g.party}</span>
            <span className={`badge badge-${g.vehicle}`}>{g.vehicle === "normal" ? "Normal car" : "4×4"}</span>
          </span>
          <span className="row-sub">{st.text}</span>
        </button>
      </li>
    );
  };

  const guestDetail = sel && (() => {
    const st = status(sel);
    const d = drives[sel.id];
    const mine = msgs.filter((m) => m.guestId === sel.id);
    const live = sel.signal === "live";
    const lastSync = sel.signal === "live" ? null : sel.lastSeenMin ?? sel.checkedInMin;
    return (
      <div className="detail">
        <button type="button" className="link" onClick={() => setSelGuest(null)}>All guests</button>
        <h2>{sel.party}</h2>
        <p className={`status status-${st.level}`}>{st.text}</p>
        <dl>
          <dt>Vehicle</dt><dd>{sel.car} · {sel.vehicle === "normal" ? "normal car" : "4×4"} · {sel.people} people</dd>
          <dt>Phone</dt><dd><a href={`tel:${sel.phone.replace(/\s/g, "")}`}>{sel.phone}</a></dd>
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
          {!sel.returned && pos[sel.id] && st.level !== "ok" && st.level !== "quiet" && (() => {
            const [r] = rangersTo(pos[sel.id]);
            return <><dt>Nearest staff</dt><dd>{r.name} · {formatDistance(r.m)} by road</dd></>;
          })()}
          {d && live && <><dt>Drive</dt><dd>{d.mode === "held" ? "Waiting where they are" : `${formatDistance(Math.max(0, d.totalM - d.doneM))} to go${d.mode === "back" ? `, back to ${poiName(sel.from)}` : ""}`}</dd></>}
          {sel.sos && <><dt>Alert</dt><dd>“{sel.sos.note}”</dd></>}
        </dl>
        {lastSync !== null && sel.signal !== "unopened" && (
          <p className="note">
            {sel.signal === "unshared"
              ? "This guest chose not to share their location. They are on the checked-in list and still receive road status and notices."
              : `Phone last in contact at ${fmt(lastSync)}. It has not received changes made since then.`}
            {sel.vehicle === "normal" && sel.signal !== "unshared" && ` Until it reconnects it trusts “normal cars OK” for ${trustH} h, then treats fords as 4×4 only.`}
          </p>
        )}
        {sel.signal === "unopened" && <p className="note">Checked in at the desk. The phone links itself when the guest scans the code; until then they are listed here with no position.</p>}
        <div className="actions">
          {!sel.returned && !sel.helper && pos[sel.id] && (st.level === "alert" || st.level === "warn") && (() => {
            const [r] = rangersTo(pos[sel.id]);
            return (
              <button type="button" className="btn primary" onClick={() => { patchGuest(sel.id, { helper: r.name }); log(`${r.name} sent to ${sel.party}`); }}>
                Send {r.name}
              </button>
            );
          })()}
          {sel.sos && !sel.sos.acked && (
            <button type="button" className="btn" onClick={() => { patchGuest(sel.id, { sos: { ...sel.sos!, acked: true } }); log(`${sel.party}: alert acknowledged`); }}>
              Acknowledge alert
            </button>
          )}
          {!sel.returned && (
            <button type="button" className="btn" onClick={() => { patchGuest(sel.id, { returned: true }); log(`${sel.party}: marked returned`); }}>
              Mark returned
            </button>
          )}
        </div>
        {sel.helper && <p className="note" role="status">{sel.helper} sent to this party. The guest is told help is coming as soon as their phone has signal.</p>}
        {sel.sos?.acked && !sel.helper && <p className="note" role="status">Acknowledged. The guest's phone shows “Solio has seen your alert” as soon as it has signal.</p>}
        <form className="composer" onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const f = e.currentTarget; const text = (new FormData(f).get("text") as string).trim();
          if (!text) return;
          setMsgs((m) => [...m, { guestId: sel.id, text, atMin: now }]); log(`Message to ${sel.party}: “${text}”`); f.reset();
        }}>
          <label htmlFor="msg">Message this vehicle</label>
          <div className="composer-row">
            <input id="msg" name="text" type="text" autoComplete="off" placeholder="Please head back, heavy rain coming" />
            <button type="submit" className="btn">Send</button>
          </div>
        </form>
        {mine.length > 0 && (
          <ul className="msgs">
            {mine.map((m, i) => (
              <li key={i}><span>{m.text}</span><span className="faint">{fmt(m.atMin)} · {live ? "Delivered" : "Waiting for their phone to get signal"}</span></li>
            ))}
          </ul>
        )}
      </div>
    );
  })();

  const crossingGroups: [string, WaterCrossing[]][] = [
    ["Core crossings", WATER_CROSSINGS.filter((w) => CORE_FORDS.includes(w.key))],
    ["Other fords", WATER_CROSSINGS.filter((w) => w.kind === "ford" && !CORE_FORDS.includes(w.key))],
    ["Bridges", WATER_CROSSINGS.filter((w) => w.kind === "bridge")],
  ];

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
          <span className="who">Signed in: Callan · manager</span>
          <span className="clock" aria-label="Demo time">{fmt(now)}</span>
          <button type="button" className="btn" onClick={() => setPaused((p) => !p)}>{paused ? "Resume" : "Pause"}</button>
        </div>
      </header>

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
            {([["guests", `Guests (${guests.filter((g) => !g.returned).length})`], ["crossings", "Roads"], ["notices", "Notices"], ["checkin", "Check-in"], ["settings", "Settings"], ["history", "History"]] as [Tab, string][]).map(([id, label]) => (
              <button key={id} type="button" className={tab === id ? "tab on" : "tab"} onClick={() => setTab(id)}>{label}</button>
            ))}
          </nav>

          <div className="panel-scroll">
            {tab === "guests" && (guestDetail || (
              <>
                {attention.length > 0 && <><h3>Needs attention</h3><ul className="rows">{attention.map(guestRow)}</ul></>}
                <h3>On the reserve</h3>
                <p className="faint">
                  {out.length} parties, {out.reduce((t, g) => t + g.people, 0)} people still out · gates close {fmt(GATES_CLOSE_MIN)}
                  {now < GATES_CLOSE_MIN ? `, in ${Math.floor((GATES_CLOSE_MIN - now) / 60)} h ${Math.round((GATES_CLOSE_MIN - now) % 60)} min` : " (closed)"}
                </p>
                <ul className="rows">{others.map(guestRow)}</ul>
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
                  <div className="seg" role="group" aria-label="What to restrict">
                    <button type="button" className={`seg-b${roadMode === "area" ? " on seg-pick" : ""}`} aria-pressed={roadMode === "area"} onClick={() => { setRoadMode("area"); setSelRoad(null); }}>An area</button>
                    <button type="button" className={`seg-b${roadMode === "road" ? " on seg-pick" : ""}`} aria-pressed={roadMode === "road"} onClick={() => { setRoadMode("road"); setAreaCentre(null); }}>One road</button>
                  </div>
                  {roadMode === "area" ? (
                    <>
                      <p className="faint">Tap the map at the middle of the bad ground. Every road inside the circle is restricted together, so guests are routed well clear of it, not onto the next track.</p>
                      <label htmlFor="radius">Size of the area</label>
                      <select id="radius" value={areaRadius} onChange={(e) => setAreaRadius(Number(e.target.value))}>
                        {RADII.map((r) => <option key={r} value={r}>{formatDistance(r)} around the point</option>)}
                      </select>
                    </>
                  ) : (
                    <p className="faint">Tap one road on the map, for a fallen tree or a stuck vehicle. Guests take the nearest way round.</p>
                  )}
                  {selection.length > 0 && (
                    <>
                      <p className="note">{impact(selection)}</p>
                      <p className="picked">{roadMode === "area" ? `${selection.length} road sections selected, ${formatDistance(selection.reduce((t, id) => t + EDGES.get(id)!.lengthM, 0))} of road` : "1 road section selected"}</p>
                      <label htmlFor="reason">Reason</label>
                      <select id="reason" defaultValue={ROAD_REASONS[0]}>{ROAD_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
                      <div className="actions">
                        <button type="button" className="btn primary" onClick={() => restrict("closed", (document.getElementById("reason") as HTMLSelectElement).value)}>Block for everyone</button>
                        <button type="button" className="btn" onClick={() => restrict("caution", (document.getElementById("reason") as HTMLSelectElement).value)}>4×4 only</button>
                      </div>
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
                          <button type="button" className="xname" onClick={() => setSelCrossing(w.key)}>{crossingName(w)}{crossingHint(w) && <span className="hint">{crossingHint(w)}</span>}</button>
                          <div className="seg" role="group" aria-label={`${crossingName(w)} status`}>
                            {(["open", "caution", "closed"] as CrossState[]).map((s) => (
                              <button key={s} type="button" className={`seg-b seg-${s}${states[w.key] === s ? " on" : ""}`} aria-pressed={states[w.key] === s} onClick={() => setCrossing(w, s)}>
                                {s === "open" ? "Normal" : s === "caution" ? "4×4" : "Blocked"}
                              </button>
                            ))}
                          </div>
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
                  setNotices((n) => [{ id: Date.now(), text, urgent: fd.get("urgent") === "on", atMin: now }, ...n]);
                  log(`Notice to all guests: “${text}”`); f.reset();
                }}>
                  <label htmlFor="notice">Notice to every guest</label>
                  <textarea id="notice" name="text" rows={3} placeholder="Heavy rain expected after 4 pm. Please stay off the river roads" />
                  <label className="check"><input type="checkbox" name="urgent" /> Urgent: guests must tap “Understood” before the map opens</label>
                  <button type="submit" className="btn primary">Send notice</button>
                </form>
                {notices.length === 0 && <p className="faint">No notices sent today.</p>}
                <ul className="msgs">
                  {notices.map((n) => (
                    <li key={n.id}>
                      <span>{n.urgent && <strong>Urgent · </strong>}{n.text}</span>
                      <span className="faint">{fmt(n.atMin)} · received by {reachable} phones · {unreached} waiting for signal · {out.length - reachable - unreached} not using the app or not sharing (tell them in person)</span>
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
                  id: `n${gs.length}`, party, people: Number(fd.get("people")) || 2, vehicle: fd.get("vehicle") as Vehicle,
                  car: (fd.get("car") as string) || "Vehicle not described", phone: (fd.get("phone") as string) || "No number given",
                  checkedInMin: now, gate: "Front desk", checkIn: "desk", signal: "unopened", linkCode: code,
                }]);
                log(`${party} checked in, link code ${code}`, "Front desk"); f.reset(); setTab("guests");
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
                <button type="submit" className="btn primary">Check in</button>
                <p className="faint">The guest scans the link code at the desk and their phone joins this record. After that, arriving at and leaving a gate is recorded automatically.</p>
              </form>
            )}

            {tab === "settings" && (
              <div className="composer">
                <h3>Rules Solio sets</h3>
                <label htmlFor="trust">How long an offline phone trusts “normal cars OK”</label>
                <select id="trust" value={trustH} onChange={(e) => { setTrustH(Number(e.target.value)); log(`Offline trust window set to ${e.target.selectedOptions[0].text}`); }}>
                  <option value={1}>1 hour</option><option value={6}>6 hours</option><option value={24}>24 hours</option><option value={72}>3 days</option><option value={168}>7 days</option>
                </select>
                <label className="check">
                  <input type="checkbox" checked={allowNormal} onChange={(e) => { setAllowNormal(e.target.checked); applyNormalRule(e.target.checked, season); log(e.target.checked ? "Normal cars allowed over open fords" : "Normal cars: no fords at all"); }} />
                  Normal cars may use fords marked “normal cars OK”
                </label>
                <fieldset>
                  <legend>Season rule: no fords for normal cars between these dates</legend>
                  <form className="season" onSubmit={(e: FormEvent<HTMLFormElement>) => {
                    e.preventDefault();
                    const fd = new FormData(e.currentTarget); const s = { from: fd.get("from") as string, to: fd.get("to") as string };
                    if (!s.from || !s.to) return;
                    setSeason(s); applyNormalRule(allowNormal, s); log(`Season rule set: ${s.from} to ${s.to}`);
                  }}>
                    <label htmlFor="from">From</label><input id="from" name="from" type="date" defaultValue={today} />
                    <label htmlFor="to">To</label><input id="to" name="to" type="date" />
                    <button type="submit" className="btn">Set rule</button>
                  </form>
                  {season && (
                    <p className="note">
                      {season.from} to {season.to} · {seasonActive ? "active now" : "not active today"}. It starts by itself; ending it needs a manager.
                      {" "}<button type="button" className="link" onClick={() => { setSeason(null); applyNormalRule(allowNormal, null); log("Season rule ended"); }}>End rule</button>
                    </p>
                  )}
                </fieldset>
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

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
import { BOUNDS, MAX_BOUNDS, toDisplay } from "../components/ReserveMap";
import { createRoadNetwork } from "../data/roadSource";
import { POIS } from "../data/pois";
import { WATER_CROSSINGS, type WaterCrossing } from "../data/waterCrossings";
import { distanceMeters, formatDistance, type LatLng } from "../lib/geo";
import { poseAlong } from "../lib/sim";
import type { RoadNetwork } from "../lib/routing";
import { CORE_FORDS, GUESTS, SEED_HISTORY, START_MIN, type Guest, type Vehicle } from "./scenario";
import "./ops-demo.css";

type CrossState = "open" | "caution" | "closed";
type Tab = "guests" | "crossings" | "notices" | "checkin" | "settings" | "history";

const STATE_LABEL: Record<CrossState, string> = { open: "Normal cars OK", caution: "4×4 only", closed: "Fully blocked" };
const SPEED_M_PER_MIN = 420; // ~25 km/h
const TICK_MS = 250;
const MIN_PER_TICK = 0.125; // 30x: one real second = 30 demo seconds
const ME = "Callan (manager)";

const fmt = (min: number) => {
  const m = Math.floor(min);
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const pairKey = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);
const PAIR_TO_CROSSING = new Map<string, string>();
for (const w of WATER_CROSSINGS) for (const [a, b] of w.edges) PAIR_TO_CROSSING.set(pairKey(a, b), w.key);
const poiName = (nodeId?: string) => POIS.find((p) => p.nodeId === nodeId)?.name ?? "the reserve";
const crossingName = (w: WaterCrossing) => (w.kind === "bridge" ? w.name : `Ford ${w.key}`);

const INITIAL_STATES: Record<string, CrossState> = Object.fromEntries(
  WATER_CROSSINGS.map((w) => [w.key, w.kind === "bridge" || CORE_FORDS.includes(w.key) ? "open" : "caution"]),
);

// shortcut: masks crossings by filtering the network's private adjacency, fine for a demo;
// the real build does this inside RoadNetwork's search (Crossing Control spec, task C3).
const netCache = new Map<string, RoadNetwork>();
function netWithout(blocked: readonly string[]): RoadNetwork {
  const id = blocked.join(",");
  let net = netCache.get(id);
  if (!net) {
    net = createRoadNetwork();
    const set = new Set(blocked);
    const adj = (net as unknown as { adj: Map<string, { to: string }[]> }).adj;
    for (const [node, links] of adj) {
      adj.set(node, links.filter((l) => !set.has(PAIR_TO_CROSSING.get(pairKey(node, l.to)) ?? "")));
    }
    netCache.set(id, net);
  }
  return net;
}

interface Drive { path: LatLng[]; totalM: number; fallback: boolean }

function blockedFor(states: Record<string, CrossState>, vehicle: Vehicle, normalCarsBarred: boolean): string[] {
  return WATER_CROSSINGS.filter((w) => {
    const s = states[w.key];
    if (s === "closed") return true;
    if (vehicle !== "normal") return false;
    return s === "caution" || (normalCarsBarred && w.kind === "ford");
  }).map((w) => w.key);
}

/** Route from a position to a place under the vehicle's rules; warned fallback if there is none. */
function driveFrom(pos: LatLng, destNode: string, blocked: string[]): Drive | null {
  for (const [list, fallback] of [[blocked, false], [[] as string[], true]] as const) {
    const net = netWithout(list);
    const snap = net.nearestRoadPoint(pos);
    const r = snap ? net.routeFrom(snap, destNode) : null;
    if (r && r.path.length > 1) return { path: r.path, totalM: r.totalM, fallback };
  }
  return null;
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
  const replan = (st: Record<string, CrossState>, barred: boolean): number => {
    let changed = 0;
    const next: Record<string, Drive & { doneM: number }> = {};
    for (const g of guests) {
      if (g.signal !== "live" || !g.to || g.returned) continue;
      const at = posRef.current[g.id];
      if (!at) continue;
      const dest = netWithout([]).node(g.to);
      const arrived = !!dest && distanceMeters(at, dest) < 60;
      const d = arrived ? { path: [at, at], totalM: 0, fallback: false } : driveFrom(at, g.to, blockedFor(st, g.vehicle, barred));
      if (!d) continue;
      const old = drivesRef.current[g.id];
      if (old && Math.abs(old.totalM - old.doneM - d.totalM) > 150) changed++;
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
    const near = nearRestricted(g);
    if (near) return { level: "warn", text: `Normal car last seen near ${crossingName(near)} (${STATE_LABEL[states[near.key] === "open" ? "caution" : states[near.key]].toLowerCase()})` };
    if (g.sos?.acked) return { level: "warn", text: "Stuck · acknowledged, help on the way" };
    if (g.signal === "live") {
      const d = drives[g.id];
      if (d && d.doneM >= d.totalM) return { level: "ok", text: `Live · at ${poiName(g.to)}` };
      return { level: "ok", text: `Live · heading to ${poiName(g.to)}${d?.fallback ? " · no route for a normal car, warned" : ""}` };
    }
    if (g.signal === "stale") return { level: "quiet", text: `Last seen ${Math.round(now - (g.lastSeenMin ?? now))} min ago` };
    if (g.signal === "none") return { level: "quiet", text: `No live position · plan filed, due back ${fmt(g.plan?.dueMin ?? 0)}` };
    if (g.signal === "unshared") return { level: "quiet", text: "On the reserve · location not shared" };
    return { level: "quiet", text: "Checked in · app not opened yet" };
  };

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
  const guestMarkers = useRef(new Map<string, { marker: maplibregl.Marker; el: HTMLButtonElement }>());
  const crossMarkers = useRef(new Map<string, HTMLButtonElement>());
  const pick = useRef({ guest: (_: string) => {}, crossing: (_: string) => {} });
  pick.current = {
    guest: (id) => { setSelGuest(id); setTab("guests"); },
    crossing: (key) => { setSelCrossing(key); setTab("crossings"); },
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
      bounds: BOUNDS, fitBoundsOptions: { padding: 16 }, maxBounds: MAX_BOUNDS, minZoom: 11.5, maxZoom: 18,
      attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false, renderWorldCopies: false,
    });
    mapRef.current = map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.on("load", () => {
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
      m.el.className = `g-mark g-${g.signal} g-${st.level}${selGuest === g.id ? " sel" : ""}`;
      m.el.textContent = g.party.split(" ")[0].slice(0, 2);
      m.el.setAttribute("aria-label", `${g.party}: ${st.text}`);
    }
  });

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
      else if (sel.from) {
        const r = netWithout(blockedFor(states, sel.vehicle, normalCarsBarred)).route(sel.from, sel.to) ?? netWithout([]).route(sel.from, sel.to);
        path = r?.path ?? null;
        planned = true;
      }
    }
    (map.getSource("route") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: path ? [{ type: "Feature", properties: { planned }, geometry: { type: "LineString", coordinates: path.map((p) => toDisplay(p.lng, p.lat)) } }] : [],
    });
  }, [mapReady, selGuest, drives[selGuest ?? ""]?.path, states, normalCarsBarred]); // eslint-disable-line react-hooks/exhaustive-deps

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
          {d && live && <><dt>Drive</dt><dd>{formatDistance(Math.max(0, d.totalM - d.doneM))} to go{d.fallback ? " · warned: only route crosses a restricted ford" : ""}</dd></>}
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
          {sel.sos && !sel.sos.acked && (
            <button type="button" className="btn primary" onClick={() => { patchGuest(sel.id, { sos: { ...sel.sos!, acked: true } }); log(`${sel.party}: alert acknowledged`); }}>
              Acknowledge alert
            </button>
          )}
          {!sel.returned && (
            <button type="button" className="btn" onClick={() => { patchGuest(sel.id, { returned: true }); log(`${sel.party}: marked returned`); }}>
              Mark returned
            </button>
          )}
        </div>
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
          <span className="clock" aria-label="Demo time">{fmt(now)}</span>
          <button type="button" className="btn" onClick={() => setPaused((p) => !p)}>{paused ? "Resume" : "Pause"}</button>
        </div>
      </header>

      <div className="ops-body">
        <section className="ops-map" aria-label="Reserve map">
          <div ref={mapEl} className="map-gl" />
          <div className="legend">
            <span><i className="lg x-open" />Normal cars OK</span>
            <span><i className="lg x-caution" />4×4 only</span>
            <span><i className="lg x-closed" />Fully blocked</span>
            <span><i className="lg g-live" />Live</span>
            <span><i className="lg g-stale" />Last seen</span>
            <span><i className="lg g-alert" />Needs attention</span>
          </div>
        </section>

        <section className="ops-panel">
          <nav className="tabs" aria-label="Sections">
            {([["guests", `Guests (${guests.filter((g) => !g.returned).length})`], ["crossings", "Crossings"], ["notices", "Notices"], ["checkin", "Check-in"], ["settings", "Settings"], ["history", "History"]] as [Tab, string][]).map(([id, label]) => (
              <button key={id} type="button" className={tab === id ? "tab on" : "tab"} onClick={() => setTab(id)}>{label}</button>
            ))}
          </nav>

          <div className="panel-scroll">
            {tab === "guests" && (guestDetail || (
              <>
                {attention.length > 0 && <><h3>Needs attention</h3><ul className="rows">{attention.map(guestRow)}</ul></>}
                <h3>On the reserve</h3>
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
                {crossingGroups.map(([title, list]) => (
                  <div key={title}>
                    <h3>{title}</h3>
                    <ul className="rows">
                      {list.map((w) => (
                        <li key={w.key} id={`row-${w.key}`} className={`xrow${selCrossing === w.key ? " sel" : ""}`}>
                          <button type="button" className="xname" onClick={() => setSelCrossing(w.key)}>{crossingName(w)}</button>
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
                      <span className="faint">{fmt(n.atMin)} · received by {reachable} of {reachable + unreached} phones · {unreached} waiting for signal</span>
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

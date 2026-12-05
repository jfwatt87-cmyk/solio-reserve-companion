/**
 * PROOF OF CONCEPT — the reserve map for the poc pages, drawn with whatever markers, blocked roads, areas and
 * lines the page hands it. Guests get the artwork, as in the guest app. Staff (`real`) get the ground as it is:
 * satellite pictures at true positions, with our own roads and reserve edge on top so the map still reads when
 * the pictures cannot load.
 */
import { useEffect, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import type { GeoJSONSource, Map as MLMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import tilesMeta from "../assets/tiles-meta.json";
import { BOUNDS, poiPinSVG, toDisplay } from "../components/ReserveMap";
import { createRoadNetwork } from "../data/roadSource";
import { POIS, poiWorld, type Poi } from "../data/pois";
import { RESERVE_BOUNDARY, boundaryGeoJSON } from "../data/boundary";
import { distanceMeters, type LatLng } from "../lib/geo";
import type { RoadNetwork } from "../lib/routing";
import { edgesOf, withoutEdges } from "./edges";

export const NET = createRoadNetwork();
export const EDGES = edgesOf(NET);
const netCache = new Map<string, RoadNetwork>();
/** The road network with the blocked sections taken out. */
export function netWithout(blocked: readonly number[]): RoadNetwork {
  const id = [...new Set(blocked)].sort((x, y) => x - y).join(",");
  let net = netCache.get(id);
  if (!net) { net = withoutEdges(createRoadNetwork(), blocked); netCache.set(id, net); }
  return net;
}
/** Metres by road from a position to a place, never through a blocked section; null when there is no way. */
export function driveTo(from: LatLng, nodeId: string, blocked: readonly number[]): { path: LatLng[]; totalM: number } | null {
  const net = netWithout(blocked);
  const snap = net.nearestRoadPoint(from);
  const r = snap ? net.routeFrom(snap, nodeId) : null;
  return r && r.path.length > 1 ? { path: r.path, totalM: r.totalM } : null;
}
/** The drive from one position to another (a ranger to a guest), never through a blocked section; null when there is no way. */
export function driveBetween(from: LatLng, to: LatLng, blocked: readonly number[]): { path: LatLng[]; totalM: number; offM: number } | null {
  const net = netWithout(blocked);
  const a = net.nearestRoadPoint(from), b = net.nearestRoadPoint(to);
  if (!a || !b) return null;
  if (a.edgeId === b.edgeId) return { path: [a.point, b.point], totalM: Math.abs(a.alongToAM - b.alongToAM), offM: b.gapM };
  let best: { path: LatLng[]; totalM: number; offM: number } | null = null;
  // to either end of the road section they are on, then along it to them: the shorter of the two
  for (const [end, along, tail] of [[b.aId, b.alongToAM, b.pathToA], [b.bId, b.alongToBM, b.pathToB]] as const) {
    const r = net.routeFrom(a, end);
    if (r && (!best || r.totalM + along < best.totalM)) best = { path: [...r.path, ...[...tail].reverse()], totalM: r.totalM + along, offM: b.gapM };
  }
  return best;
}
export const nearestPoi = (at: LatLng) => {
  let best = POIS[0], d = Infinity;
  for (const p of POIS) { const x = distanceMeters(at, poiWorld(p)); if (x < d) { d = x; best = p; } }
  return best.name;
};
/** Which places a block would cut off from the Main Gate (the "this cuts off…" warning). */
export function cutOff(already: readonly number[], extra: readonly number[]): string[] {
  const before = netWithout(already), after = netWithout([...already, ...extra]);
  return POIS.filter((p) => p.nodeId !== "gate" && before.route("gate", p.nodeId) && !after.route("gate", p.nodeId)).map((p) => p.name);
}

type Box = [number, number, number, number];
const around = ([w, s, e, n]: Box, x: number, y: number): [[number, number], [number, number]] => [[w - (e - w) * x, s - (n - s) * y], [e + (e - w) * x, n + (n - s) * y]];
const ART_BOX = BOUNDS as Box;
const edge = RESERVE_BOUNDARY.flatMap((b) => b.outer);
const REAL_BOX: Box = [Math.min(...edge.map((p) => p.lng)), Math.min(...edge.map((p) => p.lat)), Math.max(...edge.map((p) => p.lng)), Math.max(...edge.map((p) => p.lat))];
// shortcut: Esri's public World Imagery tiles with no account and nothing saved for no signal; fine on this computer,
// the real build needs licensed pictures that are stored on the staff phones.
const SATELLITE = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
// Map taps arrive in the artwork's display grid; over the reserve it is near enough a straight-line
// transform of lng/lat, so invert it from three samples (as the ops demo does).
const fromDisplay = (() => {
  const o = { lng: 36.92, lat: -0.2 }; const h = 0.01;
  const d0 = toDisplay(o.lng, o.lat); const dx = toDisplay(o.lng + h, o.lat); const dy = toDisplay(o.lng, o.lat + h);
  const a = (dx[0] - d0[0]) / h, b = (dy[0] - d0[0]) / h, c = (dx[1] - d0[1]) / h, d = (dy[1] - d0[1]) / h;
  const det = a * d - b * c;
  return (x: number, y: number): LatLng => { const u = x - d0[0], v = y - d0[1]; return { lng: o.lng + (d * u - b * v) / det, lat: o.lat + (-c * u + a * v) / det }; };
})();
const ring = (c: LatLng, radiusM: number, at: (p: LatLng) => [number, number]) => Array.from({ length: 49 }, (_, k) => {
  const t = (k / 48) * 2 * Math.PI;
  return at({ lng: c.lng + (radiusM * Math.sin(t)) / 111320, lat: c.lat + (radiusM * Math.cos(t)) / 110574 });
});

export interface Mark { key: string; at: LatLng; cls: string; text: string; title: string; onClick?: () => void }
export interface Area { at: LatLng; radiusM: number; state: "closed" | "caution" | "draft" }
interface Props {
  marks: Mark[];
  /** Road section id → "closed" (blocked) or "caution" (take care). */
  roads: Record<number, "closed" | "caution">;
  areas: Area[];
  /** A track or a route to draw. */
  line?: { path: LatLng[]; dashed?: boolean } | null;
  focus?: LatLng | null;
  /** Bring all of these into view (a route, or two people). */
  fit?: LatLng[] | null;
  onTap?: (at: LatLng) => void;
  onPoi?: (p: Poi) => void;
  /** Staff: the real ground, not the artwork. Fixed for the life of the map. */
  real?: boolean;
}

export function PocMap(props: Props) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const [ready, setReady] = useState(false);
  const live = useRef(props); live.current = props;
  const made = useRef(new Map<string, { marker: maplibregl.Marker; el: HTMLButtonElement }>());
  const real = !!props.real;
  const box = real ? REAL_BOX : ART_BOX;
  /** Where a real position sits on this map: as it is, or moved onto the artwork's grid. */
  const at = (p: LatLng): [number, number] => (real ? [p.lng, p.lat] : toDisplay(p.lng, p.lat));

  useEffect(() => {
    if (!el.current) return;
    const tileBase = new URL(".", document.baseURI).href;
    const map = new maplibregl.Map({
      container: el.current,
      style: {
        version: 8,
        sources: { solio: real
          ? { type: "raster", tiles: [SATELLITE], tileSize: 256, maxzoom: 17, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" }
          : { type: "raster", tiles: [`${tileBase}tiles/{z}/{x}/{y}.jpg`], tileSize: tilesMeta.tileSize, minzoom: tilesMeta.minzoom, maxzoom: tilesMeta.maxzoom,
              bounds: tilesMeta.bounds as Box, scheme: "xyz", attribution: "Illustration © Solio Game Reserve — Jen Carr-Hartley, Kim K’ Art" },
        },
        layers: [{ id: "bg", type: "background", paint: { "background-color": real ? "#5d6548" : "#f2efe6" } }, { id: "solio", type: "raster", source: "solio", paint: { "raster-fade-duration": 0 } }],
      },
      bounds: box, fitBoundsOptions: { padding: 24 }, maxBounds: real ? around(box, 0.5, 0.5) : around(box, 2, 0.15), minZoom: real ? 10 : tilesMeta.minzoom, maxZoom: 18, // below the artwork's smallest tiles the map is blank (a short map on a phone)
      attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false, renderWorldCopies: false,
    });
    mapRef.current = map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right"); // where the guest app has them, clear of the gate pins at the top
    map.on("load", () => {
      const empty = { type: "FeatureCollection" as const, features: [] };
      const round = { "line-cap": "round" as const, "line-join": "round" as const };
      if (real) {
        // Our own roads and reserve edge: they need no signal, and satellite pictures do not show which track is a road.
        map.addSource("edge", { type: "geojson", data: boundaryGeoJSON() });
        map.addLayer({ id: "edge", type: "line", source: "edge", layout: round, paint: { "line-color": "#f4efe6", "line-width": 2, "line-dasharray": [3, 2] } });
        map.addSource("net", { type: "geojson", data: { type: "FeatureCollection", features: [...EDGES.values()].map((e) => ({ type: "Feature" as const, properties: {}, geometry: { type: "LineString" as const, coordinates: e.geom.map(at) } })) } });
        map.addLayer({ id: "net-casing", type: "line", source: "net", layout: round, paint: { "line-color": "#2b2417", "line-width": 4, "line-opacity": 0.55 } });
        map.addLayer({ id: "net", type: "line", source: "net", layout: round, paint: { "line-color": "#f4efe6", "line-width": 1.8 } });
      }
      map.addSource("areas", { type: "geojson", data: empty });
      map.addLayer({ id: "areas-fill", type: "fill", source: "areas", paint: { "fill-color": ["match", ["get", "state"], "closed", "#a6442e", "caution", "#c8932f", "#2b2417"], "fill-opacity": 0.18 } });
      map.addLayer({ id: "areas-line", type: "line", source: "areas", paint: { "line-color": ["match", ["get", "state"], "closed", "#a6442e", "caution", "#b07f22", "#2b2417"], "line-width": 2, "line-dasharray": [2, 1.5] } });
      map.addSource("roads", { type: "geojson", data: empty });
      map.addLayer({ id: "roads-casing", type: "line", source: "roads", layout: round, paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.85 } });
      map.addLayer({ id: "roads-status", type: "line", source: "roads", layout: round, paint: { "line-color": ["match", ["get", "state"], "closed", "#a6442e", "#c8932f"], "line-width": 5 } });
      map.addSource("line", { type: "geojson", data: empty });
      map.addLayer({ id: "line-casing", type: "line", source: "line", layout: round, paint: { "line-color": "#ffffff", "line-width": 8, "line-opacity": 0.9 } });
      map.addLayer({ id: "line-solid", type: "line", source: "line", filter: ["!", ["get", "dashed"]], layout: round, paint: { "line-color": "#2a3122", "line-width": 4 } });
      map.addLayer({ id: "line-dashed", type: "line", source: "line", filter: ["get", "dashed"], layout: round, paint: { "line-color": "#2a3122", "line-width": 3, "line-dasharray": [1.2, 1.4] } });
      map.on("click", (e) => live.current.onTap?.(real ? { lng: e.lngLat.lng, lat: e.lngLat.lat } : fromDisplay(e.lngLat.lng, e.lngLat.lat)));
      for (const p of POIS) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "p-mark"; b.innerHTML = `${poiPinSVG(p.kind)}<span></span>`; b.lastElementChild!.textContent = p.name;
        b.addEventListener("click", (e) => { e.stopPropagation(); live.current.onPoi?.(p); });
        const wrap = document.createElement("div"); wrap.appendChild(b); // maplibre owns the wrapper's class and transform
        const w = poiWorld(p);
        new maplibregl.Marker({ element: wrap, anchor: "bottom" }).setLngLat(at(w)).addTo(map);
      }
      // Zoomed right out, the place names sit on top of each other: pins alone until there is room.
      const far = () => el.current?.classList.toggle("far", map.getZoom() < 12.6);
      map.on("zoom", far);
      map.resize();
      map.fitBounds(box, { padding: 24, duration: 0 });
      far();
      setReady(true);
    });
    const markers = made.current;
    // The panel beside the map changes size (notices, a phone turning): keep the canvas matched to its box.
    const watch = new ResizeObserver(() => map.resize());
    watch.observe(el.current);
    return () => { watch.disconnect(); map.remove(); mapRef.current = null; markers.clear(); setReady(false); };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    (map.getSource("roads") as GeoJSONSource).setData({ type: "FeatureCollection", features: Object.entries(props.roads).flatMap(([id, state]) => {
      const e = EDGES.get(Number(id));
      return e ? [{ type: "Feature" as const, properties: { state }, geometry: { type: "LineString" as const, coordinates: e.geom.map(at) } }] : [];
    }) });
    (map.getSource("areas") as GeoJSONSource).setData({ type: "FeatureCollection", features: props.areas.map((a) => ({
      type: "Feature" as const, properties: { state: a.state }, geometry: { type: "Polygon" as const, coordinates: [ring(a.at, a.radiusM, at)] },
    })) });
    const path = props.line?.path ?? [];
    (map.getSource("line") as GeoJSONSource).setData({ type: "FeatureCollection", features: path.length > 1 ? [{
      type: "Feature" as const, properties: { dashed: !!props.line?.dashed }, geometry: { type: "LineString" as const, coordinates: path.map(at) },
    }] : [] });
  }, [ready, props.roads, props.areas, props.line]);

  // Markers: made once per key, then moved and restyled.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const keep = new Set(props.marks.map((m) => m.key));
    for (const [key, m] of made.current) if (!keep.has(key)) { m.marker.remove(); made.current.delete(key); }
    for (const m of props.marks) {
      let have = made.current.get(m.key);
      if (!have) {
        const b = document.createElement("button");
        b.type = "button";
        b.addEventListener("click", (e) => { e.stopPropagation(); live.current.marks.find((x) => x.key === m.key)?.onClick?.(); });
        const wrap = document.createElement("div"); wrap.appendChild(b);
        have = { el: b, marker: new maplibregl.Marker({ element: wrap, anchor: "center" }).setLngLat(at(m.at)).addTo(map) };
        made.current.set(m.key, have);
      }
      have.marker.setLngLat(at(m.at));
      have.el.className = `m ${m.cls}`; have.el.textContent = m.text; have.el.title = m.title; have.el.setAttribute("aria-label", m.title);
    }
  }, [ready, props.marks]);

  const f = props.focus;
  useEffect(() => {
    if (f && mapRef.current) mapRef.current.easeTo({ center: at(f), zoom: Math.max(mapRef.current.getZoom(), 13.2), duration: 250 });
  }, [f]); // a new object each time something is chosen, so choosing the same place again brings the map back

  const fit = props.fit;
  useEffect(() => {
    if (!fit?.length || !mapRef.current) return;
    const b = new maplibregl.LngLatBounds();
    for (const p of fit) b.extend(at(p));
    mapRef.current.resize(); // the map may have just changed size (a phone going to the big map)
    mapRef.current.fitBounds(b, { padding: 56, maxZoom: 16, duration: 250 });
  }, [fit]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={real ? "poc-map real" : "poc-map"}>
      <div ref={el} className="map-gl" />
      <button type="button" className="btn whole" onClick={() => mapRef.current?.fitBounds(box, { padding: 24, duration: 250 })}>Whole map</button>
    </div>
  );
}

/** Published reports as the map draws them: the blocked or take-care roads, the area circles. */
export function drawFeed(feed: { state: string; effect: string | null; lat: number; lng: number; radius: number | null; edgeIds: number[] }[]) {
  const roads: Record<number, "closed" | "caution"> = {};
  const areas: Area[] = [];
  for (const f of feed) {
    for (const id of f.edgeIds) roads[id] = "closed";
    if (f.effect === "area" && f.radius) areas.push({ at: f, radiusM: f.radius, state: "closed" });
  }
  return { roads, areas, blocked: Object.keys(roads).map(Number) };
}

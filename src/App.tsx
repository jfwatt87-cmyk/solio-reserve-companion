import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ReserveMap } from "./components/ReserveMap";
import coverLogo from "./assets/solio-logo.png";
import { createGeoReference, pixelWorld, MAP_MARGIN, NAV_ENABLED } from "./data/reserve";
import { insideReserveBuffered } from "./data/boundary";
import { createRoadNetwork, NODE_PIXEL } from "./data/roadSource";
import { PLACES, POIS, poiWorld, type Poi } from "./data/pois";
import { type Tour } from "./data/tours";
import { CHECKLIST, CHECKLIST_IDS, matches, type ChecklistItem } from "./data/checklist";
import { COLOURS, SIZES, type Colour, type Size } from "./data/birdTraits";
import birdMedia from "./data/birdMedia.json";
import { loadSeen, saveSeen, seenStorage } from "./lib/seenLog";
import {
  distanceMeters,
  destinationPoint,
  pointToPathMeters,
  projectOnPathFrom,
  formatDistance,
  type LatLng,
} from "./lib/geo";
import { stepInstruction, type RoadSnap, type Route, type RouteStep } from "./lib/routing";
import {
  GOOD_FIX_M,
  ROUTE_AGREE_M,
  gatedOriginCandidates,
  resolveOrigin,
  originFailureMessage,
  type Fix,
} from "./lib/navOrigin";
import { ARRIVE_M, arrivedAt, pathLength, poseAlong } from "./lib/sim";
import { precacheTiles, tilesAlreadyCached, verifyTilesCached, invalidateTileCache, requestPersistentStorage } from "./lib/precache";
import { navAuthCached, refreshNavAuth } from "./lib/navAuth";
import { detectInApp, type InAppInfo } from "./lib/inapp";

type Tab = "explore" | "birds" | "about";
type Source = "sim" | "gps";
// A guest-friendly rendering of a GeolocationPositionError: a short headline plus
// (for permission-denied) the exact per-OS steps to switch location back on.
type GpsError = { title: string; detail: string; steps?: string[] };

// The Chromium install prompt event (not in the TS DOM lib) + iOS Safari's
// non-standard navigator.standalone, both used by the Add-to-Home-Screen hint.
type BeforeInstallPromptEvent = Event & { prompt: () => Promise<void> };
type NavigatorStandalone = Navigator & { standalone?: boolean };

const SPEED_MPS = 15; // simulated game-drive speed (~54 km/h peak on tracks)
const ETA_MPS = 7;    // display-only ETA speed (~25 km/h — realistic on game-drive tracks)
// GOOD_FIX_M (the ≤50 m precise-fix threshold) now lives in lib/navOrigin —
// the shared gate every routing consumer goes through (D115).
// A GPS fix older than this is not evidence of where the guest is NOW — a
// vehicle covers ~200 m in 15 s at game-drive speed. watchPosition delivers
// ~1/s when healthy, so a stale snapshot means the signal is gone.
const FIX_FRESH_MS = 15_000;
// A looping demo patrol through network nodes (see data/roadSource.ts). Each leg
// is routed along the traced roads, so the demo dot drives the drawn tracks.
const PATROL = ["gate", "j1", "jw", "j2", "j3", "j4", "naribo", "j5", "choroa", "j2", "j1", "gate"];

// Guest mode (the QR / plain URL) is the default: real GPS, no simulator. Demo
// mode (?demo) keeps the patrol dot + speed/detour controls for pitching and for
// anyone exploring from home. Everything else (?tab, ?poi, ?nav, ?skipWelcome) is
// unchanged. Read once at module load so it's stable for the whole session.
const IS_DEMO =
  typeof window !== "undefined" && new URLSearchParams(window.location.search).has("demo");

// Platform sniff for the per-OS "re-enable location" instructions (display only).
const UA = typeof navigator === "undefined" ? "" : navigator.userAgent;
const IS_IOS = /iPad|iPhone|iPod/.test(UA) || (/Macintosh/.test(UA) && typeof document !== "undefined" && "ontouchend" in document);

export default function App() {
  const georef = useMemo(() => createGeoReference(), []);
  // Lazy routing graph: building it (thousands of nodes, per-segment haversine)
  // costs real main-thread time on low-end phones, and a guest with navigation
  // held (NAV_ENABLED=false, no ?demo) never routes at all — so the graph is
  // constructed on the first actual call, not at startup.
  const network = useMemo(() => {
    type Net = ReturnType<typeof createRoadNetwork>;
    let real: Net | null = null;
    const get = () => (real ??= createRoadNetwork());
    return {
      route: (...args: Parameters<Net["route"]>) => get().route(...args),
      alternatives: (...args: Parameters<Net["alternatives"]>) => get().alternatives(...args),
      // Raw nearestNode is deliberately NOT exposed (D115): every live-position
      // snap must go through lib/navOrigin's gated resolution, and every route
      // FROM a live position must be built with routeFrom/alternativesFrom so
      // the approach leg is part of the route. Position-free routing (sim
      // patrol legs, POI-to-POI) uses node ids directly.
      routeFrom: (...args: Parameters<Net["routeFrom"]>) => get().routeFrom(...args),
      alternativesFrom: (...args: Parameters<Net["alternativesFrom"]>) => get().alternativesFrom(...args),
      nearestRoadPoints: (...args: Parameters<Net["nearestRoadPoints"]>) => get().nearestRoadPoints(...args),
    };
  }, []);

  const patrolPath = useMemo<LatLng[]>(() => {
    // Demo-only: the sim patrol is unreachable in guest mode, so don't pay for
    // routing its legs (which would force the lazy graph to build) at startup.
    if (!IS_DEMO) return [];
    // Waypoints present in the active network (GIS imports may name junctions
    // differently); route every leg on-road, falling back to the node points.
    const ids = PATROL.filter((id) => NODE_PIXEL.has(id));
    const path: LatLng[] = [];
    for (let i = 1; i < ids.length; i++) {
      const leg = network.route(ids[i - 1], ids[i]);
      const pts = leg
        ? leg.path
        : [ids[i - 1], ids[i]].map((id) => { const p = NODE_PIXEL.get(id)!; return pixelWorld(p.x, p.y); });
      path.push(...(path.length ? pts.slice(1) : pts));
    }
    return path;
  }, [network]);

  const [tab, setTab] = useState<Tab>(() => {
    if (typeof window === "undefined") return "explore";
    const t = new URLSearchParams(window.location.search).get("tab");
    return t === "birds" || t === "about" ? t : "explore";
  });
  const [source, setSource] = useState<Source>(IS_DEMO ? "sim" : "gps");
  // Start with the camera NOT chasing the demo dot, so the map is immediately
  // draggable on open. Following turns on when you drive (or tap ◎ Recentre).
  const [follow, setFollow] = useState(false);

  // Simulation state.
  const [simPath, setSimPath] = useState<LatLng[]>(patrolPath);
  const [simDist, setSimDist] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speedMult, setSpeedMult] = useState(1);
  const drivingNav = useRef(false);

  // Self-guided tour state.
  const [tour, setTour] = useState<Tour | null>(null);
  const [tourStop, setTourStop] = useState(0);
  const [tourAtStop, setTourAtStop] = useState(false);
  const tourDriving = useRef(false);

  const [driving, setDriving] = useState(false);
  const [activeRoute, setActiveRoute] = useState<Route | null>(null);
  // Route choices for the current destination (best first); index of the picked one.
  const [routeOptions, setRouteOptions] = useState<Route[]>([]);
  const [selectedRouteIdx, setSelectedRouteIdx] = useState(0);
  const detouring = useRef(false);   // sim is off-route (demo detour) — pause the on-rail pose
  const lastReroute = useRef(0);     // debounce live re-routing
  const [mapFull, setMapFull] = useState(false);
  const [mapLoaded, setMapLoaded] = useState(false); // gate the splash until the map is interactive
  const panelBodyRef = useRef<HTMLDivElement>(null);

  // Live position + heading. Demo starts on the patrol dot; a guest starts with
  // no position (null) until their first real GPS fix lands.
  const [user, setUser] = useState<LatLng | null>(() => (IS_DEMO ? poseAlong(patrolPath, 0).pos : null));
  const [heading, setHeading] = useState<number | null>(() => (IS_DEMO ? poseAlong(patrolPath, 0).heading : null));
  // GPS state for the guest onboarding UX: a friendly error (denied/unavailable/
  // timeout) and the latest fix accuracy in metres (null until the first fix).
  const [gpsError, setGpsError] = useState<GpsError | null>(null);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const userRef = useRef(user);
  userRef.current = user;
  // The last GPS fix as ONE atomic snapshot — position, sanitised accuracy and
  // timestamp from the same geolocation callback. Routing must never judge a
  // position by a different generation's accuracy, keep trusting a "good"
  // accuracy through a GPS error/outage, or trust one forever (D115 review,
  // MAJOR 4): the error callback and the watch teardown null it, and
  // `routingFix()` refuses anything older than FIX_FRESH_MS.
  const fixRef = useRef<{ pos: LatLng; accuracy: number | null; at: number } | null>(null);
  // Timer that expires the RENDERED fix state when the watch goes silent past
  // FIX_FRESH_MS. routingFix() enforces freshness at interaction time, but
  // nothing re-rendered when the deadline passed: `accuracy` stayed at its
  // last good value, so the paused strip never appeared and the popup's memo
  // kept a routed number indefinitely (round-3 review, MAJOR — original
  // finding 4 re-rejected). Re-armed on every success callback.
  const fixStaleTimer = useRef<number | null>(null);

  const [selectedPoiId, setSelectedPoiId] = useState<string | null>(null);
  const [openPoiId, setOpenPoiId] = useState<string | null>(
    () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("poi")),
  );
  const [destPoiId, setDestPoiId] = useState<string | null>(
    // ?nav= must respect the navigation hold like every other entry point —
    // otherwise a shared/bookmarked URL draws a route no UI can dismiss. At
    // first paint the runtime authorization is whatever verdict is stored
    // (default-deny); the refresh effect below re-checks the server.
    () => (typeof window === "undefined" || !NAV_ENABLED || !navAuthCached() ? null : new URLSearchParams(window.location.search).get("nav")),
  );
  // Mid-drive waypoints (POI ids, in order) visited before the destination.
  const [stops, setStops] = useState<string[]>([]);

  const [showWelcome, setShowWelcome] = useState(
    () => typeof window === "undefined" || !new URLSearchParams(window.location.search).has("skipWelcome"),
  );
  // In-app browser guard (§3.11): detect once; the guest can dismiss and browse
  // online, but offline caching won't survive an in-app webview, so we warn.
  const inAppInfo = useMemo<InAppInfo>(() => detectInApp(), []);
  const [guardDismissed, setGuardDismissed] = useState(false);
  const showGuard = inAppInfo.degraded && !guardDismissed;

  // Add-to-Home-Screen hint (§3.4): installed PWAs get durable storage + one-tap
  // launch. Android/Chrome fires beforeinstallprompt (native button); iOS and
  // prompt-less Android get per-platform manual steps. Shown on every fresh visit
  // (dismissal is session-only, never persisted) but never in an already-installed
  // (standalone) window or an in-app webview.
  const [installEvt, setInstallEvt] = useState<BeforeInstallPromptEvent | null>(null);
  const [a2hsDismissed, setA2hsDismissed] = useState(false);
  useEffect(() => {
    const onBip = (e: Event) => { e.preventDefault(); setInstallEvt(e as BeforeInstallPromptEvent); };
    window.addEventListener("beforeinstallprompt", onBip);
    return () => window.removeEventListener("beforeinstallprompt", onBip);
  }, []);
  const isStandalone =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(display-mode: standalone)").matches || (navigator as NavigatorStandalone).standalone === true);
  const showA2HS =
    !a2hsDismissed && !isStandalone && !showGuard && !showWelcome && mapLoaded && !inAppInfo.inApp &&
    (inAppInfo.platform === "ios" || inAppInfo.platform === "android");
  function dismissA2HS() {
    setA2hsDismissed(true);
  }
  const [toast, setToast] = useState<string | null>(null);
  // Toasts are transient by definition: auto-dismiss after 6 s (a new toast
  // re-arms the timer). Nothing else ever clears them.
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);
  // Transient notice when a live guest crosses the reserve boundary (buffered).
  const [reserveAlert, setReserveAlert] = useState<string | null>(null);
  const wasInReserve = useRef<boolean | null>(null);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  // Whether a service worker currently controls this page — a prerequisite for
  // precaching. On a FIRST launch the SW registers, activates and claims the
  // page only AFTER the initial load, so this starts false and flips true once
  // control arrives (see the effect below), letting the save start on THIS open
  // rather than requiring a second launch.
  const [swControlled, setSwControlled] = useState(
    () => typeof navigator !== "undefined" && !!navigator.serviceWorker?.controller,
  );
  // Offline precache progress: "saving" while pulling the pyramid, "saved" once
  // the whole reserve is on the device. Drives the quiet status-chip messaging.
  // FAIL CLOSED (post-release audit 2026-07-22): the localStorage flag alone
  // must never render "saved" — iOS can evict Cache Storage while leaving the
  // flag behind, and the old optimistic initial state claimed "works offline"
  // (and suppressed the offline warning) until the async verify resolved. A
  // returning install starts in "checking" and is only promoted to "saved" by
  // the launch-time verification below; if the check stalls, we keep saying
  // "checking", never "saved".
  const [precache, setPrecache] = useState<{ state: "idle" | "checking" | "saving" | "saved"; pct: number }>(
    () => ({ state: tilesAlreadyCached() ? "checking" : "idle", pct: 0 }),
  );
  // Briefly hold the download bar at 100% "saved" after a save we watched, so the
  // completion is visible rather than the bar vanishing at the last percent.
  const [justSaved, setJustSaved] = useState(false);
  // Bumped when a launch-time integrity check finds the saved cache was evicted,
  // to re-trigger the precache effect (a plain state change won't, since its
  // deps are connectivity-only).
  const [cacheNonce, setCacheNonce] = useState(0);
  // Whether the browser granted persistent storage. Best-effort request, but
  // the RESULT matters: without it the saved map is evictable, so the "works
  // offline" claim is qualified and the Home-Screen tip carries real weight.
  const [persisted, setPersisted] = useState(false);
  // Runtime navigation authorization (default-deny, expiring — see lib/navAuth).
  // Compile-time NAV_ENABLED remains the master hold; this is the revocable half.
  const [navAuthed, setNavAuthed] = useState(() => navAuthCached());
  const navOn = NAV_ENABLED && navAuthed;
  // Saved-map durability: persistent storage granted, or installed to the Home
  // Screen (which WebKit exempts from eviction). Anything else is best-effort,
  // so the offline claim is softened and the Home-Screen tip shown.
  const storageDurable = persisted || isStandalone;

  // Failsafe: never let the loading splash outstay its welcome if the map's
  // "idle" event is slow (or never fires on a flaky tile fetch).
  useEffect(() => {
    const t = setTimeout(() => setMapLoaded(true), 6000);
    return () => clearTimeout(t);
  }, []);

  // Connectivity indicator — reinforces the "works offline" story.
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); };
  }, []);

  // Proactive offline precache — once the map is interactive and we're online,
  // pull the whole tile pyramid into the SW cache so the reserve works in dead
  // zones, not just where the guest happened to pan. Runs once per tile version
  // (guarded by localStorage); needs a controlling service worker to be cached,
  // so it's a no-op in dev where the SW is intentionally unregistered.
  // Watch for the service worker taking control (first launch claims the page
  // asynchronously, after load), so the proactive precache below can start on
  // this open instead of waiting for the next one.
  const precacheStarted = useRef(false);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (navigator.serviceWorker.controller) setSwControlled(true);
    const onChange = () => {
      setSwControlled(!!navigator.serviceWorker.controller);
      // A new service worker just took control (a release happened mid-session).
      // A tile release empties the old tile cache, so the "saved" claim must be
      // re-validated NOW — not at next launch — or the chip lies in the bush.
      verifyTilesCached().then((ok) => {
        if (!ok) {
          invalidateTileCache();
          precacheStarted.current = false;
          setPrecache({ state: "idle", pct: 0 });
        }
        setCacheNonce((n) => n + 1); // let the precache effect re-evaluate
      });
    };
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    // `ready` resolves once a worker is active — a backstop in case control
    // arrived before this listener attached.
    navigator.serviceWorker.ready
      .then(() => { if (navigator.serviceWorker.controller) setSwControlled(true); })
      .catch(() => {});
    return () => navigator.serviceWorker.removeEventListener("controllerchange", onChange);
  }, []);

  useEffect(() => {
    // Not gated on mapLoaded: the tile pyramid is fetched directly, so the save
    // can begin during the "preparing" splash rather than after the map shows.
    if (precacheStarted.current || !online || !swControlled) return;
    if (tilesAlreadyCached()) return;
    if (!("serviceWorker" in navigator) || !navigator.serviceWorker.controller) return;
    precacheStarted.current = true;
    const ac = new AbortController();
    setPrecache({ state: "saving", pct: 0 });
    precacheTiles(
      import.meta.env.BASE_URL,
      // Progress never claims "saved" — only the verified final result may.
      ({ done, total }) => setPrecache({ state: "saving", pct: total ? done / total : 0 }),
      ac.signal,
    )
      .then((r) => {
        if (r.saved) {
          setPrecache({ state: "saved", pct: 1 });
          return;
        }
        // Aborted (connectivity flip / unmount) or tiles genuinely failed:
        // clear the started latch so the effect can run again — the old code
        // left it set and the save could never resume within the session.
        precacheStarted.current = false;
        if (!r.aborted) setPrecache({ state: "idle", pct: r.total ? r.done / r.total : 0 });
      })
      .catch(() => {
        precacheStarted.current = false;
        setPrecache({ state: "idle", pct: 0 });
      });
    return () => ac.abort();
  }, [online, swControlled, cacheNonce]);

  // Gentle self-heal: while the map is NOT saved but we look online with a
  // controlling SW, retry every 20 s (covers captive-portal wifi, upstream
  // outages and failed-tile runs) and on returning to the foreground. Cheap:
  // already-cached tiles are skipped, so a retry only pulls what's missing.
  useEffect(() => {
    if (precache.state !== "idle" || !online || !swControlled) return;
    if (tilesAlreadyCached()) return;
    const t = setTimeout(() => setCacheNonce((n) => n + 1), 20_000);
    const onVis = () => {
      if (document.visibilityState === "visible") setCacheNonce((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [precache.state, online, swControlled, cacheNonce]);

  // Integrity guard for silent eviction. iOS can drop the tile cache under
  // storage pressure while leaving the "saved" flag behind, so a returning guest
  // could open the app in a dead zone believing the map is downloaded. On launch,
  // verify the saved tiles still exist: only a passing check promotes the
  // "checking" state to "saved" — the flag alone never does. If the tiles are
  // gone, stop claiming anything and re-pull whenever there's signal. Since iOS
  // can't re-download in the background, every foreground open is our chance to
  // heal.
  useEffect(() => {
    if (precache.state !== "checking") return;
    let cancelled = false;
    verifyTilesCached().then((ok) => {
      if (cancelled) return;
      if (ok) {
        setPrecache({ state: "saved", pct: 1 });
        return;
      }
      invalidateTileCache();
      precacheStarted.current = false;
      setPrecache({ state: "idle", pct: 0 });
      setCacheNonce((n) => n + 1); // re-run the precache effect (deps changed)
    });
    return () => { cancelled = true; };
    // once on launch — later state flips to "saved" are our own doing, not eviction
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ask for persistent storage — WebKit favours Home Screen apps and exempts
  // persistent origins from eviction. Never blocks, but the verdict drives the
  // qualified messaging: only a persistent (or installed) origin gets the
  // unhedged "works offline".
  useEffect(() => {
    requestPersistentStorage().then(setPersisted).catch(() => setPersisted(false));
  }, []);

  // Re-validate the saved map whenever it's about to matter: returning to the
  // foreground (iOS evicts while the app is backgrounded) and the moment
  // connectivity drops (the last chance to warn honestly). Launch-time and
  // controllerchange checks exist above; this closes the long-session gap.
  const lastVerify = useRef(0);
  useEffect(() => {
    if (precache.state !== "saved") return;
    const recheck = () => {
      if (Date.now() - lastVerify.current < 30_000) return; // visibility+online can fire together
      lastVerify.current = Date.now();
      verifyTilesCached().then((ok) => {
        if (ok) return;
        invalidateTileCache();
        precacheStarted.current = false;
        setPrecache({ state: "idle", pct: 0 });
        setCacheNonce((n) => n + 1);
      });
    };
    const onVis = () => { if (document.visibilityState === "visible") recheck(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("offline", recheck);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("offline", recheck);
    };
  }, [precache.state]);

  // Refresh the navigation authorization on launch and whenever we come back
  // online. While NAV_ENABLED is false this resolves to false without fetching.
  useEffect(() => {
    if (!NAV_ENABLED) return;
    let cancelled = false;
    refreshNavAuth(import.meta.env.BASE_URL).then((ok) => { if (!cancelled) setNavAuthed(ok); });
    return () => { cancelled = true; };
  }, [online]);

  // If authorization lapses mid-session (revoked or expired), end any active
  // drive cleanly — otherwise the banner disappears but the route lives on.
  useEffect(() => {
    if (navOn || (!driving && !destPoiId && !tour)) return;
    drivingNav.current = false;
    tourDriving.current = false;
    setTour(null);
    setTourAtStop(false);
    setDriving(false);
    setActiveRoute(null);
    setDestPoiId(null);
    setStops([]);
  }, [navOn, driving, destPoiId, tour]);

  // Flash "Map saved" on the download bar for a moment once a save we started
  // this session completes (not when tiles were already cached on open).
  useEffect(() => {
    if (precache.state !== "saved" || !precacheStarted.current) return;
    setJustSaved(true);
    const t = setTimeout(() => setJustSaved(false), 3000);
    return () => clearTimeout(t);
  }, [precache.state]);

  // Bird photos and calls are saved after the map, never alongside it: on a weak signal the map comes first.
  const [birdSave, setBirdSave] = useState<BirdSave | null>(null);
  useEffect(() => {
    if (precache.state !== "saved" || !online || !swControlled) return;
    return saveBirdMediaForOffline(setBirdSave);
  }, [precache.state, online, swControlled]);

  // Reveal the app as soon as the map is interactive. The offline save carries on behind it, with its own
  // progress bar and status chip. Holding the splash for the save cost up to 30 s on every open over a weak
  // signal, until the save finally finished (on site, 3 Dec 2026).
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (mapLoaded) setRevealed(true);
  }, [mapLoaded]);

  // Reset the panel scroll to the top whenever the tab changes.
  useEffect(() => { panelBodyRef.current?.scrollTo({ top: 0 }); }, [tab]);

  // ---- Simulation loop -----------------------------------------------------
  // The interval updater is PURE: it only computes the next distance (clamped at
  // the end of a driven route, looped on patrol). Arrival side-effects live in
  // the effect below, so StrictMode's double-invoked updaters can't desync state.
  useEffect(() => {
    if (source !== "sim" || !playing) return;
    const tick = 200; // 5 Hz — smooth enough for the demo, far lighter on the main thread
    const handle = setInterval(() => {
      setSimDist((d) => {
        const next = d + (SPEED_MPS * speedMult * tick) / 1000;
        const len = pathLength(simPath);
        if (next < len) return next;
        return drivingNav.current ? len : next - len; // park at the end / loop the patrol
      });
    }, tick);
    return () => clearInterval(handle);
  }, [source, playing, speedMult, simPath]);

  // Arrival handling — fires once when the destination is reached. In sim that's
  // the end of the driven path; on real GPS it's coming within ARRIVE_M of the POI,
  // or reaching the END of the route. The route ends at the POI's road node, which
  // sits 67–282 m off the POI itself (pois bind to the nearest road), so a POI
  // radius alone never fires for most destinations. Route-end arrival needs the
  // fix both near the end node AND progress inside the final ARRIVE_M of the path.
  // The POI radius counts only on the final approach (arrivedAt): the airstrip sits
  // 25 m off a through track, and driving past it to a stop must not "arrive".
  // Progress is anchored to the last known value (projectOnPathFrom), so a route
  // that passes its own end on the way out to a stop and back can't "arrive" on
  // the outbound pass (Fable review, MAJOR 1).
  useEffect(() => {
    if (!drivingNav.current || !activeRoute || detouring.current) return;
    const dest = POIS.find((p) => p.id === destPoiId);
    // GPS arrival only off a GATED fix: arrival tears down the route, the
    // destination and the stop list — terminal actions a poor fix must never
    // trigger (round-3 review, MAJOR: a 500 m fix near the POI "arrived" a
    // guest who was nowhere near it).
    const gpsPos = source === "gps" ? goodGpsPos() : null;
    const arrived =
      source === "sim"
        ? simPath.length >= 2 && simDist >= pathLength(simPath)
        : !!(gpsPos && dest && arrivedAt(gpsPos, poiWorld(dest), activeRoute.path,
            projectOnPathFrom(gpsPos, activeRoute.path, simDist).along));
    if (!arrived) return;
    drivingNav.current = false;
    setDriving(false);
    setActiveRoute(null);
    if (tourDriving.current) {
      // Arrived at a tour stop — park here and show its commentary.
      tourDriving.current = false;
      setTourAtStop(true);
      setDestPoiId(null);
      setPlaying(false);
      return;
    }
    if (dest) setToast(`Arrived at ${dest.name}`);
    setDestPoiId(null);
    setStops([]);
    setSimPath(patrolPath); // reset the demo patrol (harmless on GPS; ready if you switch back)
    setSimDist(0);
  }, [source, simDist, simPath, destPoiId, patrolPath, user, activeRoute]);

  // Apply simulated pose (unless the demo detour has deliberately taken the dot
  // off the rail so the live re-router can pick it up).
  useEffect(() => {
    if (source !== "sim" || simPath.length < 2 || detouring.current) return;
    const pose = poseAlong(simPath, simDist);
    setUser(pose.pos);
    setHeading(pose.heading);
  }, [source, simPath, simDist]);

  // Real-GPS navigation progress: how far along the active route the live device
  // position is, so the turn-by-turn banner + remaining distance track reality.
  // GATED (D115 review, MAJOR 3): a poor/unknown/stale fix must not advance,
  // regress or re-aim guidance — a guest missing a junction during a bad-GPS
  // spell would otherwise watch instructions drift while the position is
  // fiction. Guidance FREEZES instead, and the drive banner says so
  // (`guidancePaused` below).
  useEffect(() => {
    if (source !== "gps" || !driving || !activeRoute || !user) return;
    const pos = goodGpsPos();
    if (!pos) return;
    // Anchored to the previous progress — see projectOnPathFrom.
    setSimDist((prev) => projectOnPathFrom(pos, activeRoute.path, prev).along);
  }, [source, driving, activeRoute, user]);

  // ---- Live re-routing -----------------------------------------------------
  // While navigating, if the live position strays too far from the active route
  // (a real driver going off-track, or the demo "Detour"), recompute from where
  // we actually are. In a normal sim drive the dot rides the route, so the
  // deviation is ~0 and this never fires.
  const REROUTE_M = 60;
  useEffect(() => {
    if (!driving || !destPoiId || !activeRoute || !user) return;
    // Arrival (the effect above) runs first in the same commit and clears the
    // ref synchronously; without this, a POI-radius arrival >REROUTE_M off the
    // road (Choroa, 282 m) re-routes from this stale closure and undoes it.
    if (!drivingNav.current) return;
    if (pointToPathMeters(user, activeRoute.path) <= REROUTE_M) return;
    if (Date.now() - lastReroute.current < 2500) return;
    const dest = POIS.find((p) => p.id === destPoiId);
    if (!dest) return;
    // Gated origin (D115): never re-route off a poor/unknown/stale fix or an
    // ambiguous wrong-edge snap — acting on a bad fix is how a guest gets
    // re-routed onto a road they're not on. Keep the current route and let
    // the next good fix re-trigger (deviation persists, throttle allows a
    // retry every 2.5 s). Classic sat-nav behaviour: ignore bad fixes; the
    // drive banner shows "guidance paused" meanwhile.
    const rf = routingFix();
    lastReroute.current = Date.now();
    if (!rf) return;
    const res = resolveOrigin(network, rf.pos, rf.fix, dest.nodeId);
    if (!res.ok) return;
    // Route FROM the snap (approach leg included) and THROUGH any remaining
    // stops — the old re-route went start-node→final-destination, silently
    // abandoning the stop list the panel still displayed (D115 review,
    // BLOCKER + MAJOR 5).
    const r = stops.length
      ? multiStopFrom(res.snap, [...stops, destPoiId])
      : network.routeFrom(res.snap, dest.nodeId);
    detouring.current = false;
    if (!r || r.path.length < 2) { setPlaying(true); return; }
    setActiveRoute(r);
    setSimPath(r.path);
    setSimDist(0);
    setPlaying(true);
    setToast("Off route — recalculating…");
  }, [user, driving, destPoiId, activeRoute, network, source, stops]);

  // ---- Device GPS ----------------------------------------------------------
  // Held until the welcome is dismissed so the browser's permission prompt is a
  // direct consequence of the guest's tap (primed = far better grant rates).
  useEffect(() => {
    if (source !== "gps" || showWelcome) return;
    if (!("geolocation" in navigator)) {
      setGpsError({
        title: "This phone can't show your location",
        detail: "Your device or browser doesn't support GPS on the web — you can still explore the map freely.",
      });
      return;
    }
    setGpsError(null);
    const id = navigator.geolocation.watchPosition(
      (p) => {
        setGpsError(null);
        // Number.isFinite, not typeof: NaN is typeof "number" but would fail
        // OPEN through the accuracy gate (NaN > 50 and NaN == null are both
        // false). Malformed/emulated providers → null → gate fails closed
        // (gpt-5.6-sol round 4). Negative accuracy is equally malformed.
        const fixAcc =
          Number.isFinite(p.coords.accuracy) && p.coords.accuracy >= 0 ? p.coords.accuracy : null;
        const pos = { lat: p.coords.latitude, lng: p.coords.longitude };
        fixRef.current = { pos, accuracy: fixAcc, at: Date.now() };
        // Re-arm the staleness deadline: if no further callback (success OR
        // error) lands within FIX_FRESH_MS — some platforms simply go silent
        // in a tunnel — expire the rendered state to match what routingFix()
        // already refuses: accuracy becomes unknown, the status line/paused
        // strip appear, and the popup memo drops its routed number.
        if (fixStaleTimer.current != null) clearTimeout(fixStaleTimer.current);
        fixStaleTimer.current = window.setTimeout(() => {
          fixRef.current = null;
          setAccuracy(null);
        }, FIX_FRESH_MS);
        setAccuracy(fixAcc);
        setUser(pos);
        if (p.coords.heading != null && !Number.isNaN(p.coords.heading)) {
          setHeading(p.coords.heading);
        }
      },
      (err) => {
        // A GPS error means the last snapshot no longer describes the present:
        // drop it so routing refuses (poor-fix) instead of trusting a 10 m
        // accuracy from before a signal loss while the vehicle kept moving
        // (D115 review, MAJOR 4). The map dot keeps the last position for
        // display; routing does not. Accuracy state is nulled too so the
        // status line and the popup's memo react (unknown = poor).
        if (fixStaleTimer.current != null) clearTimeout(fixStaleTimer.current);
        fixStaleTimer.current = null;
        fixRef.current = null;
        setAccuracy(null);
        setGpsError(friendlyGpsError(err));
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 },
    );
    return () => {
      navigator.geolocation.clearWatch(id);
      // No active watch = no known fix. Leaving a stale "good" snapshot
      // behind would let the routing gate pass on old information if GPS is
      // re-entered later.
      if (fixStaleTimer.current != null) clearTimeout(fixStaleTimer.current);
      fixStaleTimer.current = null;
      fixRef.current = null;
      setAccuracy(null);
    };
  }, [source, showWelcome]);

  // The ONE way a routing consumer obtains a position+fix pair. Guarantees the
  // position and the accuracy judging it come from the SAME geolocation
  // callback, and that a snapshot older than FIX_FRESH_MS (or invalidated by a
  // GPS error) is treated as accuracy-unknown — which the navOrigin gate
  // refuses. Sim positions are exact by construction.
  function routingFix(): { pos: LatLng; fix: Fix } | null {
    if (source === "sim") {
      const pos = userRef.current;
      return pos ? { pos, fix: { source: "sim", accuracy: null } } : null;
    }
    const snap = fixRef.current;
    if (snap && Date.now() - snap.at <= FIX_FRESH_MS) {
      return { pos: snap.pos, fix: { source: "gps", accuracy: snap.accuracy } };
    }
    // Stale/errored/none: keep the last-known position only so refusal
    // messages can reference it; the null accuracy guarantees refusal.
    const pos = userRef.current;
    return pos ? { pos, fix: { source: "gps", accuracy: null } } : null;
  }

  // The live GPS position when — and only when — the atomic fix passes the
  // same accuracy gate navOrigin enforces; null otherwise. The SOLE basis for
  // starting, advancing or ENDING guidance on real GPS: raw `user` here let a
  // 500 m-accuracy fix that jumped near the destination initialise drive
  // progress mid-route, or instantly "arrive" and tear the whole drive down
  // (round-3 review, MAJOR — original finding 3 re-rejected).
  function goodGpsPos(): LatLng | null {
    const rf = routingFix();
    if (!rf || rf.fix.source !== "gps") return null;
    return rf.fix.accuracy != null && rf.fix.accuracy <= GOOD_FIX_M ? rf.pos : null;
  }

  // Notify once when a live guest crosses the reserve boundary (either way). The
  // buffered test keeps a guest at a gate — which sits on the fence — "inside",
  // and only a sustained crossing past the grace band flips the state, so GPS
  // jitter at the edge doesn't flap the alert. Sim/demo drives never trigger it.
  useEffect(() => {
    if (source !== "gps" || showWelcome || !user) {
      wasInReserve.current = null;
      return;
    }
    const inside = insideReserveBuffered(user);
    const prev = wasInReserve.current;
    wasInReserve.current = inside;
    if (prev === true && !inside) setReserveAlert("You're leaving Solio Game Reserve");
    else if (prev === false && inside) setReserveAlert("Welcome back to Solio Game Reserve");
  }, [user, source, showWelcome]);

  // The boundary notice persists (it's a standing safety state) until the guest
  // dismisses it or a new crossing replaces it — no auto-timeout.

  const openPoi = openPoiId ? PLACES.find((p) => p.id === openPoiId) ?? null : null;
  // Navigation knows POIS only; the other numbered places (a bridge, a plain) show their name and distance.
  const openNav = navOn && !!openPoi && POIS.includes(openPoi);

  // Approximate drive distance for the open popup — a read-only A* query over
  // the same road graph navigation uses, with nav itself still OFF
  // (NAV_ENABLED gates all guidance UI; this shows a number, it never routes a
  // guest anywhere). "Approx" is load-bearing: the graph still carries cut
  // river crossings awaiting Callan's GIS (D91/D92), so some pairs read up to
  // ~1.6 km long. Computed only while a popup is open: the first call pays the
  // lazy graph build (user-initiated, one time), and startup stays as cheap as
  // before. Off/far from the road network (>2 km) falls back to the direct
  // readout.
  const openPoiDriveM = useMemo(() => {
    if (!openPoi || !user || !openPoi.nodeId) return null;
    try {
      // All four safety rules (accuracy gate · edge projection · plausible-
      // candidate set · blocker clearance) live in lib/navOrigin — the SAME
      // implementation navigation uses (D115), so the popup and nav can never
      // drift apart again. History of why each rule exists is documented
      // there (D105–D108: three adversarial review rounds on this one number).
      // Any failure → null → the labelled direct readout. Only the DISPLAY
      // policy stays here. routingFix() supplies the position+accuracy as one
      // atomic, freshness-bounded snapshot (a GPS error/outage nulls the
      // accuracy state, which re-runs this memo and drops the routed number).
      const rf = routingFix();
      if (!rf) return null;
      const g = gatedOriginCandidates(network, rf.pos, rf.fix, openPoi.nodeId);
      if (!g.ok) return null;
      let minTotal = Infinity;
      let maxTotal = -Infinity;
      for (const c of g.perEdge) {
        minTotal = Math.min(minTotal, c.totalM);
        maxTotal = Math.max(maxTotal, c.totalM);
      }
      // Candidates disagreeing by more than the band = we don't know which
      // road the guest is on — direct readout, never a number that could be
      // kilometres short (gpt-5.6-sol round 2).
      if (maxTotal - minTotal > ROUTE_AGREE_M) return null;
      // Within the agreement band any candidate is ≤ROUTE_AGREE_M from the
      // truth, so the SAFETY bound is identical whichever we show. Long
      // drives show the LONGEST (overstating is the safe direction); short
      // drives show the SHORTEST — at walking distance the max reads absurd
      // ("550 m" while parked AT the lodge, gpt-5.6-sol round 3) and the
      // residual error is bounded by the band the guest can already see
      // across.
      const SHORT_DRIVE_M = 600;
      return maxTotal <= SHORT_DRIVE_M ? minTotal : maxTotal;
    } catch {
      return null;
    }
  }, [openPoi, user, network, source, accuracy]);

  // In full-screen map mode the place popup and the toast both sit at the bottom
  // of the screen, so a toast would land on top of the popup's buttons. Measure
  // the open popup and lift the toast(s) to sit clear above it. (In windowed mode
  // the panel separates them, so no lift is needed.)
  const poiPopRef = useRef<HTMLDivElement | null>(null);
  const [popH, setPopH] = useState(0);
  useLayoutEffect(() => {
    setPopH(openPoiId && poiPopRef.current ? poiPopRef.current.offsetHeight : 0);
  }, [openPoiId, Boolean(user), destPoiId, stops]);
  const toastLift = mapFull && popH ? popH + 24 : 0;

  const destPoi = destPoiId ? POIS.find((p) => p.id === destPoiId) ?? null : null;

  // Compute the route choices when a destination is picked (before driving).
  // Uses the position at selection time (userRef) so the options don't churn as
  // the demo dot keeps moving.
  useEffect(() => {
    if (!destPoiId || driving) { setRouteOptions([]); return; }
    const dest = POIS.find((p) => p.id === destPoiId);
    const from = userRef.current;
    if (!dest || !from) return;
    // Gated origin (D115): the start snap goes through the same accuracy /
    // edge-projection / ambiguity / blocker rules as the popup's drive
    // distance — previewing a route from the wrong road is the same defect
    // as displaying the wrong number, with turn-by-turn consequences.
    // routingFix (refs, not state) so this effect doesn't re-run per GPS
    // tick; on refusal the destination is cleared, so the guest simply taps
    // again once their fix settles.
    const rf = routingFix();
    if (!rf) return;
    const res = resolveOrigin(network, rf.pos, rf.fix, dest.nodeId);
    if (!res.ok) {
      const near = distanceMeters(rf.pos, poiWorld(dest)) < 250;
      setToast(near && (res.reason === "off-network" || res.reason === "no-route")
        ? `You're already at ${dest.name}`
        : originFailureMessage(res.reason, dest.name));
      setDestPoiId(null);
      setStops([]);
      setRouteOptions([]);
      return;
    }
    // With stops, offer the single via-route; without, offer alternatives.
    // Both are built FROM the snap: the approach leg is part of every option's
    // geometry, steps and total (D115 review, BLOCKER — routes previously
    // began at a node up to 1.6 km from the guest and understated by that
    // much).
    const opts = stops.length
      ? [multiStopFrom(res.snap, [...stops, destPoiId])].filter((r): r is Route => !!r)
      : network.alternativesFrom(res.snap, dest.nodeId, 3);
    if (!opts.length || opts[0].path.length < 2) {
      // No route can also mean the POI isn't bound to a road (no road
      // within reach of it) — don't tell a guest 10 km away they've
      // "arrived"; be honest about the missing road instead.
      const near = distanceMeters(from, poiWorld(dest)) < 250;
      setToast(near ? `You're already at ${dest.name}` : `No drivable route to ${dest.name} yet`);
      setDestPoiId(null);
      setStops([]);
      setRouteOptions([]);
      return;
    }
    setRouteOptions(opts);
    setSelectedRouteIdx(0);
  }, [destPoiId, driving, network, stops, source]);

  // The picked preview route, and the non-selected alternatives (drawn dimmed).
  const routePreview: Route | null = useMemo(
    () => routeOptions[selectedRouteIdx] ?? null,
    [routeOptions, selectedRouteIdx],
  );
  const altRoutePaths = useMemo<LatLng[][]>(
    () => (driving ? [] : routeOptions.filter((_, i) => i !== selectedRouteIdx).map((r) => r.path)),
    [driving, routeOptions, selectedRouteIdx],
  );

  // The route drawn on the map: the live one being driven, else the preview.
  const displayRoute = driving ? activeRoute : routePreview;

  // Live turn-by-turn driven by progress (simDist) along the active route.
  const banner = useMemo(() => {
    if (!destPoi) return null;
    if (driving && activeRoute && activeRoute.steps.length > 0) {
      // Distance along the route at which each step's maneuver occurs.
      let acc = 0;
      const offsets = activeRoute.steps.map((s) => { const o = acc; acc += s.distanceM; return o; });
      let idx = activeRoute.steps.findIndex((_, k) => offsets[k] > simDist + 10);
      if (idx === -1) idx = activeRoute.steps.length - 1; // arrival
      const step = activeRoute.steps[idx];
      const line = step.maneuver === "arrive"
        ? `Arrive at ${destPoi.name}`
        : step.maneuver === "stop"
        ? `Stop at ${step.road}`
        : stepInstruction(step.maneuver, step.road);
      return {
        mode: "driving" as const,
        icon: maneuverIcon(step.maneuver),
        line,
        distToNext: Math.max(0, offsets[idx] - simDist),
        remaining: Math.max(0, activeRoute.totalM - simDist),
      };
    }
    if (routePreview) {
      const first = routePreview.steps.find((s, i) => i > 0 && s.maneuver !== "depart") ?? routePreview.steps[0];
      let remaining = routePreview.totalM;
      if (user) {
        if (routePreview.path.length === 0) remaining = distanceMeters(user, poiWorld(destPoi));
        else remaining += distanceMeters(user, routePreview.path[0])
          + distanceMeters(routePreview.path[routePreview.path.length - 1], poiWorld(destPoi));
      }
      return {
        mode: "preview" as const,
        icon: maneuverIcon(first?.maneuver),
        line: first ? stepInstruction(first.maneuver, first.road) : "Start drive",
        distToNext: null as number | null,
        remaining,
      };
    }
    return null;
  }, [destPoi, driving, activeRoute, simDist, routePreview, user]);

  // When using real GPS away from Solio, the user falls outside the map.
  const userOutside = source === "gps" && user != null && !georef.contains(user, MAP_MARGIN);
  // Guest GPS onboarding states (display only — never change how position is used).
  const liveGps = source === "gps" && !showWelcome;
  const waitingForFix = liveGps && !gpsError && user == null;
  // "Not proven good": UNKNOWN accuracy counts as poor — previously a null
  // accuracy with a live position showed no status at all while routing
  // correctly refused it, leaving the guest with silence (D115 review,
  // MAJOR 3).
  const poorAccuracy = liveGps && user != null && !(accuracy != null && accuracy <= GOOD_FIX_M);
  // Guidance freeze indicator: driving on real GPS but the fix isn't good
  // enough to advance guidance or re-route. The banner says so rather than
  // letting instructions sit silently stale.
  const guidancePaused = driving && liveGps && poorAccuracy;

  function navigateTo(p: Poi) {
    if (!navOn) return; // navigation held for Phase 1 — reserve.ts NAV_ENABLED + runtime navAuth
    setDestPoiId(p.id);
    setSelectedPoiId(p.id);
    setTab("explore");
    setFollow(true);
    setSelectedRouteIdx(0);
    // Preview the route(s) first; hold the demo dot still while you choose, then
    // ▶ Drive sets off. (The preview effect computes the options.)
    if (source === "sim") setPlaying(false);
  }

  // Route through an ordered list of POIs (waypoints then destination), joining
  // the per-leg routes into one drive with a "Stop at …" step at each waypoint.
  // Multi-stop route from a GATED origin snap: the first leg is built with
  // routeFrom (approach included), the rest are node-to-node POI legs.
  function multiStopFrom(snap: RoadSnap, poiIds: string[]): Route | null {
    const wps = poiIds.map((id) => POIS.find((p) => p.id === id)).filter((p): p is Poi => !!p);
    if (!wps.length) return null;
    const legs: Route[] = [];
    const first = network.routeFrom(snap, wps[0].nodeId);
    if (!first || first.path.length < 2) return null;
    legs.push(first);
    for (let i = 0; i < wps.length - 1; i++) {
      const leg = network.route(wps[i].nodeId, wps[i + 1].nodeId);
      if (!leg || leg.path.length < 2) return null;
      legs.push(leg);
    }
    const path = [...legs[0].path];
    const nodeIds = [...legs[0].nodeIds];
    const steps: RouteStep[] = [];
    legs.forEach((leg, i) => {
      if (i > 0) { path.push(...leg.path.slice(1)); nodeIds.push(...leg.nodeIds.slice(1)); }
      if (i === legs.length - 1) {
        steps.push(...leg.steps);
      } else {
        steps.push(...leg.steps.slice(0, -1)); // drop this leg's "arrive"
        const at = leg.path[leg.path.length - 1];
        steps.push({ maneuver: "stop", road: wps[i].name, roadClass: "graded", distanceM: 0, at });
      }
    });
    return { nodeIds, path, steps, totalM: legs.reduce((s, l) => s + l.totalM, 0) };
  }

  // Apply a new stop order. Recomputes the live route from the current position
  // when already driving; otherwise the preview effect rebuilds from `stops`.
  // Returns whether the change was APPLIED: while driving, the stop list only
  // changes together with the active route — a displayed list the route
  // ignores is a lie (D115 review, MAJOR 5).
  function replan(next: string[]): boolean {
    if (!driving) {
      setStops(next); // preview effect rebuilds (itself gated)
      return true;
    }
    if (!user || !destPoiId) return false;
    // Gated origin (D115): same rules as every other routing start. On
    // refusal keep BOTH the current route and the current stop list.
    const destPoi = POIS.find((p) => p.id === destPoiId);
    if (!destPoi) return false;
    const rf = routingFix();
    const res = rf ? resolveOrigin(network, rf.pos, rf.fix, destPoi.nodeId) : null;
    if (!rf || !res || !res.ok) {
      setToast("Can't change stops right now — waiting for a good GPS fix");
      return false;
    }
    const r = multiStopFrom(res.snap, [...next, destPoiId]);
    if (!r || r.path.length < 2) {
      setToast("No drivable route via those stops");
      return false;
    }
    setStops(next);
    setActiveRoute(r);
    setSimPath(r.path);
    setSimDist(source === "gps" ? projectOnPathFrom(rf.pos, r.path, 0).along : 0);
    if (source === "sim") setPlaying(true);
    return true;
  }
  function addStop(id: string) {
    if (!destPoiId || id === destPoiId || stops.includes(id)) return;
    // Only claim success when the change actually took — the old code toasted
    // "Stop added" over replan's refusal (D115 review, MAJOR 5).
    if (replan([...stops, id])) {
      setToast(`Stop added · ${POIS.find((p) => p.id === id)?.name ?? ""}`);
    }
  }
  function removeStop(id: string) {
    replan(stops.filter((s) => s !== id));
  }
  function moveStop(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= stops.length) return;
    const next = [...stops];
    [next[i], next[j]] = [next[j], next[i]];
    replan(next);
  }

  // Replace the whole drive with a fresh destination (clearing any stops).
  function startNewDrive(p: Poi) {
    drivingNav.current = false;
    setDriving(false);
    setActiveRoute(null);
    setStops([]);
    navigateTo(p);
  }
  function simulateDetour() {
    // Demo: shove the dot ~130 m off the road so the live re-router kicks in.
    if (!driving || source !== "sim" || !activeRoute || !user) return;
    const side = ((heading ?? 0) + 90) % 360;
    detouring.current = true;
    setPlaying(false);
    setHeading(side);
    setUser(destinationPoint(user, 130, side));
  }
  function driveRoute() {
    const r = routePreview;
    if (!r || r.path.length < 2) {
      if (destPoi) {
        const near = !!user && distanceMeters(user, poiWorld(destPoi)) < 250;
        setToast(near ? `You're already at ${destPoi.name}` : `No drivable route to ${destPoi.name} yet`);
      }
      setDestPoiId(null);
      return;
    }
    // A route shorter than the arrival radius would "arrive" on the first fix
    // and tear straight down — say so instead of starting a drive.
    if (destPoi && pathLength(r.path) < ARRIVE_M) {
      setToast(`You're already at ${destPoi.name}`);
      setDestPoiId(null);
      return;
    }
    drivingNav.current = true;
    setDriving(true);
    setActiveRoute(r);
    setSimPath(r.path);
    setFollow(true);
    if (source === "gps") {
      // Navigate with the real device position — progress + arrival come from GPS.
      // Initial progress only from a GATED fix: projecting a poor fix onto the
      // route could start guidance from a fictional position (round-3 review,
      // MAJOR). On a poor fix, start at the route's origin — the route itself
      // begins at the guest's last gated snap — and the gated progress effect
      // takes over on the next good fix (banner shows "guidance paused" until).
      const pos = goodGpsPos();
      setSimDist(pos ? projectOnPathFrom(pos, r.path, 0).along : 0);
    } else {
      setSimDist(0);
      setPlaying(true);
    }
  }
  function stopNav() {
    if (tour) { endTour(); return; }
    setDestPoiId(null);
    setStops([]);
    drivingNav.current = false;
    setDriving(false);
    setActiveRoute(null);
    setSimPath(patrolPath);
  }

  // ---- Self-guided tours ---------------------------------------------------
  const currentStop = tour ? tour.stops[tourStop] ?? null : null;

  function driveToStop(t: Tour, idx: number) {
    if (!navOn) return; // tours drive the nav/sim engine — held with navigation
    const stop = t.stops[idx];
    const poi = stop && POIS.find((p) => p.id === stop.poiId);
    if (!poi || !user) return;
    setTourStop(idx);
    setTourAtStop(false);
    setSelectedPoiId(poi.id);
    setOpenPoiId(null);
    setFollow(true);
    // Gated origin (D115): tour legs route from the live position too.
    const rf = routingFix();
    if (!rf) { setToast("Waiting for your location…"); return; }
    const res = resolveOrigin(network, rf.pos, rf.fix, poi.nodeId);
    if (!res.ok && res.reason !== "off-network" && res.reason !== "no-route") {
      // Fix-quality problems: wait, don't guess. (Sim tours are exact and
      // never land here.)
      setToast(originFailureMessage(res.reason, poi.name));
      return;
    }
    const r = res.ok ? network.routeFrom(res.snap, poi.nodeId) : null;
    if (r && r.path.length >= 2 && pathLength(r.path) < ARRIVE_M) {
      // Already at this stop (route shorter than the arrival radius).
      setTourAtStop(true);
      return;
    }
    if (!r || r.path.length < 2) {
      if (distanceMeters(rf.pos, poiWorld(poi)) > 250) {
        // Unroutable stop (POI not bound to a road) — say so, don't fake arrival.
        setToast(`No drivable route to ${poi.name} yet`);
        return;
      }
      // Already at this stop — go straight to the commentary.
      setTourAtStop(true);
      return;
    }
    setDestPoiId(poi.id);
    drivingNav.current = true;
    tourDriving.current = true;
    setDriving(true);
    setActiveRoute(r);
    setSimPath(r.path);
    // A REAL guest drives tour legs with their real GPS — the old code forced
    // setSource("sim") and auto-drove the dot along the route, i.e. simulated
    // movement reachable outside the demo gate (D115 review, MAJOR 6). Sim
    // stays sim (demo behaviour unchanged); GPS guests get live guidance,
    // progress and re-routing exactly like a normal drive.
    if (source === "gps") {
      setSimDist(projectOnPathFrom(rf.pos, r.path, 0).along);
    } else {
      setSimDist(0);
      setPlaying(true);
    }
  }
  function nextTourStop() {
    if (!tour) return;
    const next = tourStop + 1;
    if (next < tour.stops.length) {
      driveToStop(tour, next);
    } else {
      const name = tour.name;
      endTour();
      setToast(`Tour complete · ${name}`);
    }
  }
  function endTour() {
    setTour(null);
    setTourAtStop(false);
    tourDriving.current = false;
    drivingNav.current = false;
    setDriving(false);
    setActiveRoute(null);
    setDestPoiId(null);
    setSimPath(patrolPath);
    setSimDist(0);
    setPlaying(true);
  }

  return (
    <div className="stage">
      <aside className="pitch">
        <img className="pitch-logo" src={coverLogo} alt="Solio Game Reserve" />
        <div className="pitch-eyebrow">Solio Game Reserve · Guest Companion</div>
        <h1 className="pitch-title">Find your way<br />through the wild.</h1>
        <p className="pitch-lead">
          A companion app for Solio Game Reserve — guests see themselves on the
          reserve's own map and navigate the tracks. Built to put conservation
          in every visitor's pocket.
        </p>
        <ul className="pitch-points">
          <li><span>◎</span><div><b>You-are-here</b><br />on Solio's own map, even offline.</div></li>
          <li><span>↱</span><div><b>Guided navigation</b><br />turn-by-turn along the reserve roads.</div></li>
        </ul>
        <div className="pitch-foot">Solio Game Reserve · the reserve's own map, in your pocket</div>
      </aside>

      <div className="device">
        <div className="app">
          {/* Loading gate: held until the map is interactive. Shows the offline save's progress meanwhile. */}
          <div className={`app-splash${revealed ? " done" : ""}`} aria-hidden={revealed}>
            <img className="splash-logo" src={coverLogo} alt="" />
            <div className="splash-title">Solio Game Reserve</div>
            {precache.state === "saving" || justSaved ? (
              <>
                <div className="splash-dl">
                  <div className="splash-dl-row">
                    <span>{justSaved ? "Map saved" : "Saving the map for offline use"}</span>
                    <span className="splash-dl-pct">
                      {justSaved ? "✓" : `${Math.round(precache.pct * 100)}%`}
                    </span>
                  </div>
                  <div className="map-dl-track">
                    <div
                      className={`map-dl-fill${justSaved ? " done" : ""}`}
                      style={{ width: `${justSaved ? 100 : Math.round(precache.pct * 100)}%` }}
                    />
                  </div>
                </div>
                <div className="splash-note">
                  {justSaved ? "Ready to explore, even with no signal." : "So the reserve works with no phone signal."}
                </div>
                {mapLoaded && !justSaved && (
                  <button className="splash-skip" onClick={() => setRevealed(true)}>
                    Continue without waiting
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="splash-spinner" />
                <div className="splash-note">Preparing the reserve map…</div>
              </>
            )}
          </div>

          {showGuard && <InAppGuard info={inAppInfo} onDismiss={() => setGuardDismissed(true)} />}

          {showA2HS && (
            <A2HSHint
              platform={inAppInfo.platform}
              installEvt={installEvt}
              onInstalled={() => setInstallEvt(null)}
              onDismiss={dismissA2HS}
            />
          )}

          {showWelcome && (
            <Welcome
              isDemo={IS_DEMO}
              onStart={() => setShowWelcome(false)}
              saveState={precache.state}
              savePct={precache.pct}
              online={online}
              durable={storageDurable}
            />
          )}

          <header className="topbar">
            <div className="brand">
              <img className="brand-mark" src={coverLogo} alt="Solio Game Reserve" />
              <div>
                <div className="brand-name">SOLIO</div>
                <div className="brand-sub">Game Reserve · Companion</div>
              </div>
            </div>
            <div className="topbar-actions">
              <span
                className={`status-chip ${
                  precache.state === "saved" ? "" : !online ? "warn" : "off"
                }`}
              >
                <i className="status-dot" />
                {precache.state === "saved"
                  ? storageDurable ? "Map saved · works offline" : "Map saved · works offline for now"
                  : precache.state === "saving"
                  ? `Saving map… ${Math.round(precache.pct * 100)}%`
                  : precache.state === "checking"
                  ? "Checking saved map…"
                  : online
                  ? "Map not saved yet"
                  : "Map not saved · offline"}
              </span>
            </div>
          </header>

          {/* The bird list needs no map, so its list takes the whole screen. */}
          <main className={`layout${mapFull ? " map-full" : tab === "birds" ? " list-full" : ""}`}>
            <section className="map-pane">
          <ReserveMap
            user={user}
            heading={heading}
            route={displayRoute}
            altRoutes={altRoutePaths}
            selectedPoiId={selectedPoiId}
            follow={follow}
            onSelectPoi={(p) => { setSelectedPoiId(p.id); setOpenPoiId(p.id); }}
            onUserPan={() => setFollow(false)}
            onLoaded={() => setMapLoaded(true)}
          />

          {/* Danger case: offline with the map not fully saved. This is the exact
              trap — a guest who left before the save finished, now in a dead zone.
              Say so plainly rather than letting the map look complete. */}
          {!online && precache.state !== "saved" && (
            <div className="offline-warn" role="alert">
              <b>⚠ Map not fully saved</b>
              <span>
                You're offline, so parts of the reserve may not load here. Reconnect to
                WiFi or mobile data and wait for “Map saved” before heading out.
              </span>
            </div>
          )}

          {/* Offline map download progress — visible on first load while the
              whole tile pyramid is pulled into the cache, so guests can see the
              reserve is saving for offline use before they drive out of signal. */}
          {(precache.state === "saving" || justSaved) && (
            <div className="map-dl" role="status" aria-live="polite">
              <div className="map-dl-row">
                <span className="map-dl-label">
                  {justSaved ? "Map saved · works offline" : "Downloading map for offline use"}
                </span>
                <span className="map-dl-pct">
                  {justSaved ? "✓" : `${Math.round(precache.pct * 100)}%`}
                </span>
              </div>
              <div className="map-dl-track">
                <div
                  className={`map-dl-fill${justSaved ? " done" : ""}`}
                  style={{ width: `${justSaved ? 100 : Math.round(precache.pct * 100)}%` }}
                />
              </div>
            </div>
          )}

          {/* Live navigation banner */}
          {navOn && destPoi && banner && (
            <div className="nav-banner">
              {/* Guidance freeze (D115): while the GPS fix is poor/unknown the
                  progress, next-turn and re-routing are all deliberately held —
                  say so, or the instructions just look silently stuck. */}
              {guidancePaused && (
                <div className="nav-paused" role="status">
                  ⏸ Guidance paused — improving your GPS fix. Instructions resume automatically.
                </div>
              )}
              <div className="nav-step">
                <div className="nav-maneuver">{banner.icon}</div>
                <div className="nav-text">
                  <div className="nav-instruction">
                    {banner.distToNext != null && banner.distToNext > 60 && (
                      <span className="nav-in">In {formatDistance(banner.distToNext)} · </span>
                    )}
                    {banner.line}
                  </div>
                  <div className="nav-meta">
                    To {destPoi.name} · {formatDistance(banner.remaining)} · ~{etaMinutes(banner.remaining)} min
                    {" · arrive "}{arrivalClock(etaMinutes(banner.remaining))}
                  </div>
                </div>
              </div>
              {/* Stops — reorder (◀ ▶) or remove (✕); re-plans the route. */}
              {stops.length > 0 && (
                <div className="nav-stops">
                  {stops.map((id, i) => (
                    <div className="stop-chip" key={id}>
                      <span className="stop-num">{i + 1}</span>
                      <span className="stop-name">{POIS.find((p) => p.id === id)?.name ?? id}</span>
                      <button className="stop-btn" disabled={i === 0} onClick={() => moveStop(i, -1)} aria-label="Move earlier">◀</button>
                      <button className="stop-btn" disabled={i === stops.length - 1} onClick={() => moveStop(i, 1)} aria-label="Move later">▶</button>
                      <button className="stop-btn" onClick={() => removeStop(id)} aria-label="Remove stop">✕</button>
                    </div>
                  ))}
                </div>
              )}
              {/* Route choices (before setting off) */}
              {!driving && routeOptions.length > 1 && (
                <div className="nav-routes">
                  {routeOptions.map((r, i) => (
                    <button
                      key={i}
                      className={`route-chip${i === selectedRouteIdx ? " sel" : ""}`}
                      onClick={() => setSelectedRouteIdx(i)}
                    >
                      <b>{i === 0 ? "Fastest" : `Alt ${i}`}</b>
                      <span>{formatDistance(r.totalM)} · ~{etaMinutes(r.totalM)} min</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="nav-actions">
                {!driving ? (
                  <button className="btn btn-accent" onClick={driveRoute}>▶ Drive</button>
                ) : source === "sim" ? (
                  <>
                    <button className="btn" onClick={() => setPlaying((p) => !p)}>{playing ? "❚❚" : "▶"}</button>
                    <button className="btn btn-ghost" onClick={simulateDetour} title="Demo: leave the road to see live re-routing">
                      Detour
                    </button>
                  </>
                ) : (
                  <button className="btn" onClick={() => setFollow(true)}>◎ Recenter</button>
                )}
                <button className="btn btn-ghost" onClick={stopNav}>End</button>
              </div>
            </div>
          )}

          {/* Outside-reserve notice (real GPS away from Solio) */}
          {userOutside && (
            <div className="outside-note">
              <b>You're outside Solio</b>
              {IS_DEMO ? (
                <>
                  <span>Switch to “Demo drive” to explore the reserve.</span>
                  <button className="btn btn-accent sm" onClick={() => setSource("sim")}>Demo drive</button>
                </>
              ) : (
                <span>Your dot will appear here when you arrive. Meanwhile, explore the map.</span>
              )}
            </div>
          )}

          {/* Floating map buttons */}
          <div className="map-floating">
            <button className="fab fab-light" onClick={() => setMapFull((f) => !f)} title={mapFull ? "Exit full map" : "Full-screen map"} aria-label="Toggle full-screen map">
              {mapFull ? (
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
                </svg>
              )}
            </button>
            {!follow && (
              <button className="fab" onClick={() => setFollow(true)} title="Recentre on me" aria-label="Recentre on me">
                <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <circle cx="12" cy="12" r="3.4" fill="currentColor" stroke="none" />
                  <circle cx="12" cy="12" r="7.5" />
                  <line x1="12" y1="1.5" x2="12" y2="4.5" />
                  <line x1="12" y1="19.5" x2="12" y2="22.5" />
                  <line x1="1.5" y1="12" x2="4.5" y2="12" />
                  <line x1="19.5" y1="12" x2="22.5" y2="12" />
                </svg>
              </button>
            )}
          </div>

          {/* Tour commentary at each stop */}
          {tour && tourAtStop && currentStop && (
            <div className="tour-card">
              <button className="pop-close" onClick={endTour} aria-label="End tour">×</button>
              <div className="tour-card-kicker">{tour.name} · Stop {tourStop + 1} of {tour.stops.length}</div>
              <div className="tour-card-title">{currentStop.title}</div>
              <div className="tour-card-note">{currentStop.commentary}</div>
              <div className="tour-card-actions">
                <button className="btn btn-ghost sm" onClick={endTour}>End tour</button>
                <button className="btn btn-accent sm" onClick={nextTourStop}>
                  {tourStop + 1 < tour.stops.length ? "Next stop →" : "Finish ✓"}
                </button>
              </div>
            </div>
          )}

          {/* Place info popup */}
          {openPoi && (
            <div className="poi-pop" ref={poiPopRef}>
              <button className="pop-close dark" onClick={() => setOpenPoiId(null)} aria-label="Close">×</button>
              <div className="poi-pop-title">{openPoi.name}</div>
              <div className="poi-pop-note">{openPoi.blurb}</div>
              {/* Distance is always shown; the navigate/drive actions are held for
                  Phase 1 (NAV_ENABLED + runtime navAuth) — see reserve.ts. */}
              {(user || openNav) && (
                <div className="poi-pop-actions">
                  {user && (
                    <span className="poi-pop-dist">
                      {openPoiDriveM != null
                        ? `Drive distance approx: ${formatDistance(openPoiDriveM)}`
                        : `${formatDistance(distanceMeters(user, poiWorld(openPoi)))} direct`}
                    </span>
                  )}
                  {openNav &&
                    (destPoiId && destPoiId !== openPoi.id && !stops.includes(openPoi.id) ? (
                      <>
                        <button
                          className="btn btn-ghost sm"
                          onClick={() => { const id = openPoi.id; setOpenPoiId(null); addStop(id); }}
                        >
                          Add as stop
                        </button>
                        <button
                          className="btn btn-accent sm"
                          onClick={() => { const p = openPoi; setOpenPoiId(null); startNewDrive(p); }}
                        >
                          Start new drive
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn btn-accent sm"
                        onClick={() => { const p = openPoi; setOpenPoiId(null); navigateTo(p); }}
                      >
                        Navigate here
                      </button>
                    ))}
                </div>
              )}
            </div>
          )}

        </section>

        <aside className="panel">
          <nav className="tabs">
            <button className={tab === "explore" ? "active" : ""} onClick={() => setTab("explore")}>Explore</button>
            <button className={tab === "birds" ? "active" : ""} onClick={() => setTab("birds")}>Birds</button>
            <button className={tab === "about" ? "active" : ""} onClick={() => setTab("about")}>About</button>
          </nav>

          {/* Location source + status (only where the live map matters) */}
          {tab === "explore" && (
            IS_DEMO ? (
              <div className="status-row">
                <div className="seg">
                  <button className={source === "sim" ? "on" : ""} onClick={() => setSource("sim")}>Demo drive</button>
                  <button
                    className={source === "gps" ? "on" : ""}
                    onClick={() => {
                      // Leaving sim: drop the simulated position/heading so the
                      // first REAL fix starts clean — otherwise the stale sim
                      // pose lingers on the dot and can fire a bogus
                      // boundary alert when the real fix lands elsewhere.
                      // Any ACTIVE sim drive/tour ends too: keeping a simulated
                      // route "active" against a real GPS position leaves stale
                      // guidance running until an off-route fix happens to
                      // replace it (D115 review, MAJOR 3).
                      if (driving || tour || destPoiId) {
                        drivingNav.current = false;
                        tourDriving.current = false;
                        setTour(null);
                        setTourAtStop(false);
                        setDriving(false);
                        setActiveRoute(null);
                        setDestPoiId(null);
                        setStops([]);
                        setPlaying(false);
                        setToast("Demo drive ended — switching to your GPS");
                      }
                      setSource("gps");
                      setUser(null);
                      setHeading(null);
                    }}
                  >Use my GPS</button>
                </div>
                {source === "sim" && (
                  <div className="seg small">
                    <button className={playing ? "on" : ""} onClick={() => setPlaying((p) => !p)}>{playing ? "Pause" : "Play"}</button>
                    <button className={speedMult === 3 ? "on" : ""} onClick={() => setSpeedMult((m) => (m === 1 ? 3 : 1))}>{speedMult}×</button>
                  </div>
                )}
              </div>
            ) : (
              // Guest mode: a quiet live-GPS status line, no controls.
              (waitingForFix || poorAccuracy) && (
                <div className="gps-status">
                  <i className="gps-status-dot" />
                  {waitingForFix ? "Getting a precise fix…" : "Improving your GPS accuracy…"}
                </div>
              )
            )
          )}
          {/* Not on the Birds tab: it needs no location, and the steps would push the list off the screen. */}
          {gpsError && tab !== "birds" && (
            <div className="gps-error">
              <div className="gps-error-title">⚠ {gpsError.title}</div>
              <div className="gps-error-detail">{gpsError.detail}</div>
              {gpsError.steps && (
                <ol className="gps-error-steps">
                  {gpsError.steps.map((s, i) => <li key={i}>{s}</li>)}
                </ol>
              )}
            </div>
          )}

          <div className="panel-body" ref={panelBodyRef}>
            {tab === "explore" && (
              <ExploreTab
                pois={POIS}
                user={user}
                navEnabled={navOn}
                selectedPoiId={selectedPoiId}
                onSelect={(p) => { setSelectedPoiId(p.id); setOpenPoiId(p.id); }}
                onNavigate={navigateTo}
              />
            )}
            {tab === "birds" && <BirdsTab online={online} save={birdSave} />}
            {tab === "about" && <AboutTab cpCount={4} />}
          </div>
        </aside>
          </main>

          {toast && (
            <div
              className="toast"
              style={toastLift ? { bottom: toastLift } : undefined}
              role="status"
              aria-live="polite"
            >
              ✓ {toast}
            </div>
          )}
          {reserveAlert && (
            <div
              className="toast toast-warn"
              style={toastLift ? { bottom: toastLift + 46 } : undefined}
              role="status"
              aria-live="polite"
            >
              <span>⚑ {reserveAlert}</span>
              <button className="toast-dismiss" onClick={() => setReserveAlert(null)} aria-label="Dismiss">✕</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- Welcome */

function Welcome(props: {
  isDemo: boolean;
  onStart: () => void;
  saveState: "idle" | "checking" | "saving" | "saved";
  savePct: number;
  online: boolean;
  durable: boolean;
}) {
  return (
    <div className="welcome">
      <div className="welcome-card">
        <img className="brand-mark big" src={coverLogo} alt="Solio Game Reserve" />
        <div className="welcome-kicker">Karibu · Welcome to</div>
        <div className="welcome-brand">SOLIO</div>
        <div className="welcome-tag">The Heart of Conservation in Kenya</div>
        <p className="welcome-lead">
          Your companion for the reserve. See where you are on our map, find your
          way along the tracks, and discover the wildlife around you.
        </p>

        {/* Plain-English safety notes — pending Callan's confirmation of wording. */}
        <ul className="welcome-rules">
          <li>Stay in your vehicle and keep to the tracks — no off-road driving.</li>
          <li>Keep your distance from wildlife and drive slowly.</li>
          <li>Reserve gate hours are 6:30 am – 5:00 pm.</li>
          <li>Your location stays on your phone — nothing is sent anywhere.</li>
        </ul>

        {/* Offline-save status, shown here (before "Show me on the map") so a
            returning guest sees the map is ready — and the no-signal warning is
            hidden once it's saved, since it no longer applies. */}
        {props.saveState === "saved" ? (
          <>
            <div className="welcome-save-ok">✓ Map saved — works offline</div>
            {/* Honest durability note: without persistent storage (or a Home
                Screen install) the phone may clear the saved map over time. */}
            {!props.durable && (
              <p className="welcome-save-tip">
                Phones can clear saved data over time — add this page to your Home
                Screen to keep the map saved.
              </p>
            )}
          </>
        ) : props.saveState === "saving" ? (
          <div className="welcome-save-note">
            <div className="welcome-save-row">
              <span>Saving the map for offline use…</span>
              <b>{Math.round(props.savePct * 100)}%</b>
            </div>
            <div className="map-dl-track">
              <div className="map-dl-fill" style={{ width: `${Math.round(props.savePct * 100)}%` }} />
            </div>
            <span className="welcome-save-sub">
              The reserve has little or no signal — keep this open until it finishes.
            </span>
          </div>
        ) : props.saveState === "checking" ? (
          // Honest interim: the saved map is being re-verified (normally
          // milliseconds). Neither claim "saved" nor warn "not saved" yet.
          <p className="welcome-save-note">Checking your saved map…</p>
        ) : props.online ? (
          <p className="welcome-save-note">
            The reserve has little or no phone signal. Keep this open on WiFi until it
            says <b>“Map saved”</b> so the whole map works offline once you're inside.
          </p>
        ) : (
          <p className="welcome-save-note warn">
            You're offline and the map isn't saved yet. Connect to WiFi and wait for
            <b> “Map saved”</b> before heading into the reserve.
          </p>
        )}

        {/* Location primer — the button tap is what triggers the permission prompt. */}
        {!props.isDemo && (
          <p className="welcome-primer">
            To show you on the map, your phone will ask to share your location.
            It stays on your device.
          </p>
        )}

        <button className="btn btn-accent block" onClick={props.onStart}>
          {props.isDemo ? "Explore the demo →" : "Show me on the map →"}
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------- In-app browser guard */

function InAppGuard(props: { info: InAppInfo; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const href = typeof window === "undefined" ? "" : window.location.href;

  function openInBrowser() {
    if (props.info.platform === "android") {
      // Well-supported by Android in-app browsers — opens the default browser.
      const u = new URL(href);
      window.location.href = `intent://${u.host}${u.pathname}${u.search}${u.hash}#Intent;scheme=https;end`;
    } else {
      // iOS has no reliable programmatic escape; x-safari- works in some apps and
      // is patched in others — attempt it, the instruction text is the real path.
      window.location.href = `x-safari-${href}`;
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      /* clipboard blocked — the on-screen link + instructions still work */
    }
  }

  return (
    <div className="guard">
      <div className="guard-card">
        <div className="guard-title">Open in your browser for the offline map</div>
        <p className="guard-lead">
          You've opened this inside another app. To save the reserve map so it works
          with no phone signal, open it in your normal browser.
        </p>
        {props.info.platform === "ios" && (
          <p className="guard-steps">
            Tap the <b>•••</b> menu (usually top-right), then choose{" "}
            <b>“Open in Safari”</b> or <b>“Open in external browser”</b>.
          </p>
        )}
        <div className="guard-actions">
          <button className="btn btn-accent sm" onClick={openInBrowser}>Open in browser</button>
          <button className="btn btn-ghost-dark sm" onClick={copyLink}>
            {copied ? "Link copied ✓" : "Copy link"}
          </button>
        </div>
        <button className="guard-dismiss" onClick={props.onDismiss}>Continue here anyway</button>
      </div>
    </div>
  );
}

/* ----------------------------------------------------- Add to Home Screen */

function A2HSHint(props: {
  platform: InAppInfo["platform"];
  installEvt: BeforeInstallPromptEvent | null;
  onInstalled: () => void;
  onDismiss: () => void;
}) {
  async function install() {
    if (!props.installEvt) return;
    try { await props.installEvt.prompt(); } catch { /* dismissed */ }
    props.onInstalled();
  }
  const canPrompt = !!props.installEvt; // Android/Chrome
  return (
    <div className="a2hs">
      <button className="a2hs-close" onClick={props.onDismiss} aria-label="Dismiss">×</button>
      <div className="a2hs-body">
        <img className="a2hs-mark" src={coverLogo} alt="" />
        <div>
          <div className="a2hs-title">Add Solio to your Home Screen</div>
          {canPrompt ? (
            <div className="a2hs-note">Install the map for one-tap access — and it stays saved for offline use.</div>
          ) : props.platform === "ios" ? (
            <div className="a2hs-note">
              Tap <span className="a2hs-share" aria-label="the Share icon">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 15V3M8 7l4-4 4 4" /><path d="M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7" />
                </svg>
              </span> then <b>“Add to Home Screen”</b> — the map stays one tap away and saved offline.
            </div>
          ) : (
            <div className="a2hs-note">
              Tap the <span className="a2hs-share" aria-label="the menu icon">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
                  <circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" />
                </svg>
              </span> menu, then <b>“Add to Home screen”</b> — the map stays one tap away and saved offline.
            </div>
          )}
        </div>
      </div>
      {canPrompt && (
        <button className="btn btn-accent sm block" onClick={install}>Install the app</button>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- Explore */

function ExploreTab(props: {
  pois: Poi[];
  user: LatLng | null;
  navEnabled: boolean;
  selectedPoiId: string | null;
  onSelect: (p: Poi) => void;
  onNavigate: (p: Poi) => void;
}) {
  const list = useMemo(() => {
    const withDist = props.pois.map((p) => ({
      poi: p,
      dist: props.user ? distanceMeters(props.user, poiWorld(p)) : 0,
    }));
    return props.user ? withDist.sort((a, b) => a.dist - b.dist) : withDist;
  }, [props.pois, props.user]);

  return (
    <div className="list">
      <div className="section-head">
        <span>Places</span>
      </div>
      <p className="hint">
        {props.navEnabled
          ? "Tap a place to see it, or navigate there along the reserve tracks."
          : "Tap a place to see it on the map."}
      </p>
      {list.map(({ poi, dist }) => (
        <div
          key={poi.id}
          className={`card ${props.selectedPoiId === poi.id ? "sel" : ""}`}
          role="button"
          tabIndex={0}
          aria-label={`${poi.name} — show on map`}
          onClick={() => props.onSelect(poi)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              props.onSelect(poi);
            }
          }}
        >
          <div className="card-main">
            <div className="card-title">{poi.name}</div>
            <div className="card-sub">{poi.blurb}</div>
          </div>
          <div className="card-side">
            {props.user && <div className="dist">{formatDistance(dist)} direct</div>}
            {props.navEnabled && (
              <button
                className="btn btn-accent sm"
                onClick={(e) => { e.stopPropagation(); props.onNavigate(poi); }}
              >
                Navigate
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ Birds */

type BirdCredit = { by: string; licence: string; src: string };
// Where a photo or call came from. xeno-canto asks for the recording's catalogue number (XC…) to be quoted.
const birdSource = (src: string) =>
  src.includes("xeno-canto.org") ? `xeno-canto XC${src.split("/").pop()}` : "Wikimedia Commons";
// The licences ask for a link to their own text.
const licenceUrl = (l: string) =>
  l === "CC0"
    ? "https://creativecommons.org/publicdomain/zero/1.0/"
    : l.startsWith("CC ")
      ? `https://creativecommons.org/licenses/${l.split(" ")[1].toLowerCase()}/${l.split(" ")[2]}/`
      : null;
const creditLine = (what: string, c: BirdCredit) => {
  const lic = licenceUrl(c.licence);
  return (
    <>
      {what} by {c.by}, <a href={c.src} target="_blank" rel="noreferrer">{birdSource(c.src)}</a>,{" "}
      {lic ? <a href={lic} target="_blank" rel="noreferrer">{c.licence}</a> : c.licence}
    </>
  );
};
const BIRD_MEDIA = birdMedia as Record<string, { sci: string | null; photo: BirdCredit | null; audio: BirdCredit | null }>;
const BIRDS = CHECKLIST.flatMap((g) => g.items);
// Short chip labels for Solio's 13 groups, in the sheet's order.
const KINDS = [
  "Ostrich, crane, bustard", "Waterbird", "Bird of prey", "Gamebird", "Wader", "Dove or parrot",
  "Owl, cuckoo, nightjar", "Kingfisher, bee-eater, hornbill", "Swallow or lark", "Thrush, chat, warbler",
  "Flycatcher or sunbird", "Shrike, starling, crow", "Weaver or finch",
];
const birdFile = (id: string, ext: "jpg" | "mp3") => `${import.meta.env.BASE_URL}birds/${id}.${ext}`;
const SWATCH: Record<Colour, string> = {
  black: "#1d1d1b", white: "#ffffff", grey: "#8e9399", brown: "#7a5230", red: "#c0392b",
  orange: "#d9772b", yellow: "#e6b800", green: "#4f8a3c", blue: "#2f6fb5",
};

type BirdSave = { done: number; total: number };

// Fetch every bird photo and call once, so the service worker keeps them (in their own cache, which a new
// release leaves alone) for use with no signal. A file counts only if it arrived, so "saved" is never claimed
// over a gap. Files already kept answer from the phone, so running this again costs almost nothing.
function saveBirdMediaForOffline(report: (s: BirdSave) => void) {
  const urls = BIRDS.flatMap((b) => {
    const m = BIRD_MEDIA[b.id];
    return [m?.photo && birdFile(b.id, "jpg"), m?.audio && birdFile(b.id, "mp3")].filter((u): u is string => !!u);
  });
  let stop = false;
  (async () => {
    let done = 0;
    for (const url of urls) {
      if (stop) return;
      const ok = await fetch(url).then((r) => r.ok && !(r.headers.get("content-type") || "").includes("html"), () => false);
      if (ok) done++;
      if (!stop) report({ done, total: urls.length });
    }
  })();
  return () => { stop = true; };
}

function BirdsTab(props: { online: boolean; save: BirdSave | null }) {
  const store = useMemo(() => seenStorage(), []);
  const [seen, setSeen] = useState(() => loadSeen(store, CHECKLIST_IDS));
  const [saved, setSaved] = useState(store !== null);
  const [query, setQuery] = useState("");
  const [size, setSize] = useState<Size | null>(null);
  const [colours, setColours] = useState<Colour[]>([]);
  const [kind, setKind] = useState<number | null>(null);
  const [onlySeen, setOnlySeen] = useState(false);
  // The list as it was before "Clear my list", so one tap puts it back.
  const [cleared, setCleared] = useState<Set<string> | null>(null);
  // One player for the whole tab, so starting a call stops the one before.
  const player = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);

  useEffect(() => () => player.current?.pause(), []);

  function commit(next: Set<string>) {
    setSeen(next);
    setSaved(saveSeen(store, next));
  }
  function toggle(id: string) {
    const next = new Set(seen);
    if (!next.delete(id)) next.add(id);
    setCleared(null);
    commit(next);
  }
  function play(id: string) {
    const a = (player.current ??= new Audio());
    a.pause();
    if (playing === id) { setPlaying(null); return; }
    a.onended = a.onerror = () => setPlaying(null);
    a.src = birdFile(id, "mp3");
    setPlaying(id);
    a.play().catch(() => setPlaying(null));
  }

  const picking = size !== null || colours.length > 0 || kind !== null;
  const filtering = picking || onlySeen || query.trim() !== "";
  const shown = (b: ChecklistItem) =>
    (!onlySeen || seen.has(b.id)) &&
    (!size || b.size === size) &&
    colours.every((c) => b.colours.includes(c)) &&
    matches(b, query);
  const found = filtering ? (kind === null ? BIRDS : CHECKLIST[kind].items).filter(shown) : [];

  const card = (b: ChecklistItem) => {
    const m = BIRD_MEDIA[b.id];
    return (
      <div className={`bird-card${seen.has(b.id) ? " seen" : ""}`} key={b.id}>
        <label>
          {m?.photo ? (
            <img src={birdFile(b.id, "jpg")} alt="" loading="lazy" width={360} height={270} />
          ) : (
            <span className="bird-nophoto">No photo yet</span>
          )}
          <span className="bird-cap">
            <input type="checkbox" checked={seen.has(b.id)} onChange={() => toggle(b.id)} />
            <span className="bird-name">
              {b.name}
              {m?.sci && <span className="bird-sci">{m.sci}</span>}
            </span>
          </span>
        </label>
        {m?.audio && (
          <button className="bird-play" onClick={() => play(b.id)} aria-label={`${playing === b.id ? "Stop" : "Play"} the call of the ${b.name}`}>
            {playing === b.id ? "■" : "▶"}
          </button>
        )}
        {(m?.photo || m?.audio) && (
          <p className="bird-by">
            {m.photo && <span>Photo: {m.photo.by}, {birdSource(m.photo.src)}, {m.photo.licence}</span>}
            {m.audio && <span>Call: {m.audio.by}, {birdSource(m.audio.src)}, {m.audio.licence}</span>}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="list">
      <div className="bird-pick">
        <details className="bird-fold" open>
          <summary className="bird-q"><span>How big was it?</span><span className="bird-picked">{size ? SIZES.find((x) => x.id === size)?.label : ""}</span></summary>
        <div className="bird-chips">
          {SIZES.map((s) => (
            <button key={s.id} className="bird-chip" aria-pressed={size === s.id} onClick={() => setSize(size === s.id ? null : s.id)}>
              {s.label} <small>{s.like}</small>
            </button>
          ))}
        </div>
        </details>
        <details className="bird-fold" open>
          <summary className="bird-q"><span>Which colours?</span><span className="bird-picked">{colours.join(", ")}</span></summary>
        <div className="bird-chips">
          {COLOURS.map((c) => (
            <button
              key={c}
              className="bird-chip"
              aria-pressed={colours.includes(c)}
              onClick={() => setColours(colours.includes(c) ? colours.filter((x) => x !== c) : colours.concat(c))}
            >
              <i className="bird-dot" style={{ background: SWATCH[c] }} />
              {c[0].toUpperCase() + c.slice(1)}
            </button>
          ))}
        </div>
        </details>
        <details className="bird-fold">
          <summary className="bird-q"><span>What kind of bird?</span><span className="bird-picked">{kind !== null ? KINDS[kind] : ""}</span></summary>
        <div className="bird-chips">
          {KINDS.map((k, i) => (
            <button key={k} className="bird-chip" aria-pressed={kind === i} onClick={() => setKind(kind === i ? null : i)}>
              {k}
            </button>
          ))}
        </div>
        </details>
        <input
          className="chk-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Or search by name"
          aria-label="Search birds by name"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <div className="chk-bar">
          <span className="card-sub mono" role="status">
            {filtering ? `${found.length} ${found.length === 1 ? "bird" : "birds"} · ` : ""}{seen.size} seen
          </span>
          <span className="bird-chips">
            {picking && <button className="btn sm" onClick={() => { setSize(null); setColours([]); setKind(null); }}>Start again</button>}
            <button className={`btn sm${onlySeen ? " on" : ""}`} aria-pressed={onlySeen} onClick={() => setOnlySeen((v) => !v)}>
              {onlySeen ? "Show all" : "Show my list"}
            </button>
          </span>
        </div>
      </div>
      {!saved && (
        <p className="hint">
          Your ticks can't be saved on this phone (private browsing?). They will reset when you close the page.
        </p>
      )}
      {props.save && props.save.done === props.save.total ? (
        <p className="hint">✓ Photos and calls saved. They work with no signal.</p>
      ) : props.save && props.online ? (
        <p className="hint" role="status">
          Saving photos and calls for use with no signal: {props.save.done} of {props.save.total}
        </p>
      ) : !props.online ? (
        <p className="hint">You're offline and not every photo and call is saved on this phone, so some may not show.</p>
      ) : null}
      {filtering && found.length === 0 && (
        <p className="hint">
          {onlySeen && !picking && query.trim() === ""
            ? "Nothing ticked yet. Tick a bird when you spot it."
            : "No bird on Solio's list fits that. Try one colour fewer, or another size."}
        </p>
      )}
      {filtering ? (
        <div className="bird-grid">{found.map(card)}</div>
      ) : (
        CHECKLIST.map((g) => (
          <details className="chk-group" key={g.title}>
            <summary>
              <span>{g.title}</span>
              <span className="chk-count">{g.items.filter((i) => seen.has(i.id)).length} of {g.items.length}</span>
            </summary>
            <div className="bird-grid">{g.items.map(card)}</div>
          </details>
        ))
      )}
      {seen.size > 0 && (
        <button className="btn sm" onClick={() => { setCleared(seen); commit(new Set()); }}>Clear my list</button>
      )}
      {cleared && (
        <button className="btn sm" onClick={() => { commit(cleared); setCleared(null); }}>
          Undo: put back {cleared.size} {cleared.size === 1 ? "tick" : "ticks"}
        </button>
      )}
      <p className="hint">
        Solio's own bird list. Names follow Stevenson &amp; Fanshawe, Birds of East Africa (2024). Your list stays
        on this phone.
      </p>
      <details className="bird-credits">
        <summary>Photo and sound credits</summary>
        <p>
          Photos are from Wikimedia Commons, cropped or resized to fit. Calls are from xeno-canto, shortened and evened in
          volume. Each belongs to the person named and is shared under the licence shown; these fitted and
          shortened versions are offered under the same licences.
        </p>
        <ul>
          {BIRDS.filter((b) => BIRD_MEDIA[b.id]?.photo || BIRD_MEDIA[b.id]?.audio).map((b) => {
            const m = BIRD_MEDIA[b.id];
            return (
              <li key={b.id}>
                {b.name}:{" "}
                {m.photo && creditLine("photo", m.photo)}
                {m.photo && m.audio && "; "}
                {m.audio && creditLine("call", m.audio)}
              </li>
            );
          })}
        </ul>
      </details>
    </div>
  );
}

/* ------------------------------------------------------------------ About */

function AboutTab(props: { cpCount: number }) {
  return (
    <div className="about">
      <h3>How this works</h3>
      <p>
        Your position is drawn onto Solio's own <b>georeferenced</b> reserve map:
        its {props.cpCount} corner control points tie the picture to real-world GPS
        coordinates. Checked against satellite imagery, the map shows <b>no
        systematic offset</b> — it sits true to the ground, with the small local
        variation expected of a hand-drawn map.
      </p>
      <p>
        Points of interest are digitised from the georeferenced artwork and
        verified to sit on their drawn features. The road network behind
        navigation is traced from the drawn roads through the same
        georeference, so drives follow the real tracks — the reserve's own GIS
        road vectors will supersede it seamlessly when they arrive.
      </p>
      <h3>Capabilities</h3>
      <ul>
        <li><b>You-are-here</b> on Solio's real map, online or offline.</li>
        <li><b>Navigation &amp; points of interest</b> — turn-by-turn along the reserve's drawn roads.</li>
        <li><b>Bird checklist</b>: tick off the birds you spot, from Solio's own list.</li>
      </ul>
      <h3 className="danger">Rhino safety by design</h3>
      <p>
        Live rhino locations are exactly what poachers want, so this app carries
        <b> no rhino tracking</b> — by design. Any operational tracking stays on
        ranger systems behind authentication, never on guest devices.
      </p>
    </div>
  );
}

/* ---------------------------------------------------------------- helpers */

function etaMinutes(meters: number): number {
  return Math.max(1, Math.round(meters / ETA_MPS / 60));
}

/** Clock time of arrival, `minutes` from now (e.g. "2:32 pm" / "14:32" per locale). */
function arrivalClock(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000)
    .toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    .toLowerCase();
}

// Turn a raw GeolocationPositionError into friendly, actionable guest copy. The
// denied case carries the exact re-enable steps for the guest's platform.
function friendlyGpsError(err: GeolocationPositionError): GpsError {
  switch (err.code) {
    case err.PERMISSION_DENIED:
      return {
        title: "Location is switched off for this map",
        detail: "To see yourself on the map, allow location and reload:",
        steps: IS_IOS
          ? [
              "Open iPhone Settings → Privacy & Security → Location Services (make sure it's on)",
              "Scroll to Safari Websites → set to “While Using the App”",
              "Come back here and reload the page",
            ]
          : [
              "Tap the padlock (or ⓘ) at the top of the browser address bar",
              "Open Permissions → Location → set to Allow",
              "Reload the page",
            ],
      };
    case err.POSITION_UNAVAILABLE:
      return {
        title: "Can't get a location fix right now",
        detail: "Your phone can't reach GPS at the moment — this often clears under open sky. The map still works while you wait.",
      };
    case err.TIMEOUT:
      return {
        title: "Still finding you…",
        detail: "Getting a GPS fix is taking a while. Keep the app open under open sky — you can explore the map meanwhile.",
      };
    default:
      return {
        title: "Location unavailable",
        detail: "We couldn't read your location, but you can still explore the map freely.",
      };
  }
}

function maneuverIcon(m?: string): string {
  switch (m) {
    case "left": return "↰";
    case "slight-left": return "↖";
    case "right": return "↱";
    case "slight-right": return "↗";
    case "arrive": return "◎";
    case "stop": return "⚑";
    default: return "↑";
  }
}

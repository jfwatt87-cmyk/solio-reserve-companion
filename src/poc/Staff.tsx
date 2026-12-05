/**
 * PROOF OF CONCEPT — the staff side with real sign-ins: help alerts, road reports, every vehicle
 * that is reporting, the two rule checks, and the check-in list. The wall screen is the same page
 * signed in as a view-only account. Phone-sized below 800 px.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { distanceMeters, formatDistance, type LatLng } from "../lib/geo";
import { ago, beep, clock, signal, usePosition, useServer, type Fix, type StaffAlert, type StaffReport, type StaffState } from "./api";
import { Brand, Cover } from "./Brand";
import { edgesInCircle, HELP_KINDS, RADII, REPORT_TYPES, type Effect, type HelpKind, type ReportType } from "./edges";
import { EDGES, NET, PocMap, cutOff, drawFeed, driveBetween, nearestPoi, type Area, type Mark } from "./PocMap";

type Tab = "now" | "vehicles" | "guests" | "flags" | "lists" | "audit" | "history" | "settings";
interface TrailFix { at: number; lat: number; lng: number; acc: number | null; kmh: number | null; offM: number | null }
const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const secOf = (t: number) => new Date(t).toLocaleTimeString("en-GB");
interface Exported { people: { id: string; name: string; role: string; vehicleReg: string | null; phone: string | null }[]; rows: { userId: string; at: number; lat: number; lng: number; acc: number | null; kmh: number | null; offM: number | null }[] }
/** The export as a spreadsheet file. A name is typed by a guest and opened in a spreadsheet by a manager, so anything that could run as a formula is defused. */
function toCsv(data: Exported): string {
  const cell = (v: string | number | null | undefined) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const who = new Map(data.people.map((p) => [p.id, p]));
  const nairobi = (t: number) => new Date(t).toLocaleString("en-GB", { timeZone: "Africa/Nairobi", hour12: false });
  const lines = [["name", "role", "vehicle", "phone", "time_utc", "time_nairobi", "latitude", "longitude", "accuracy_m", "speed_kmh", "metres_from_road", "nearest_place"].join(",")];
  for (const r of data.rows) {
    const p = who.get(r.userId);
    lines.push([p?.name, p?.role, p?.vehicleReg, p?.phone, new Date(r.at).toISOString(), nairobi(r.at), Number(r.lat.toFixed(6)), Number(r.lng.toFixed(6)), // numbers, so the formula guard (text only) leaves a negative latitude alone
      r.acc === null ? null : Math.round(r.acc), r.kmh === null ? null : Math.round(r.kmh), r.offM === null ? null : Math.round(r.offM), nearestPoi(r)].map(cell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
const localInput = (t: number) => { const d = new Date(t); return `${dayOf(t)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const EFFECTS: Record<Effect, string> = { road: "Road blocked", area: "Area blocked", care: "Take care" };
const REPORT_STATE: Record<string, string> = { reported: "Waiting for a check", seen: "Seen, not verified", warned: "Guests warned, being checked", verified: "Verified", cleared: "Cleared", dismissed: "Not relevant" };
const ALERT_STATE: Record<string, string> = { sent: "Nobody has taken it", acked: "Taken", onway: "Help on the way", resolved: "Resolved" };
const GATE_OPENS = () => new Date().setHours(6, 30, 0, 0); // gate hours 06:30 to 17:00
const initials = (name: string) => name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();

export default function Staff({ seat }: { seat: string }) {
  const srv = useServer<StaffState>(seat);
  if (!srv.session) return <SignIn login={srv.login} />;
  if (!srv.state || !("guests" in srv.state)) return <div className="ops"><p className="panel-scroll">Connecting…</p></div>;
  return <Console srv={srv} state={srv.state} />;
}

function SignIn({ login }: { login: (u: string, p: string) => Promise<string | null> }) {
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="g g-form">
      <Cover title="Solio staff" lead="Proof of concept. Test accounts on this computer only." />
      <form className="composer" onSubmit={async (e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        beep("soft"); // unlocks sound for alerts
        setProblem(await login(String(f.get("username")), String(f.get("pin"))));
      }}>
        {problem && <p className="note warn" role="alert">{problem}</p>}
        <label htmlFor="username">Account</label>
        <select id="username" name="username">
          <option value="manager">Test Manager</option><option value="ranger1">Test Ranger 1</option><option value="ranger2">Test Ranger 2</option>
          <option value="guide">Test Guide (looks, cannot act)</option><option value="wall">HQ wall screen (view only)</option>
        </select>
        <label htmlFor="pin">PIN</label>
        <input id="pin" name="pin" type="password" inputMode="numeric" autoComplete="off" required />
        <button type="submit" className="btn primary big">Sign in</button>
        <p className="faint">The PINs were made when the server first ran: <code>tools/poc/data/accounts.local.txt</code>.</p>
      </form>
    </div>
  );
}

/** Effect, area size and "have you seen it yourself?": asked at Verify, Change effect and when staff file a report. */
function EffectForm(props: { at: LatLng; blocked: number[]; submit: string; askHow: boolean; onPreview: (a: Area | null, ids: number[]) => void; onSubmit: (v: { effect: Effect; radius: number; how: string; toldBy: string }) => void; children?: ReactNode }) {
  const [effect, setEffect] = useState<Effect>("road");
  const [radius, setRadius] = useState(1000);
  const [how, setHow] = useState("there");
  const [toldBy, setToldBy] = useState("");
  const snap = NET.nearestRoadPoint(props.at);
  const ids = useMemo(() => (effect === "area" ? edgesInCircle(EDGES, props.at, radius) : effect === "road" && snap && snap.gapM < 300 ? [snap.edgeId] : []), [effect, radius, props.at.lat, props.at.lng]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { props.onPreview(effect === "area" ? { at: props.at, radiusM: radius, state: "draft" } : null, ids); }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps
  const lost = effect === "care" ? [] : cutOff(props.blocked, ids);
  return (
    <form className="composer card" onSubmit={(e) => { e.preventDefault(); props.onSubmit({ effect, radius, how, toldBy }); }}>
      {props.children}
      <fieldset>
        <legend>What it does to the road</legend>
        {(Object.keys(EFFECTS) as Effect[]).map((k) => <label key={k} className="check"><input type="radio" name="effect" checked={effect === k} onChange={() => setEffect(k)} />{EFFECTS[k]}</label>)}
        {effect === "area" && <label>Every road within<select value={radius} onChange={(e) => setRadius(Number(e.target.value))}>{RADII.map((r) => <option key={r} value={r}>{r >= 1000 ? `${r / 1000} km` : `${r} m`}</option>)}</select></label>}
      </fieldset>
      {effect !== "care" && ids.length === 0 && <p className="note warn">There is no road within 300 m of the pin. Move the pin onto the road.</p>}
      {effect !== "care" && ids.length > 0 && (
        <p className={lost.length ? "note warn" : "note"}>
          {effect === "area" ? `${ids.length} road sections blocked. ` : "One road section blocked. "}
          {lost.length ? `This cuts off ${lost.join(", ")} from the Main Gate.` : "Every place stays reachable another way."}
        </p>
      )}
      {props.askHow && (
        <fieldset>
          <legend>Have you seen it yourself?</legend>
          <label className="check"><input type="radio" name="how" checked={how === "there"} onChange={() => setHow("there")} />I am there</label>
          <label className="check"><input type="radio" name="how" checked={how === "told"} onChange={() => setHow("told")} />Told by radio or another member of staff</label>
          {how === "told" && <input type="text" value={toldBy} onChange={(e) => setToldBy(e.target.value)} placeholder="Who told you?" required maxLength={60} aria-label="Who told you?" />}
        </fieldset>
      )}
      <button type="submit" className="btn primary" disabled={effect !== "care" && ids.length === 0}>{props.submit}</button>
    </form>
  );
}

function Console({ srv, state }: { srv: ReturnType<typeof useServer<StaffState>>; state: StaffState }) {
  const { send } = srv;
  const role = state.me.role;
  const act = role === "ranger" || role === "manager";
  const wall = role === "wall";
  const [tab, setTab] = useState<Tab>("now");
  const [focus, setFocus] = useState<LatLng | null>(null);
  const [form, setForm] = useState<null | { kind: "verify" | "effect"; rid: string } | { kind: "file" | "log" }>(null);
  const [pin, setPin] = useState<LatLng | null>(null); // a place picked on the map for the open form
  const [preview, setPreview] = useState<{ area: Area | null; ids: number[] }>({ area: null, ids: [] });
  const [vehicle, setVehicle] = useState<string | null>(null);
  // Movements (managers): one person, one day, one moment in it
  const [who, setWho] = useState("");
  const [day, setDay] = useState(() => dayOf(Date.now()));
  const [moment, setMoment] = useState<number | null>(null); // the time asked about; null = the latest recorded
  const [trail, setTrail] = useState<TrailFix[] | null>(null);
  const [xone, setXone] = useState(false); // the export is for one person only
  const [exported, setExported] = useState<string | null>(null); // what the last export did, or why it did not
  const [track, setTrack] = useState<LatLng[]>([]);
  const [flagOpen, setFlagOpen] = useState<number | null>(null); // the rule flag whose details are showing
  const [stretch, setStretch] = useState<TrailFix[]>([]); // the driving behind it
  const [toasts, setToasts] = useState<StaffState["notices"]>([]);
  const [cut, setCut] = useState(false);
  const [fit, setFit] = useState<LatLng[] | null>(null);
  const [bigMap, setBigMap] = useState(false); // phone: the map takes the screen, the list is put away
  const [menu, setMenu] = useState(false); // phone: sign out and the test switch
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 5000); return () => clearInterval(t); }, []);

  // ---- this member of staff's own vehicle, where the browser gives a position
  const pos = usePosition();
  const buffer = useRef<Fix[]>([]);
  useEffect(() => { if (!wall && pos.fix && pos.fix.at > (buffer.current[buffer.current.length - 1]?.at ?? 0) + 900) buffer.current.push(pos.fix); }, [pos.fix, wall]);
  useEffect(() => {
    const t = setInterval(() => { if (buffer.current.length) { send("pos", { fixes: buffer.current }); buffer.current = []; } }, 5000);
    return () => clearInterval(t);
  }, [send]);

  // ---- messages for this person: the escalation steps land here (in the real build, by push and WhatsApp)
  const seenKey = `solio-poc-notice-${state.me.id}`;
  useEffect(() => {
    const last = Number(localStorage.getItem(seenKey) ?? 0);
    const fresh = state.notices.filter((n) => n.id > last);
    if (!fresh.length) return;
    localStorage.setItem(seenKey, String(fresh[0].id));
    setToasts((t) => [...fresh, ...t].slice(0, 3)); // the newest three; the rest are in History
    beep(fresh.some((n) => n.level === "alarm") ? "alarm" : "soft");
  }, [state.notices[0]?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = state.alerts.filter((a) => a.state !== "resolved").sort((a, b) => a.at - b.at);
  const untaken = open.filter((a) => a.state === "sent");
  // The alarm keeps sounding while any alert has no owner, and when this screen has lost the server.
  useEffect(() => {
    if (!untaken.length && srv.online) return;
    const t = setInterval(() => beep(untaken.length ? "alarm" : "soft"), untaken.length ? 4000 : 20_000);
    return () => clearInterval(t);
  }, [untaken.length, srv.online]);

  useEffect(() => {
    setTrack([]);
    if (!vehicle) return;
    let live = true;
    const load = () => srv.call(`/api/track?uid=${vehicle}`).then((r) => { if (live && Array.isArray(r.fixes)) setTrack(r.fixes as LatLng[]); }).catch(() => {});
    void load();
    const t = setInterval(load, 5000);
    return () => { live = false; clearInterval(t); };
  }, [vehicle]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setStretch([]);
    if (flagOpen === null) return;
    let live = true;
    srv.call(`/api/flag?fid=${flagOpen}`).then((r) => { if (live && Array.isArray(r.fixes)) setStretch(r.fixes as TrailFix[]); }).catch(() => {});
    return () => { live = false; };
  }, [flagOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const drawn = useMemo(() => drawFeed(state.feed), [state.feed]);
  const roads = useMemo(() => ({ ...drawn.roads, ...Object.fromEntries(preview.ids.map((id) => [id, "caution" as const])) }), [drawn, preview]);
  const areas = useMemo(() => [...drawn.areas, ...(preview.area ? [preview.area] : [])], [drawn, preview]);
  const waiting = state.reports.filter((r) => ["reported", "seen", "warned"].includes(r.state)).sort((a, b) => a.at - b.at);
  const verified = state.reports.filter((r) => r.state === "verified");
  const onReserve = state.guests.filter((g) => !g.leftAt);
  const openFlags = state.flags.filter((f) => !f.outcome);
  const alertAt = (a: StaffAlert): LatLng | null => (a.now ? a.now : a.lat !== null && a.lng !== null ? { lat: a.lat, lng: a.lng } : null);
  const closeForm = () => { setForm(null); setPin(null); setPreview({ area: null, ids: [] }); };

  // ---- movements: what was recorded, never a guess. The answer to "where at time X" is the last position
  // recorded at or before X, with how long before, and the next one after.
  const people = [...state.guests.map((g) => ({ id: g.id, name: `${g.name}${g.vehicleReg ? ` · ${g.vehicleReg}` : ""}${g.leftAt ? " · left" : ""}` })), ...state.staff.filter((s) => s.role !== "wall").map((s) => ({ id: s.id, name: `${s.name} · staff` }))];
  const dayStart = new Date(`${day}T00:00:00`).getTime();
  const auditing = tab === "audit" && role === "manager";
  useEffect(() => {
    setTrail(null);
    if (!auditing || !who || Number.isNaN(dayStart)) return;
    let live = true;
    srv.call(`/api/trail?uid=${who}&from=${dayStart}&to=${dayStart + 86400_000 - 1}`).then((r) => { if (live && Array.isArray(r.fixes)) setTrail(r.fixes as TrailFix[]); }).catch(() => { if (live) setTrail([]); });
    return () => { live = false; };
  }, [auditing, who, dayStart]); // eslint-disable-line react-hooks/exhaustive-deps
  const asked = moment ?? trail?.[trail.length - 1]?.at ?? dayStart;
  let hit = -1;
  if (trail) for (let i = 0; i < trail.length && trail[i].at <= asked; i++) hit = i;
  const before = hit >= 0 ? trail![hit] : null;
  const after = trail?.[hit + 1] ?? null;
  const GAP_MS = 60_000; // older than this and we say so: the phone was not reporting
  const known = before !== null && asked - before.at <= GAP_MS;
  const span = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 5400_000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600_000).toFixed(1)} h`);
  useEffect(() => { if (auditing && before) setFocus({ lat: before.lat, lng: before.lng }); }, [auditing, before?.at]); // eslint-disable-line react-hooks/exhaustive-deps

  // Every alert, report, rule flag and notice points at the map: this takes one to its place and its card.
  const showOnMap = (ref: string) => {
    const flag = ref.startsWith("flag:") ? state.flags.find((f) => f.id === Number(ref.slice(5))) : undefined;
    const a = state.alerts.find((x) => x.id === ref);
    const r = state.reports.find((x) => x.id === ref);
    const at = flag ?? (a ? alertAt(a) : r);
    if (flag) { setTab("flags"); setVehicle(flag.userId); setFlagOpen(flag.id); } else if (a || r) setTab("now");
    if (at) setFocus({ lat: at.lat, lng: at.lng });
    setTimeout(() => document.getElementById(`c-${ref}`)?.scrollIntoView({ block: "center" }), 50); // after the tab has drawn
  };
  // ---- in the field: the alert this person has taken, and the drive to it
  const going = act ? open.find((a) => a.ownerId === state.me.id && !a.practice) ?? null : null;
  const goingAt = going ? alertAt(going) : null;
  const meKey = pos.fix ? `${pos.fix.lat.toFixed(4)},${pos.fix.lng.toFixed(4)}` : ""; // about 10 m: no new route for GPS wobble
  const route = useMemo(() => (pos.fix && goingAt ? driveBetween(pos.fix, goingAt, drawn.blocked) : null), [meKey, goingAt?.lat, goingAt?.lng, drawn]); // eslint-disable-line react-hooks/exhaustive-deps
  const resolve = (a: StaffAlert) => { const note = window.prompt("Resolved. A short note on what happened:"); if (note !== null) send("alert.resolve", { aid: a.id, note }); };
  const showRoute = () => {
    if (!goingAt) return;
    setBigMap(true);
    setTimeout(() => setFit(route ? route.path : pos.fix ? [pos.fix, goingAt] : [goingAt]), 60); // after the map has its new size
  };

  const shown = toasts.filter((n) => n.ref !== going?.id); // the bar above already says it
  const onMap = (ref: string) => Boolean(ref.startsWith("flag:") ? state.flags.some((f) => f.id === Number(ref.slice(5))) : state.alerts.some((x) => x.id === ref) || state.reports.some((x) => x.id === ref));

  const marks: Mark[] = [
    ...onReserve.filter((g) => g.pos).map((g): Mark => ({
      key: `g${g.id}`, at: g.pos!, text: initials(g.name), title: `${g.name} · last report ${ago(g.pos!.at)}`,
      cls: `m-veh${Date.now() - g.pos!.at > 120_000 ? " m-stale" : ""}${openFlags.some((f) => f.userId === g.id) ? " m-flag" : ""}${vehicle === g.id ? " sel" : ""}`,
      onClick: () => { setVehicle(g.id); setTab("vehicles"); },
    })),
    ...(pos.fix ? [{ key: "me", at: pos.fix, cls: "m-me", text: "", title: "You" }] : []),
    ...state.staff.filter((s) => s.pos && !(pos.fix && s.id === state.me.id)).map((s): Mark => ({ key: `s${s.id}`, at: s.pos!, cls: "m-staff", text: initials(s.name.replace("Test ", "")), title: `${s.name} (staff) · ${ago(s.pos!.at)}` })),
    ...[...waiting, ...verified].map((r): Mark => ({
      key: r.id, at: r, text: r.state === "verified" || r.state === "warned" ? "!" : "?", title: `${REPORT_TYPES[r.type]}: ${REPORT_STATE[r.state].toLowerCase()}`,
      cls: r.state === "verified" && r.edgeIds.length ? "m-closed" : r.state === "verified" || r.state === "warned" ? "m-caution" : "m-mine",
      onClick: () => showOnMap(r.id),
    })),
    ...open.flatMap((a): Mark[] => { const at = alertAt(a); return at ? [{ key: a.id, at, cls: a.practice ? "m-alert m-practice" : "m-alert", text: "SOS", title: `${a.party}: ${HELP_KINDS[a.kind]}`, onClick: () => showOnMap(a.id) }] : []; }),
    ...openFlags.map((f): Mark => ({
      key: `f${f.id}`, at: f, cls: "m-rule", text: f.kind === "speed" ? String(Math.round(f.peak)) : "off",
      title: f.kind === "speed" ? `${f.name}: ${Math.round(f.peak)} km/h here at ${clock(f.startAt)}` : `${f.name}: ${Math.round(f.peak)} m off the road here at ${clock(f.startAt)}`,
      onClick: () => showOnMap(`flag:${f.id}`),
    })),
    ...(pin ? [{ key: "pin", at: pin, cls: "m-draft", text: "", title: "The place for this form" }] : []),
    ...(auditing && before ? [{ key: "audit", at: before, cls: `m-veh sel${known ? "" : " m-stale"}`, text: initials((people.find((p) => p.id === who)?.name ?? "").replace("Test ", "")), title: `Recorded at ${secOf(before.at)}` }] : []),
  ];

  // ---- cards -----------------------------------------------------------------------------------
  const events = (evs: { at: number; who: string; text: string }[]) => (
    <details><summary>History ({evs.length})</summary><ul className="evs">{evs.map((e, i) => <li key={i}><span>{clock(e.at)}</span> {e.who}: {e.text}</li>)}</ul></details>
  );

  const alertCard = (a: StaffAlert) => {
    const at = alertAt(a);
    const mine = a.ownerId === state.me.id;
    const can = act && (mine || role === "manager");
    return (
      <li key={a.id} id={`c-${a.id}`} className={`card ${a.state === "sent" ? "card-alert" : "card-warn"}`} onClick={() => { if (!form && at) setFocus({ lat: at.lat, lng: at.lng }); }}>
        <div className="row-main">
          <strong>{a.practice ? "PRACTICE ALERT" : `${a.party} · ${HELP_KINDS[a.kind]}`}</strong>
          <span className="badge">{ALERT_STATE[a.state]}{a.owner ? ` · ${a.owner}` : ""}</span>
        </div>
        <p>Raised {clock(a.at)} ({ago(a.at)}){a.receivedAt - a.at > 60_000 ? ` · reached Solio ${clock(a.receivedAt)}` : ""}{a.loggedBy ? ` · logged by ${a.loggedBy}` : ""}</p>
        {at ? (
          <p>
            <button type="button" className="link" onClick={() => setFocus(at)}>Near {nearestPoi(at)}</button>
            {a.acc ? ` · accurate to ${Math.round(a.acc)} m` : ""}{pos.fix ? ` · ${formatDistance(distanceMeters(pos.fix, at))} from you` : ""}
            {a.now ? ` · position from ${ago(a.now.at)}` : a.posAt ? ` · position from ${clock(a.posAt)}` : ""}
          </p>
        ) : <p className="status-warn">No position came with the alert.</p>}
        {a.note && <p>“{a.note}”</p>}
        {a.guestNote && <p className="note warn">The guest says: “{a.guestNote}”. Call them before closing it.</p>}
        {a.rang && <p className="faint">Rang on: {a.rang.filter((r) => r.ok).map((r) => r.name).join(", ") || "nobody yet"}. Not reached: {a.rang.filter((r) => !r.ok).map((r) => r.name).join(", ") || "nobody"}.</p>}
        <div className="actions">
          {a.phone && <a className="btn" href={`tel:${a.phone.replace(/\s/g, "")}`}>Call {a.phone}</a>}
          {act && a.state === "sent" && <button type="button" className="btn primary" onClick={() => send("alert.ack", { aid: a.id })}>I've got it</button>}
          {can && a.state === "acked" && <button type="button" className="btn primary" onClick={() => send("alert.onway", { aid: a.id })}>Help is on the way</button>}
          {act && (can || a.practice) && <button type="button" className="btn" onClick={() => resolve(a)}>Resolved</button>}
          {can && a.state !== "sent" && <button type="button" className="btn" onClick={() => send("alert.release", { aid: a.id })}>Release</button>}
          {can && (
            <select aria-label="Pass to" value="" onChange={(e) => { if (e.target.value) send("alert.assign", { aid: a.id, to: e.target.value }); }}>
              <option value="">Pass to…</option>
              {state.staff.filter((s) => ["ranger", "manager"].includes(s.role) && s.id !== a.ownerId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
        </div>
        {events(a.events)}
      </li>
    );
  };

  const reportCard = (r: StaffReport) => {
    const editing = form && "rid" in form && form.rid === r.id ? form : null;
    const at = editing && pin ? pin : { lat: r.lat, lng: r.lng };
    return (
      <li key={r.id} id={`c-${r.id}`} className={`card ${r.state === "verified" ? (r.edgeIds.length ? "card-alert" : "card-warn") : ""}`} onClick={() => { if (!form) setFocus({ lat: r.lat, lng: r.lng }); }}>
        <div className="row-main">
          <strong>{REPORT_TYPES[r.type]}</strong>
          <span className="badge">{REPORT_STATE[r.state]}{r.state === "verified" && r.effect ? ` · ${EFFECTS[r.effect]}` : ""}</span>
        </div>
        <p>
          <button type="button" className="link" onClick={() => setFocus({ lat: r.lat, lng: r.lng })}>Near {nearestPoi(r)}</button>
          {" · "}reported {ago(r.at)} by {r.reporter ?? "a guest"}{r.also ? ` and ${r.also} other ${r.also === 1 ? "guest" : "guests"}` : ""}
          {r.receivedAt - r.at > 60_000 ? ` · reached Solio ${clock(r.receivedAt)}` : ""}
        </p>
        {r.note && <p>“{r.note}”</p>}
        {r.gone > 0 && <p className="note warn">{r.gone} {r.gone === 1 ? "guest says" : "guests say"} this is clear now.</p>}
        {act && !editing && (
          <div className="actions">
            {r.state === "reported" && <button type="button" className="btn" onClick={() => send("report.seen", { rid: r.id })}>Seen</button>}
            {r.state !== "verified" && <button type="button" className="btn primary" onClick={() => { closeForm(); setForm({ kind: "verify", rid: r.id }); setFocus({ lat: r.lat, lng: r.lng }); }}>Verify</button>}
            {["reported", "seen"].includes(r.state) && <button type="button" className="btn" onClick={() => send("report.warn", { rid: r.id })}>Warn guests while we check</button>}
            {r.state !== "verified" && <button type="button" className="btn" onClick={() => send("report.dismiss", { rid: r.id })}>Not relevant</button>}
            {r.state === "verified" && <button type="button" className="btn primary" onClick={() => { const told = window.prompt("Cleared. Leave empty if you are there and have seen it is gone. Otherwise, who told you?"); if (told !== null) send("report.clear", { rid: r.id, how: told ? "told" : "there", toldBy: told }); }}>Clear</button>}
            {r.state === "verified" && <button type="button" className="btn" onClick={() => { closeForm(); setForm({ kind: "effect", rid: r.id }); }}>Change effect</button>}
            {r.state === "verified" && <button type="button" className="btn" onClick={() => send("report.recheck", { rid: r.id, how: "there" })}>Still there</button>}
          </div>
        )}
        {editing && (
          <EffectForm at={at} blocked={drawn.blocked.filter((id) => !r.edgeIds.includes(id))} askHow={editing.kind === "verify"} submit={editing.kind === "verify" ? "Verify and show to every guest" : "Change"}
            onPreview={(area, ids) => setPreview({ area, ids })}
            onSubmit={(v) => { send(editing.kind === "verify" ? "report.verify" : "report.effect", { rid: r.id, ...v, lat: at.lat, lng: at.lng }); closeForm(); }}>
            <p className="faint">{editing.kind === "verify" ? "Tap the map to move the pin to the exact place." : "The place stays where it is unless you tap the map."} <button type="button" className="link" onClick={closeForm}>Cancel</button></p>
          </EffectForm>
        )}
        {events(r.events)}
      </li>
    );
  };

  const tabs: [Tab, string][] = wall ? [["now", "Now"], ["vehicles", `Vehicles (${onReserve.length})`]]
    : [["now", `Now${open.length + waiting.length ? ` (${open.length + waiting.length})` : ""}`], ["vehicles", `Vehicles (${onReserve.length})`], ["guests", "Check-in"],
      ["flags", `Rule flags${openFlags.length ? ` (${openFlags.length})` : ""}`], ["lists", "Day lists"], ...(role === "manager" ? [["audit", "Movements"] as [Tab, string]] : []), ["history", "History"], ...(role === "manager" ? [["settings", "Settings"] as [Tab, string]] : [])];
  const pendingActs = srv.queue.filter((o) => o.type !== "pos").length;
  const stale = verified.filter((r) => (r.recheckAt ?? r.verifiedAt ?? 0) < GATE_OPENS() && Date.now() > GATE_OPENS());
  const sel = state.guests.find((g) => g.id === vehicle) ?? null;

  return (
    <div className={wall ? "ops wall" : "ops"}>
      <header className="ops-head">
        <div>
          <Brand sub="Game Reserve · Operations" />
          <p className="demo-flag">Proof of concept · test accounts on this computer{state.speed > 1 ? ` · timers running ${state.speed}× faster than real` : ""}</p>
        </div>
        <div className="head-right">
          <span className={srv.online ? "status-chip" : "status-chip off"} role="status"><i className="status-dot" />{srv.online ? `Connected · ${clock(srv.lastOk)}` : `NOT CONNECTED since ${clock(srv.lastOk)}`}</span>
          {pendingActs > 0 && <span className="pill pill-wet">{pendingActs} not sent yet</span>}
          <button type="button" className="btn menu-btn" aria-expanded={menu} onClick={() => setMenu(!menu)}>Menu</button>
          <div className={menu ? "head-more open" : "head-more"}>
            <span className="who">{state.me.name}</span>
            {!wall && <button type="button" className="btn" aria-pressed={cut} onClick={() => { signal.cut = !cut; setCut(!cut); }}>{cut ? "Reconnect" : "Test: no signal"}</button>}
            <button type="button" className="btn" onClick={srv.logout}>Sign out</button>
          </div>
        </div>
      </header>

      {untaken.length > 0 && (
        <button type="button" className="alarm" onClick={() => { setTab("now"); const at = alertAt(untaken[0]); if (at) setFocus(at); }}>
          {untaken.length} help {untaken.length === 1 ? "alert" : "alerts"} with nobody on it · {untaken[0].practice ? "PRACTICE, nobody needs help" : `${untaken[0].party}: ${HELP_KINDS[untaken[0].kind].toLowerCase()}`}, {ago(untaken[0].at)}
        </button>
      )}
      {going && (
        <section className="goto" aria-label="The help alert you have taken">
          <div className="goto-main">
            <strong>{going.party} · {HELP_KINDS[going.kind]}</strong>
            <span className="badge">{ALERT_STATE[going.state]}</span>
            {goingAt ? (
              <p>
                {route ? `${formatDistance(route.totalM)} by road from you` : pos.fix ? `${formatDistance(distanceMeters(pos.fix, goingAt))} in a straight line (no open road found)` : "Your own position is not known"}
                {` · near ${nearestPoi(goingAt)} · their position is from ${ago(going.now?.at ?? going.posAt ?? going.at)}`}
                {route && route.offM > 40 ? ` · about ${Math.round(route.offM / 10) * 10} m off the road` : ""}
              </p>
            ) : <p>No position came with the alert. Call them.</p>}
          </div>
          <div className="actions">
            {going.phone && <a className="btn" href={`tel:${going.phone.replace(/\s/g, "")}`}>Call</a>}
            {goingAt && <button type="button" className="btn" onClick={showRoute}>{route ? "Show the route" : "Show on the map"}</button>}
            {going.state === "acked"
              ? <button type="button" className="btn primary" onClick={() => send("alert.onway", { aid: going.id })}>Help is on the way</button>
              : <button type="button" className="btn primary" onClick={() => resolve(going)}>Resolved</button>}
          </div>
        </section>
      )}
      {shown.length > 0 && (
        <ul className="toasts" aria-live="polite">
          {shown.map((n, i) => (
            <li key={n.id} className={`toast toast-${n.level}`} onClick={() => showOnMap(n.ref)}>{n.text} <span className="faint">{clock(n.at)}</span>{" "}
              {onMap(n.ref) && <button type="button" className="link">Show on map</button>}
              <button type="button" className="link" onClick={(e) => { e.stopPropagation(); setToasts((t) => t.filter((x) => x.id !== n.id)); }}>OK</button>
              {i === 0 && shown.length > 1 && <button type="button" className="link" onClick={(e) => { e.stopPropagation(); setToasts([]); }}>Clear all</button>}
            </li>
          ))}
        </ul>
      )}

      <div className={bigMap ? "ops-body big" : "ops-body"}>
        <section className="ops-map" aria-label="Reserve map">
          <PocMap real marks={marks} roads={roads} areas={areas} focus={focus} fit={fit}
            line={auditing ? (trail && trail.length > 1 ? { path: trail } : null) : tab === "flags" && stretch.length > 1 ? { path: stretch } : route && route.path.length > 1 ? { path: route.path } : track.length > 1 ? { path: track } : null}
            onTap={(at) => { if (form) setPin(at); }} />
          <button type="button" className="btn map-size" aria-pressed={bigMap} onClick={() => setBigMap(!bigMap)}>{bigMap ? "Show the list" : "Bigger map"}</button>
          <div className="legend">
            <span><i className="lg m-veh" />Guest vehicle</span><span><i className="lg m-staff" />Staff</span><span><i className="lg m-alert" />Help alert</span><span><i className="lg m-rule" />Rule flag</span>
            <span><i className="lg m-closed" />Blocked</span><span><i className="lg m-caution" />Take care</span><span><i className="lg m-mine" />Not checked</span>
          </div>
        </section>

        <section className="ops-panel">
          <nav className="tabs" aria-label="Sections">{tabs.map(([id, label]) => <button key={id} type="button" className={tab === id ? "tab on" : "tab"} onClick={() => { setTab(id); setBigMap(false); }}>{label}</button>)}</nav>
          <div className="panel-scroll">
            {tab === "now" && (
              <>
                <h3>Help alerts</h3>
                {open.length === 0 && <p className="faint">No open help alerts.</p>}
                <ul className="rows">{open.map(alertCard)}</ul>
                {act && !form && (
                  <div className="actions">
                    <button type="button" className="btn" onClick={() => setForm({ kind: "log" })}>Log a help call</button>
                    <button type="button" className="btn" onClick={() => setForm({ kind: "file" })}>File a road report</button>
                  </div>
                )}
                {form?.kind === "log" && (
                  <form className="composer card" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); send("alert.log", { kind: f.get("kind"), party: f.get("party"), phone: f.get("phone"), note: f.get("note"), lat: pin?.lat, lng: pin?.lng }); closeForm(); }}>
                    <strong>A guest phoned, radioed or texted for help</strong>
                    <label htmlFor="lparty">Party</label><input id="lparty" name="party" type="text" required maxLength={80} />
                    <label htmlFor="lphone">Phone number</label><input id="lphone" name="phone" type="tel" maxLength={30} />
                    <label htmlFor="lkind">What is wrong</label><select id="lkind" name="kind">{(Object.keys(HELP_KINDS) as HelpKind[]).map((k) => <option key={k} value={k}>{HELP_KINDS[k]}</option>)}</select>
                    <label htmlFor="lnote">Note</label><input id="lnote" name="note" type="text" maxLength={280} />
                    <p className="faint">{pin ? `Place: near ${nearestPoi(pin)}.` : "Tap the map where they are, if you know."}</p>
                    <div className="actions"><button type="submit" className="btn primary">Log it. It is mine</button><button type="button" className="btn" onClick={closeForm}>Cancel</button></div>
                  </form>
                )}
                {form?.kind === "file" && (pin ? (
                  <FileReport at={pin} blocked={drawn.blocked} onPreview={(area, ids) => setPreview({ area, ids })} onCancel={closeForm}
                    onSubmit={(v) => { send("report.file", { ...v, lat: pin.lat, lng: pin.lng }); closeForm(); }} />
                ) : <p className="note">Tap the map where the problem is. <button type="button" className="link" onClick={closeForm}>Cancel</button></p>)}

                <h3>Road reports waiting ({waiting.length})</h3>
                {waiting.length === 0 && <p className="faint">Nothing waiting for a check.</p>}
                <ul className="rows">{waiting.map(reportCard)}</ul>
                <h3>On every guest's map ({verified.length})</h3>
                {verified.length === 0 && <p className="faint">No verified reports. Every road is open.</p>}
                <ul className="rows">{verified.map(reportCard)}</ul>
              </>
            )}

            {tab === "vehicles" && (
              <>
                {sel && (
                  <div className="card">
                    <button type="button" className="link" onClick={() => setVehicle(null)}>All vehicles</button>
                    <h2>{sel.name}</h2>
                    <p>{sel.vehicleReg || "No registration"} · {sel.people} people · {sel.stay === "lodge" ? `lodge guest${sel.lodge ? `, ${sel.lodge}` : ""}` : "day visitor"}</p>
                    {sel.pos ? <p>Last report {ago(sel.pos.at)} near {nearestPoi(sel.pos)}{sel.pos.kmh !== null ? ` · ${Math.round(sel.pos.kmh)} km/h` : ""}{sel.pos.offM !== null && sel.pos.offM > 40 ? ` · ${Math.round(sel.pos.offM)} m from the nearest road` : ""}</p> : <p className="faint">No position yet: the app is not open, or location is off.</p>}
                    <p className="faint">The line on the map is today's track ({track.length} points). It only grows while their app is open.</p>
                    {sel.phone && <a className="btn" href={`tel:${sel.phone.replace(/\s/g, "")}`}>Call {sel.phone}</a>}
                  </div>
                )}
                <h3>On the reserve ({onReserve.length} {onReserve.length === 1 ? "party" : "parties"},{" "}{onReserve.reduce((t, g) => t + (g.people ?? 0), 0)} people)</h3>
                <ul className="rows">
                  {onReserve.map((g) => {
                    const flagged = openFlags.filter((f) => f.userId === g.id).length;
                    return (
                      <li key={g.id}><button type="button" className={`row ${flagged ? "row-alert" : g.pos && Date.now() - g.pos.at < 120_000 ? "row-ok" : ""}${vehicle === g.id ? " sel" : ""}`} onClick={() => { setVehicle(g.id); if (g.pos) setFocus(g.pos); }}>
                        <span className="row-main"><span className="row-title">{g.name}</span><span className="badge">{g.vehicleReg || (g.stay === "lodge" ? "Lodge guest" : "Day visitor")}</span></span>
                        <span className="row-sub">{g.pos ? `Last report ${ago(g.pos.at)}${g.pos.kmh !== null ? ` · ${Math.round(g.pos.kmh)} km/h` : ""}` : g.byHand ? "Entered at the desk · no app" : "No position yet"}{flagged ? ` · ${flagged} rule ${flagged === 1 ? "flag" : "flags"}` : ""}</span>
                      </button></li>
                    );
                  })}
                </ul>
                {onReserve.length === 0 && <p className="faint">Nobody has signed up yet. Open the guest page and fill in the form.</p>}
                <h3>Staff</h3>
                <ul className="rows">{state.staff.filter((s) => s.role !== "wall").map((s) => <li key={s.id} className="row"><span className="row-title">{s.name}</span><span className="row-sub">{s.lastSeen ? `App last open ${ago(s.lastSeen)}` : "Never signed in"}{s.pos ? ` · position from ${ago(s.pos.at)}` : " · no position"}</span></li>)}</ul>
              </>
            )}

            {tab === "guests" && (
              <>
                <h3>Signed up today ({state.guests.length})</h3>
                <ul className="rows">
                  {state.guests.map((g) => (
                    <li key={g.id} className="card">
                      <div className="row-main"><strong>{g.name}</strong><span className="badge">{g.leftAt ? `Left ${clock(g.leftAt)}` : g.stay === "lodge" ? "Lodge guest" : "Day visitor"}</span></div>
                      <p>{g.people} people · {g.vehicleReg || "no registration"}{g.lodge ? ` · ${g.lodge}` : ""}{g.phone ? ` · ${g.phone}` : ""}</p>
                      <p className="faint">{g.byHand ? "Entered by hand at the desk" : `Filled in on their phone ${clock(g.createdAt)} · terms accepted`}{g.muted ? " · road reports switched off" : ""}</p>
                      {act && !g.leftAt && (
                        <div className="actions">
                          <button type="button" className="btn" onClick={() => send("guest.left", { uid: g.id })}>Mark as left</button>
                          {role === "manager" && <button type="button" className="btn" onClick={() => send("guest.mute", { uid: g.id, on: !g.muted })}>{g.muted ? "Allow road reports again" : "Switch off their road reports"}</button>}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {act && (
                  <form className="composer card" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); send("guest.add", { name: f.get("name"), phone: f.get("phone"), people: Number(f.get("people")) || 1, vehicleReg: f.get("reg"), stay: f.get("stay") }); e.currentTarget.reset(); }}>
                    <strong>Add a party by hand</strong>
                    <p className="faint">For guests with no phone, or who will not use the app.</p>
                    <label htmlFor="aname">Name</label><input id="aname" name="name" type="text" required maxLength={80} />
                    <label htmlFor="aphone">Phone number</label><input id="aphone" name="phone" type="tel" maxLength={30} />
                    <label htmlFor="apeople">People</label><input id="apeople" name="people" type="number" min={1} max={30} defaultValue={2} />
                    <label htmlFor="areg">Vehicle registration</label><input id="areg" name="reg" type="text" maxLength={20} />
                    <label htmlFor="astay">Visit</label><select id="astay" name="stay"><option value="day">Day visit</option><option value="lodge">Staying at a lodge</option></select>
                    <button type="submit" className="btn primary">Add</button>
                  </form>
                )}
              </>
            )}

            {tab === "flags" && (
              <>
                <p className="faint">The limit is {state.settings.speedLimit} km/h and guests may not leave the roads. A flag is raised only when a rule stays broken (10 s for speed, 20 s off the road) on a good GPS fix. It is for a person to look at: nothing happens automatically.</p>
                <p className="note">Off-road flags are only as good as the road map: a guest on a real track that is not drawn yet will be flagged.</p>
                {state.flags.length === 0 && <p className="faint">No flags.</p>}
                <ul className="rows">
                  {state.flags.map((f) => {
                    const open = flagOpen === f.id;
                    const g = state.guests.find((x) => x.id === f.userId);
                    const theirs = state.flags.filter((x) => x.userId === f.userId).length;
                    const during = stretch.filter((p) => p.at >= f.startAt && p.at <= f.endAt);
                    const metres = during.slice(1).reduce((m, p, i) => m + distanceMeters(during[i], p), 0);
                    const date = (t: number) => new Date(t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
                    return (
                    <li key={f.id} id={`c-flag:${f.id}`} className={`card ${f.outcome ? "" : "card-warn"}${open ? " open" : ""}`} onClick={() => { setFlagOpen(open ? null : f.id); setFocus({ lat: f.lat, lng: f.lng }); setVehicle(f.userId); }}>
                      <div className="row-main"><strong>{f.name}</strong><span className="badge">{f.kind === "speed" ? `${Math.round(f.peak)} km/h` : `${Math.round(f.peak)} m off the road`}</span></div>
                      <p>Near {nearestPoi(f)} · {date(f.startAt)}, {clock(f.startAt)}, for {Math.max(1, Math.round((f.endAt - f.startAt) / 1000))} s</p>
                      <p><button type="button" className="link" aria-expanded={open}>{open ? "Hide the details" : "Show the details"}</button></p>
                      {open && (
                        <>
                          <dl className="facts">
                            <dt>When</dt><dd>{date(f.startAt)}, {secOf(f.startAt)} to {secOf(f.endAt)}</dd>
                            <dt>What</dt><dd>{f.kind === "speed"
                              ? `Reached ${Math.round(f.peak)} km/h, ${Math.round(f.peak - state.settings.speedLimit)} over the limit of ${state.settings.speedLimit}${metres > 20 ? `, for about ${formatDistance(metres)}` : ""}`
                              : `Up to ${Math.round(f.peak)} m from the nearest road on our map`}</dd>
                            {g && <><dt>Vehicle</dt><dd>{g.vehicleReg || "No registration given"} · {g.people} {g.people === 1 ? "person" : "people"} · {g.stay === "lodge" ? `staying at ${g.lodge || "a lodge"}` : "day visitor"}</dd></>}
                            {g?.phone && <><dt>Phone</dt><dd><a href={`tel:${g.phone.replace(/\s/g, "")}`} onClick={(e) => e.stopPropagation()}>{g.phone}</a></dd></>}
                            {g && <><dt>Now</dt><dd>{g.leftAt ? `Left the reserve, ${date(g.leftAt)} at ${clock(g.leftAt)}` : g.pos ? `On the reserve, last report ${ago(g.pos.at)}` : "On the list, no position"}</dd></>}
                            <dt>Flags</dt><dd>{theirs === 1 ? "Their only flag" : `${theirs} flags for this party`}</dd>
                          </dl>
                          <p className="faint">{stretch.length > 1 ? "The line on the map is their route from a minute before to a minute after." : "No route is held for this time. Positions are deleted after two weeks."}</p>
                          {role === "manager" && <div className="actions"><button type="button" className="btn" onClick={(e) => { e.stopPropagation(); setWho(f.userId); setDay(dayOf(f.startAt)); setMoment(f.startAt); setTab("audit"); }}>Their movements that day</button></div>}
                        </>
                      )}
                      {f.outcome ? <p className="faint">{f.outcome} · {f.reviewedBy}</p> : act && (
                        <div className="actions" onClick={(e) => e.stopPropagation()}>{["Spoken to", "No action needed", "Not real: GPS or map error"].map((o) => <button key={o} type="button" className="btn" onClick={() => send("flag.review", { fid: f.id, outcome: o })}>{o}</button>)}</div>
                      )}
                    </li>
                    );
                  })}
                </ul>
              </>
            )}

            {tab === "lists" && (
              <>
                <h3>Morning: blocks to re-check ({stale.length})</h3>
                <p className="faint">Every verified report not looked at since the gate opened at 06:30. Nothing is removed by the clock.</p>
                <ul className="rows">{stale.map(reportCard)}</ul>
                {stale.length === 0 && <p className="faint">Nothing to re-check.</p>}
                <h3>Gate closing: still open</h3>
                <p>{open.length} help {open.length === 1 ? "alert" : "alerts"} · {waiting.length} {waiting.length === 1 ? "report" : "reports"} waiting · {verified.length} verified</p>
                {open.length > 0 && <p className="note warn">The day cannot be closed with a help alert open.</p>}
                <h3>Day visitors still on the reserve ({onReserve.filter((g) => g.stay === "day").length})</h3>
                <ul className="rows">{onReserve.filter((g) => g.stay === "day").map((g) => <li key={g.id} className="row"><span className="row-title">{g.name} · {g.vehicleReg}</span><span className="row-sub">{g.pos ? `Last report ${ago(g.pos.at)} near ${nearestPoi(g.pos)}` : "No position"}</span></li>)}</ul>
              </>
            )}

            {auditing && (
              <>
                <p className="faint">Where someone was, by the clock. Every position their app sent is kept with its time for two weeks, then deleted. The map shows the whole day as a line and the moment you pick as a ringed mark. Each look is written in the History.</p>
                <div className="composer card">
                  <label htmlFor="awho">Who</label>
                  <select id="awho" value={who} onChange={(e) => { setWho(e.target.value); setMoment(null); }}>
                    <option value="">Choose a guest or member of staff</option>
                    {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <div className="composer-row even">
                    <div><label htmlFor="aday">Day</label><input id="aday" type="date" value={day} min={dayOf(Date.now() - 14 * 86400_000)} max={dayOf(Date.now())} onChange={(e) => { setDay(e.target.value); setMoment(null); }} /></div>
                    <div><label htmlFor="atime">Time</label><input id="atime" type="time" step={1} value={secOf(asked)} onChange={(e) => { const t = new Date(`${day}T${e.target.value}`).getTime(); if (!Number.isNaN(t)) setMoment(t); }} /></div>
                  </div>
                  {trail && trail.length > 1 && (
                    <>
                      <label htmlFor="aslide">Move through the day: {secOf(trail[0].at)} to {secOf(trail[trail.length - 1].at)}</label>
                      <input id="aslide" type="range" min={0} max={trail.length - 1} value={Math.max(0, hit)} onChange={(e) => setMoment(trail[Number(e.target.value)].at)} />
                    </>
                  )}
                </div>
                {!who && <p className="faint">Choose someone to see their day.</p>}
                {who && !trail && <p className="faint">Loading…</p>}
                {who && trail && trail.length === 0 && <p className="note">Nothing was recorded for them on this day. Their app was not open inside the reserve, or location was off.</p>}
                {who && trail && trail.length > 0 && (
                  <div className={`card ${known ? "" : "card-warn"}`} role="status">
                    {known && before ? (
                      <>
                        <strong>At {secOf(asked)}: near {nearestPoi(before)}</strong>
                        <p>{before.kmh !== null ? `${Math.round(before.kmh)} km/h` : "Speed not known"}{before.offM !== null ? (before.offM > 40 ? ` · ${Math.round(before.offM)} m from the nearest road` : " · on a road") : ""}{before.acc !== null ? ` · accurate to ${Math.round(before.acc)} m` : ""}</p>
                        <p className="faint">Recorded at {secOf(before.at)}{asked > before.at ? `, ${span(asked - before.at)} before the time asked` : ""} · {before.lat.toFixed(5)}, {before.lng.toFixed(5)}</p>
                      </>
                    ) : (
                      <>
                        <strong>At {secOf(asked)}: no position was recorded</strong>
                        <p>{before ? `The last one before was at ${secOf(before.at)} (${span(asked - before.at)} earlier), near ${nearestPoi(before)}: the grey mark on the map.` : "Nothing had been recorded yet that day."}{after ? ` The next was at ${secOf(after.at)} (${span(after.at - asked)} later), near ${nearestPoi(after)}.` : ""}</p>
                        <p className="faint">A gap means their app was closed, location was off, or they were outside the reserve.</p>
                      </>
                    )}
                    <p className="faint">{trail.length} positions recorded this day, {secOf(trail[0].at)} to {secOf(trail[trail.length - 1].at)}.</p>
                  </div>
                )}
              </>
            )}

            {auditing && (
              <>
                <h3>Export for an investigation</h3>
                <form className="composer card" onSubmit={async (e: FormEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  const from = new Date(String(f.get("from"))).getTime(), to = new Date(String(f.get("to"))).getTime();
                  setExported("Preparing the file…");
                  try {
                    const r = await srv.call("/api/export", { reason: String(f.get("reason")), from, to, who: f.get("whose") === "one" ? [String(f.get("xwho"))] : null });
                    if (r.error) { setExported(r.error === "reason-needed" ? "Give a reason of at least 10 letters. It is recorded." : r.error === "bad-times" ? "The end must be after the start, and at most 15 days later." : r.error === "too-much" ? "That is too much for one file. Choose a shorter time or one person." : "That could not be exported."); return; }
                    const data = r as unknown as Exported;
                    if (data.rows.length === 0) { setExported("Nothing was recorded in that time, so there is no file. The request is still written in the History."); return; }
                    const a = document.createElement("a");
                    a.href = URL.createObjectURL(new Blob([toCsv(data)], { type: "text/csv" }));
                    a.download = `solio-movements-${dayOf(from)}-to-${dayOf(to)}.csv`;
                    a.click();
                    URL.revokeObjectURL(a.href);
                    setExported(`Downloaded ${data.rows.length} positions of ${data.people.length} ${data.people.length === 1 ? "person" : "people"}. It is written in the History with your name and the reason.`);
                  } catch { setExported("No connection: nothing was exported."); }
                }}>
                  <p className="faint">For a poaching or accident investigation. Downloads the recorded positions as a spreadsheet file, with names, vehicles and phone numbers. Every export is written in the History with your name and the reason. Only the last two weeks are held. The file leaves the app: keep it safe, and delete it when the matter is closed.</p>
                  <fieldset>
                    <legend>Whose movements</legend>
                    <label className="check"><input type="radio" name="whose" value="all" checked={!xone} onChange={() => setXone(false)} />Everyone recorded: guests and staff</label>
                    <label className="check"><input type="radio" name="whose" value="one" checked={xone} onChange={() => setXone(true)} />Only one person</label>
                    {xone && (
                      <select name="xwho" aria-label="Which person" required key={who} defaultValue={who}>
                        <option value="">Choose a guest or member of staff</option>
                        {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    )}
                  </fieldset>
                  <div className="composer-row even">
                    <div><label htmlFor="xfrom">From</label><input id="xfrom" name="from" type="datetime-local" required key={`f${day}`} defaultValue={localInput(dayStart)} /></div>
                    <div><label htmlFor="xto">To</label><input id="xto" name="to" type="datetime-local" required key={`t${day}`} defaultValue={localInput(Math.min(Date.now(), dayStart + 86400_000 - 60_000))} /></div>
                  </div>
                  <label htmlFor="xreason">Reason (it is recorded)</label>
                  <input id="xreason" name="reason" type="text" required minLength={10} maxLength={300} placeholder="For example: poaching investigation, 3 December" />
                  <button type="submit" className="btn primary">Download the export</button>
                  {exported && <p className="note" role="status">{exported}</p>}
                </form>
              </>
            )}

            {tab === "history" && <ul className="evs">{state.history.map((e, i) => <li key={i}><span>{clock(e.at)}</span> {e.who}: {e.text}</li>)}</ul>}

            {tab === "settings" && (
              <>
                <form className="composer card" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); send("settings.set", { phone: f.get("phone"), speedLimit: f.get("limit"), lastResort: f.get("last") }); }}>
                  <label htmlFor="sphone">The number guests call</label><input id="sphone" name="phone" type="tel" defaultValue={state.settings.phone} placeholder="Not set" />
                  <label htmlFor="slimit">Speed limit, km/h</label><input id="slimit" name="limit" type="number" min={10} max={120} defaultValue={state.settings.speedLimit} />
                  <label htmlFor="slast">Last resort for an unanswered help alert</label><input id="slast" name="last" type="text" defaultValue={state.settings.lastResort} />
                  <button type="submit" className="btn primary">Save</button>
                </form>
                <div className="card">
                  <strong>Practice alert</strong>
                  <p className="faint">Sends a clearly marked test to every staff phone. Use it for training, and weekly to check the phones do ring.</p>
                  <button type="button" className="btn" onClick={() => send("alert.practice")}>Send a practice alert</button>
                </div>
                <p className="faint">In this proof of concept nothing is pushed or sent by WhatsApp: each message appears inside the app, only while it is open. Escalation times are the spec's starting points and are not editable here.</p>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function FileReport(props: { at: LatLng; blocked: number[]; onPreview: (a: Area | null, ids: number[]) => void; onCancel: () => void; onSubmit: (v: Record<string, unknown>) => void }) {
  const [kind, setKind] = useState<ReportType>("tree");
  const [note, setNote] = useState("");
  return (
    <EffectForm at={props.at} blocked={props.blocked} askHow submit="File it, already verified" onPreview={props.onPreview} onSubmit={(v) => props.onSubmit({ ...v, kind, note })}>
      <strong>A problem you have found, near {nearestPoi(props.at)}</strong>
      <label>What is it<select value={kind} onChange={(e) => setKind(e.target.value as ReportType)}>{(Object.keys(REPORT_TYPES) as ReportType[]).map((k) => <option key={k} value={k}>{REPORT_TYPES[k]}</option>)}</select></label>
      <label>Note<input type="text" value={note} onChange={(e) => setNote(e.target.value)} maxLength={280} /></label>
      <p className="faint">Tap the map again to move the pin. <button type="button" className="link" onClick={props.onCancel}>Cancel</button></p>
    </EffectForm>
  );
}

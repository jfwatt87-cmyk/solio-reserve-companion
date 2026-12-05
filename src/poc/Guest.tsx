/**
 * PROOF OF CONCEPT — the guest's phone: the details form at sign-up, the map with verified reports,
 * "Report a problem", "I need help", and the position the phone shares while the page is open.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Poi } from "../data/pois";
import { distanceMeters, formatDistance, type LatLng } from "../lib/geo";
import { poseAlong } from "../lib/sim";
import { ago, beep, clock, signal, usePosition, useServer, type FeedItem, type Fix, type GuestState, type SignupForm } from "./api";
import { Brand, Cover } from "./Brand";
import { HELP_KINDS, REPORT_TYPES, type HelpKind, type ReportType } from "./edges";
import { NET, PocMap, drawFeed, driveTo, nearestPoi, type Mark } from "./PocMap";

const MY_STATE: Record<string, string> = {
  reported: "Sent", seen: "Seen by staff", warned: "Seen by staff · guests warned", verified: "Confirmed by Solio", cleared: "Cleared", dismissed: "Not needed, thank you",
};
const REFUSED: Record<string, string> = {
  muted: "Reports from this phone are switched off. If you need help, use “I need help” or call Solio.",
  outside: "That place is outside the reserve, so the report was not sent.",
  limit: "You have five reports open already. Staff will get to them.",
  taken: "This phone's sign-up could not be saved. Please fill in the form again.",
  terms: "The terms have to be accepted.",
};
/** The same test the app already uses before trusting a fix. */
const goodFix = (f: Fix | null) => !!f && f.acc <= 50 && Date.now() - f.at <= 15_000;
const TEST_DRIVE = NET.route("gate", "rhinogate");

type Sheet = null | "report" | "help" | "mine" | "tools" | { poi: Poi } | { item: FeedItem };

export default function Guest({ seat }: { seat: string }) {
  const srv = useServer<GuestState>(seat);
  const refused = srv.refused.find((r) => r.type === "signup");
  if (!srv.session) return <SignUp onSave={srv.signup} problem={refused ? REFUSED[refused.error] ?? "The form could not be saved." : null} />;
  return <GuestApp srv={srv} />;
}

function SignUp({ onSave, problem }: { onSave: (f: SignupForm) => void; problem: string | null }) {
  const [stay, setStay] = useState<"day" | "lodge">("day");
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    beep("soft"); // the first tap also unlocks sound for later alerts
    onSave({ name: String(f.get("name")).trim(), phone: String(f.get("phone")).trim(), people: Number(f.get("people")) || 1, vehicleReg: String(f.get("reg")).trim().toUpperCase(), stay, lodge: String(f.get("lodge") ?? "").trim() });
  };
  return (
    <div className="g g-form">
      <Cover title="Before you drive in" lead="Tell us who is in the vehicle." />
      <form className="composer" onSubmit={submit}>
        {problem && <p className="note warn" role="alert">{problem}</p>}
        <label htmlFor="name">Your name</label>
        <input id="name" name="name" type="text" required autoComplete="name" maxLength={80} />
        <label htmlFor="phone">Mobile number, with country code</label>
        <input id="phone" name="phone" type="tel" required autoComplete="tel" inputMode="tel" placeholder="+254 7…" pattern="\+?[0-9 \(\)\-]{7,20}" title="A phone number, for example +254 712 345 678" />
        <label htmlFor="people">People in the vehicle</label>
        <input id="people" name="people" type="number" required min={1} max={30} defaultValue={2} inputMode="numeric" />
        <label htmlFor="reg">Vehicle registration</label>
        <input id="reg" name="reg" type="text" required autoCapitalize="characters" autoComplete="off" maxLength={20} placeholder="KDA 123A" />
        <fieldset>
          <legend>Your visit</legend>
          <label className="check"><input type="radio" name="stay" checked={stay === "day"} onChange={() => setStay("day")} />Day visit</label>
          <label className="check"><input type="radio" name="stay" checked={stay === "lodge"} onChange={() => setStay("lodge")} />Staying at a lodge</label>
          {stay === "lodge" && <><label htmlFor="lodge">Which lodge?</label><input id="lodge" name="lodge" type="text" maxLength={60} /></>}
        </fieldset>
        <div className="terms">
          <p><strong>What this app shares.</strong> While you are inside Solio Game Reserve and this app is open, it shares your vehicle's position, speed and route with Solio's staff. That is for your safety, and so Solio can check its rules: 40 km/h, and stay on the roads.</p>
          <p>Nothing is shared outside the reserve. Your route is kept for 2 weeks for security, then deleted. Your name and number are deleted 2 weeks after you leave.</p>
          <p className="faint">Draft wording for the proof of concept. Not checked by a lawyer.</p>
        </div>
        <label className="check"><input type="checkbox" name="terms" required />I accept these terms</label>
        <button type="submit" className="btn primary big">Save and open the map</button>
      </form>
    </div>
  );
}

function GuestApp({ srv }: { srv: ReturnType<typeof useServer<GuestState>> }) {
  const { state, queue, send } = srv;
  const pos = usePosition();
  const [sheet, setSheet] = useState<Sheet>(null);
  const [mode, setMode] = useState<null | "place" | "me">(null); // what the next tap on the map means
  const [draft, setDraft] = useState<{ kind?: ReportType; at?: LatLng }>({});
  const [banners, setBanners] = useState<{ id: string; text: string; quiet?: boolean }[]>([]);
  const [sim, setSim] = useState<{ kmh: number; off: boolean } | null>(null);
  const [cut, setCut] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 5000); return () => clearInterval(t); }, []); // keeps "3 min ago" honest

  // ---- test drive (testing only): moves this phone along the Main Gate to Rhino Gate road
  const simM = useRef(0);
  useEffect(() => {
    if (!sim || !TEST_DRIVE) return;
    const t = setInterval(() => {
      simM.current = (simM.current + sim.kmh / 3.6) % TEST_DRIVE.totalM;
      const p = poseAlong(TEST_DRIVE.path, simM.current).pos;
      pos.set({ lat: p.lat + (sim.off ? 0.003 : 0), lng: p.lng, acc: 6, at: Date.now(), speed: sim.kmh / 3.6 });
    }, 1000);
    return () => clearInterval(t);
  }, [sim]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- share the position: every fix is kept, sent in a batch every 5 s, or later if there is no signal
  const buffer = useRef<Fix[]>([]);
  useEffect(() => { if (pos.fix && pos.fix.at > (buffer.current[buffer.current.length - 1]?.at ?? 0) + 900) buffer.current.push(pos.fix); }, [pos.fix]);
  useEffect(() => {
    const t = setInterval(() => { if (buffer.current.length) { send("pos", { fixes: buffer.current }); buffer.current = []; } }, 5000);
    return () => clearInterval(t);
  }, [send]);

  // ---- a banner and a sound when Solio confirms or clears something
  const known = useRef<Map<string, FeedItem> | null>(null);
  useEffect(() => {
    if (!state) return;
    const now = new Map(state.feed.map((f) => [f.id, f]));
    if (known.current) {
      const add: typeof banners = [];
      for (const f of state.feed) {
        const was = known.current.get(f.id);
        if (!was || was.state !== f.state) add.push({ id: `${f.id}-${f.state}`, text: `${f.state === "verified" ? "Confirmed by Solio" : "Reported, being checked by Solio"}: ${REPORT_TYPES[f.type].toLowerCase()} near ${nearestPoi(f)}${f.edgeIds.length ? ". The road is blocked" : ". Take care"}` });
      }
      for (const [id, f] of known.current) if (!now.has(id)) add.push({ id: `${id}-cleared`, quiet: true, text: `${REPORT_TYPES[f.type]} near ${nearestPoi(f)}: cleared` });
      if (add.length) { setBanners((b) => [...add, ...b].slice(0, 4)); beep(add.some((a) => !a.quiet) ? "alarm" : "soft"); }
    }
    known.current = now;
  }, [state?.feed]); // eslint-disable-line react-hooks/exhaustive-deps

  const feed = state?.feed ?? [];
  const drawn = useMemo(() => drawFeed(feed), [state?.feed]); // eslint-disable-line react-hooks/exhaustive-deps
  const pendingReports = queue.filter((o) => o.type === "report.create");
  const pendingAlert = queue.find((o) => o.type === "alert.create");
  const alert = state?.alert ?? null;
  const helpOpen = !!pendingAlert || (!!alert && alert.state !== "resolved");
  const fix = pos.fix;
  const poi = sheet && typeof sheet === "object" && "poi" in sheet ? sheet.poi : null;
  const drive = useMemo(() => (poi && fix ? { now: driveTo(fix, poi.nodeId, drawn.blocked), clear: driveTo(fix, poi.nodeId, []) } : null), [poi, fix?.lat, fix?.lng, drawn]); // eslint-disable-line react-hooks/exhaustive-deps

  const marks: Mark[] = [
    ...feed.map((f): Mark => ({ key: f.id, at: f, cls: f.edgeIds.length ? "m-closed" : "m-caution", text: "!", title: `${REPORT_TYPES[f.type]}: ${f.state === "verified" ? "confirmed by Solio" : "being checked by Solio"}`, onClick: () => setSheet({ item: f }) })),
    ...(state?.reports ?? []).filter((r) => ["reported", "seen"].includes(r.state)).map((r): Mark => ({ key: r.id, at: r, cls: "m-mine", text: "?", title: `Your report: ${MY_STATE[r.state].toLowerCase()}`, onClick: () => setSheet("mine") })),
    ...(draft.at ? [{ key: "draft", at: draft.at, cls: "m-draft", text: "", title: "The place you are reporting" }] : []),
    ...(fix ? [{ key: "me", at: fix, cls: "m-me", text: "", title: "You are here" }] : []),
  ];

  const onTap = (at: LatLng) => {
    if (mode === "place") { setDraft((d) => ({ ...d, at })); setMode(null); setSheet("report"); }
    if (mode === "me") { setSim(null); pos.set({ ...at, acc: 10, at: Date.now() }); setMode(null); }
  };
  const raise = (kind: HelpKind) => { send("alert.create", { kind, lat: fix?.lat, lng: fix?.lng, acc: fix?.acc, posAt: fix?.at }); setDraft({}); setSheet("help"); };
  const phone = state?.settings.phone ?? "";
  const sms = `Solio help: ${state?.me.name ?? "a guest"} needs help${fix ? ` at ${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)}` : ""}.`;

  const helpText = pendingAlert ? { head: "Not sent yet, no signal. Trying again.", tone: "warn" }
    : alert?.state === "sent" ? { head: "Sent to Solio. Waiting for staff.", tone: "warn" }
    : alert?.state === "acked" ? { head: `Solio has seen your alert${alert.owner ? `: ${alert.owner}` : ""}`, tone: "ok" }
    : alert?.state === "onway" ? { head: `Help is on the way${alert.owner ? `: ${alert.owner}` : ""}`, tone: "ok" }
    : alert?.state === "resolved" ? { head: "Closed by Solio", tone: "ok" } : null;

  return (
    <div className="g">
      <header className="topbar">
        <Brand sub="Game Reserve" />
        <div className={srv.online ? "status-chip" : "status-chip off"} role="status">
          <i className="status-dot" />
          {srv.online ? `Updated ${clock(srv.lastOk)}` : srv.lastOk ? `No signal · showing ${clock(srv.lastOk)}` : "No signal yet"}
          {queue.filter((o) => o.type !== "pos").length > 0 && <span> · {queue.filter((o) => o.type !== "pos").length} waiting to send</span>}
        </div>
        <p className="g-who"><strong>{state?.me.name ?? srv.session?.signup?.name}</strong> · {srv.session?.sent ? "Your details are saved with Solio" : "Details saved on this phone, not sent yet"}</p>
      </header>

      {helpOpen && helpText && (
        <button type="button" className={`g-help-bar tone-${helpText.tone}`} onClick={() => setSheet("help")}>Help alert · {helpText.head} · Open</button>
      )}
      {srv.refused.filter((r) => r.type !== "signup" && r.type !== "pos").slice(-1).map((r) => (
        <p key={r.at} className="g-banner warn" role="alert">{REFUSED[r.error] ?? "That could not be sent."} <button type="button" className="link" onClick={srv.dismissRefused}>OK</button></p>
      ))}
      {banners.map((b) => (
        <p key={b.id} className={b.quiet ? "g-banner" : "g-banner strong"} role="status">{b.text} <button type="button" className="link" onClick={() => setBanners((x) => x.filter((y) => y.id !== b.id))}>OK</button></p>
      ))}
      {mode && <p className="g-banner hint">{mode === "place" ? "Tap the map where the problem is." : "Tap the map where you are."} <button type="button" className="link" onClick={() => { setMode(null); if (mode === "place") setSheet("report"); }}>Cancel</button></p>}

      <PocMap marks={marks} roads={drawn.roads} areas={drawn.areas} line={drive?.now ? { path: drive.now.path } : null}
        onTap={onTap} onPoi={(p) => { if (!mode) setSheet({ poi: p }); }} />

      <nav className="g-actions" aria-label="Actions">
        <button type="button" className="btn" onClick={() => { setDraft({}); setSheet("report"); }}>Report a problem</button>
        <button type="button" className="btn" onClick={() => setSheet("mine")}>My reports{(state?.reports.length ?? 0) + pendingReports.length > 0 ? ` (${(state?.reports.length ?? 0) + pendingReports.length})` : ""}</button>
        <button type="button" className="btn danger" onClick={() => setSheet("help")}>I need help</button>
        <button type="button" className="btn quiet" onClick={() => setSheet("tools")}>Test tools</button>
      </nav>

      {sheet && !mode && (
        <div className="sheet" role="dialog" aria-modal="true">
          <button type="button" className="link close" onClick={() => setSheet(null)}>Close</button>

          {sheet === "report" && !draft.kind && (
            <>
              <h2>What is the problem?</h2>
              <div className="choices">{(Object.keys(REPORT_TYPES) as ReportType[]).map((k) => <button key={k} type="button" className="btn big" onClick={() => setDraft({ kind: k, at: undefined })}>{REPORT_TYPES[k]}</button>)}</div>
              <p className="faint">Solio's staff check every report. Other guests see it once staff have confirmed it.</p>
            </>
          )}
          {sheet === "report" && draft.kind && (
            <form className="composer" onSubmit={(e) => {
              e.preventDefault();
              const at = draft.at ?? fix!;
              send("report.create", { kind: draft.kind, note: String(new FormData(e.currentTarget).get("note") ?? ""), lat: at.lat, lng: at.lng, acc: draft.at ? 0 : fix!.acc });
              setDraft({}); setSheet("mine");
            }}>
              <h2>{REPORT_TYPES[draft.kind]}</h2>
              <div className="stuck">
                <span>Are you stuck?</span>
                <button type="button" className="btn danger" onClick={() => raise("stuck")}>Yes, I need help</button>
              </div>
              <p><strong>Where is it?</strong> {draft.at ? `The place you tapped, near ${nearestPoi(draft.at)}.` : goodFix(fix) ? `Where you are now, near ${nearestPoi(fix!)}.` : "Your position is not good enough to use. Choose the place on the map."}</p>
              <button type="button" className="btn" onClick={() => { setMode("place"); }}>{draft.at ? "Choose a different place" : "Choose the place on the map"}</button>
              <label htmlFor="note">A short note (optional)</label>
              <input id="note" name="note" type="text" maxLength={280} autoComplete="off" placeholder="Across the whole track" />
              <button type="submit" className="btn primary big" disabled={!draft.at && !goodFix(fix)}>Send the report</button>
            </form>
          )}

          {sheet === "mine" && (
            <>
              <h2>My reports</h2>
              {pendingReports.length + (state?.reports.length ?? 0) === 0 && <p className="faint">You have not reported anything.</p>}
              <ul className="rows">
                {pendingReports.map((o) => <li key={o.id} className="row row-warn"><span className="row-title">{REPORT_TYPES[o.kind as ReportType]}</span><span className="row-sub">Not sent yet. It goes as soon as there is signal, with the time and place you reported it.</span></li>)}
                {state?.reports.map((r) => <li key={r.id} className={`row ${r.state === "verified" ? "row-alert" : r.state === "reported" ? "" : "row-ok"}`}><span className="row-title">{REPORT_TYPES[r.type]} near {nearestPoi(r)}</span><span className="row-sub">{MY_STATE[r.state] ?? r.state} · reported {ago(r.at)}</span></li>)}
              </ul>
            </>
          )}

          {sheet === "help" && !helpOpen && alert?.state !== "resolved" && (
            <>
              <h2>What has happened?</h2>
              <div className="choices">{(Object.keys(HELP_KINDS) as HelpKind[]).map((k) => (
                <button key={k} type="button" className="btn big danger" onClick={() => { if (window.confirm(`Send a help alert to Solio: ${HELP_KINDS[k].toLowerCase()}?`)) raise(k); }}>{HELP_KINDS[k]}</button>
              ))}</div>
              <p className="faint">This alerts Solio's staff. It is not an emergency service.</p>
            </>
          )}
          {sheet === "help" && (helpOpen || alert?.state === "resolved") && helpText && (
            <div className="help">
              <h2 className={`tone-${helpText.tone}`}>{helpText.head}</h2>
              {alert?.state !== "resolved" && <p><strong>Stay in your vehicle.</strong></p>}
              {alert?.state === "sent" && Date.now() - alert.at > 180_000 && <p className="note warn">Nobody has answered for 3 minutes. Call Solio now.</p>}
              {pendingAlert && <p>Your phone will keep trying. A call or a text message may get through where the app cannot.</p>}
              {alert?.state !== "resolved" && (
                <div className="actions">
                  {phone ? <a className="btn primary" href={`tel:${phone.replace(/\s/g, "")}`}>Call Solio · {phone}</a> : <span className="faint">Solio's phone number is not set yet (a manager sets it under Settings).</span>}
                  {phone && <a className="btn" href={`sms:${phone.replace(/\s/g, "")}?&body=${encodeURIComponent(sms)}`}>Send as a text message</a>}
                </div>
              )}
              {alert && alert.state !== "resolved" && (alert.guest_note
                ? <p className="faint">You told Solio: “{alert.guest_note}”. They will close the alert when they have spoken to you.</p>
                : <button type="button" className="btn" onClick={() => send("alert.note", { aid: alert.id, text: "We got out, no help needed" })}>We no longer need help</button>)}
              {alert?.state === "resolved" && <button type="button" className="btn" onClick={() => setSheet(null)}>Back to the map</button>}
            </div>
          )}

          {poi && (
            <>
              <h2>{poi.name}</h2>
              {!fix ? <p>Turn on location, or set where you are under Test tools, to see the distance.</p>
                : drive?.now ? <p><strong>{formatDistance(drive.now.totalM)} by road.</strong>{drive.clear && drive.now.totalM - drive.clear.totalM > 100 ? ` This goes round a blocked road (${formatDistance(drive.now.totalM - drive.clear.totalM)} further).` : ""}</p>
                : <p className="note warn">There is no way there by road just now: a road on the way is blocked.</p>}
            </>
          )}

          {typeof sheet === "object" && "item" in sheet && (
            <>
              <h2>{REPORT_TYPES[sheet.item.type]}</h2>
              <p>{sheet.item.state === "verified" ? "Confirmed by Solio" : "Reported, being checked by Solio"} · {ago(sheet.item.at)}. {sheet.item.edgeIds.length ? "The road is blocked." : "Take care here."}</p>
              {fix && <p className="faint">{formatDistance(distanceMeters(fix, sheet.item))} from you in a straight line.</p>}
              <button type="button" className="btn" onClick={() => { send("report.gone", { rid: sheet.item.id }); setSheet(null); }}>It's gone now</button>
              <p className="faint">This tells Solio's staff. Only they can clear it.</p>
            </>
          )}

          {sheet === "tools" && (
            <>
              <h2>Test tools</h2>
              <p className="faint">For testing the proof of concept. None of this is in the real app.</p>
              <p>Position: {pos.source === "gps" ? `from this phone's GPS, accurate to ${Math.round(fix?.acc ?? 0)} m` : pos.source === "manual" ? "set by hand" : "none"}{fix?.speed !== undefined ? ` · ${Math.round(fix.speed * 3.6)} km/h` : ""}</p>
              <div className="actions">
                <button type="button" className="btn" onClick={() => { setMode("me"); setSheet(null); }}>Set where I am on the map</button>
                {pos.source === "manual" && <button type="button" className="btn" onClick={() => { setSim(null); pos.set(null); }}>Use the phone's GPS</button>}
              </div>
              <h3>Test drive, Main Gate towards Rhino Gate</h3>
              <div className="actions">
                {[30, 60].map((kmh) => <button key={kmh} type="button" className={sim?.kmh === kmh ? "btn primary" : "btn"} onClick={() => setSim({ kmh, off: sim?.off ?? false })}>{kmh} km/h</button>)}
                <button type="button" className={sim?.off ? "btn primary" : "btn"} disabled={!sim} onClick={() => sim && setSim({ ...sim, off: !sim.off })}>Leave the road</button>
                <button type="button" className="btn" disabled={!sim} onClick={() => setSim(null)}>Stop</button>
              </div>
              <h3>Signal</h3>
              <button type="button" className={cut ? "btn primary" : "btn"} aria-pressed={cut} onClick={() => { signal.cut = !cut; setCut(!cut); }}>{cut ? "No signal (pretending). Tap to reconnect" : "Pretend there is no signal"}</button>
              <h3>This phone</h3>
              <button type="button" className="btn" onClick={() => { if (window.confirm("Forget this guest on this phone? Their entry stays with Solio.")) srv.logout(); }}>Sign up as a different guest</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

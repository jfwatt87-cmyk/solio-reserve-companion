/**
 * PROOF OF CONCEPT — the phone's side of the local server (tools/poc/server.ts).
 * Everything a person does is saved on the phone first and sent when it can be: the queue below is
 * what makes "not sent yet" true when shown, for guests and for staff.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Effect, HelpKind, ReportType } from "./edges";

export interface Fix { lat: number; lng: number; acc: number; at: number; speed?: number }
export interface Op { id: string; at: number; type: string; [k: string]: unknown }
export interface SignupForm { name: string; phone: string; people: number; vehicleReg: string; stay: "day" | "lodge"; lodge: string }
interface Session { id?: string; token: string; signup?: SignupForm & { at: number }; sent?: boolean }

export interface FeedItem { id: string; type: ReportType; state: "verified" | "warned"; effect: Effect; lat: number; lng: number; radius: number | null; edgeIds: number[]; at: number }
export interface Ev { at: number; who: string; text: string }
export interface Pos { lat: number; lng: number; acc: number | null; at: number; kmh: number | null; offM: number | null }
interface Base { now: number; speed: number; settings: { phone: string; speedLimit: number; lastResort: string }; me: { id: string; name: string; role: string; muted: boolean }; feed: FeedItem[] }
export interface GuestState extends Base {
  reports: { id: string; type: ReportType; note: string; lat: number; lng: number; at: number; state: string }[];
  alert: { id: string; kind: HelpKind; state: "sent" | "acked" | "onway" | "resolved"; at: number; owner: string | null; guest_note: string | null } | null;
}
export interface StaffReport {
  id: string; type: ReportType; note: string; lat: number; lng: number; acc: number | null; state: string; effect: Effect | null; radius: number | null; edgeIds: number[];
  reporter: string | null; seenBy: string | null; verifiedBy: string | null; at: number; receivedAt: number; seenAt: number | null; verifiedAt: number | null;
  recheckAt: number | null; closedAt: number | null; also: number; gone: number; events: Ev[];
}
export interface StaffAlert {
  id: string; kind: HelpKind; note: string; lat: number | null; lng: number | null; acc: number | null; posAt: number | null; party: string; phone: string | null;
  state: "sent" | "acked" | "onway" | "resolved"; practice: boolean; ownerId: string | null; owner: string | null; loggedBy: string | null; at: number; receivedAt: number;
  ackedAt: number | null; onwayAt: number | null; resolvedAt: number | null; resolveNote: string | null; guestNote: string | null; now: Pos | null;
  rang?: { name: string; ok: boolean }[]; events: Ev[];
}
export interface GuestRow {
  id: string; name: string; phone: string | null; people: number; vehicleReg: string; stay: "day" | "lodge"; lodge: string; createdAt: number; leftAt: number | null;
  muted: boolean; byHand: boolean; termsAt: number | null; lastSeen: number | null; pos: Pos | null;
}
export interface Flag { id: number; userId: string; name: string; kind: "speed" | "offroad"; startAt: number; endAt: number; peak: number; lat: number; lng: number; reviewedBy: string | null; outcome: string | null }
export interface StaffState extends Base {
  staff: { id: string; name: string; role: string; lastSeen: number | null; pos: Pos | null }[];
  guests: GuestRow[]; reports: StaffReport[]; alerts: StaffAlert[]; flags: Flag[];
  notices: { id: number; at: number; level: "alarm" | "nudge" | "info"; text: string; ref: string }[];
  history: (Ev & { kind: string; ref: string })[];
}

/** Testing only: "pretend there is no signal". While set, nothing is sent or fetched, exactly as with a dead network. */
export const signal = { cut: false };
// crypto.randomUUID only exists on https or localhost; a phone on the local network gets plain http.
const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
const uuid = () => hex(16);
const load = <T,>(key: string): T | null => { try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; } };
const save = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage full or blocked: the open page still works */ } };

/** `seat` keeps a guest and a member of staff apart on one computer (and ?seat=2 gives a second guest). */
export function useServer<S extends Base>(seat: string) {
  const key = `solio-poc-${seat}`;
  const [session, setSessionState] = useState<Session | null>(() => load<Session>(key));
  const [queue, setQueueState] = useState<Op[]>(() => load<Op[]>(`${key}-queue`) ?? []);
  const [state, setState] = useState<S | null>(() => load<S>(`${key}-state`));
  const [lastOk, setLastOk] = useState<number>(() => load<number>(`${key}-ok`) ?? 0);
  const [online, setOnline] = useState(false);
  const [refused, setRefused] = useState<{ type: string; error: string; at: number }[]>([]);
  const sessionRef = useRef(session), queueRef = useRef(queue), busy = useRef(false);

  const setSession = useCallback((s: Session | null) => { sessionRef.current = s; setSessionState(s); if (s) save(key, s); else localStorage.removeItem(key); }, [key]);
  const setQueue = useCallback((q: Op[]) => { queueRef.current = q; setQueueState(q); save(`${key}-queue`, q); }, [key]);

  const call = useCallback(async (path: string, body?: unknown) => {
    if (signal.cut) throw new Error("no signal (test switch)");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000); // a stalled signal must not hold the queue for ever
    try {
      const r = await fetch(path, {
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal: ctl.signal,
        headers: { "content-type": "application/json", ...(sessionRef.current ? { authorization: `Bearer ${sessionRef.current.token}` } : {}) },
      });
      // The dev server answers 5xx (or an HTML page) when the local server is not running: that is "no signal", not a refusal.
      if (r.status >= 500 || !(r.headers.get("content-type") ?? "").includes("json")) throw new Error("unreachable");
      return { status: r.status, ...(await r.json()) } as { status: number; ok?: boolean; error?: string; [k: string]: unknown };
    } finally { clearTimeout(timer); }
  }, []);

  /** Send what is waiting, oldest first, then fetch what this person is allowed to see. */
  const sync = useCallback(async () => {
    const s = sessionRef.current;
    if (!s || busy.current) return;
    busy.current = true;
    try {
      if (s.signup && !s.sent) {
        const r = await call("/api/signup", { id: s.id, token: s.token, terms: true, ...s.signup });
        if (r.status !== 200) { setRefused((x) => [...x, { type: "signup", error: r.error ?? "refused", at: Date.now() }]); setSession(null); return; }
        setSession({ ...s, sent: true });
      }
      while (queueRef.current.length) {
        const op = queueRef.current[0];
        const r = await call("/api/op", op);
        if (r.status === 401) { setSession(null); return; }
        if (!r.ok) setRefused((x) => [...x.slice(-4), { type: op.type, error: r.error ?? "refused", at: Date.now() }]);
        setQueue(queueRef.current.filter((o) => o.id !== op.id));
      }
      const r = await call("/api/state");
      if (r.status === 401) { setSession(null); return; }
      setState(r as unknown as S); save(`${key}-state`, r);
      setLastOk(Date.now()); save(`${key}-ok`, Date.now());
      setOnline(true);
    } catch { setOnline(false); } finally { busy.current = false; }
  }, [call, key, setQueue, setSession]);

  useEffect(() => {
    if (!session) return;
    void sync();
    const t = setInterval(() => void sync(), 3000);
    return () => clearInterval(t);
  }, [session?.token, sync]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Queue an action. Returns its id, which is also the id of whatever it creates. */
  const send = useCallback((type: string, rest: Record<string, unknown> = {}) => {
    const op: Op = { id: uuid(), at: Date.now(), type, ...rest };
    // Positions pile up fast with no signal: keep the newest 400 batches (about half an hour) and every other action.
    const q = [...queueRef.current, op];
    const pos = q.filter((o) => o.type === "pos");
    setQueue(pos.length > 400 ? q.filter((o) => o.type !== "pos" || o !== pos[0]) : q);
    void sync();
    return op.id;
  }, [setQueue, sync]);

  const signup = useCallback((form: SignupForm) => {
    setSession({ id: uuid(), token: hex(32), signup: { ...form, at: Date.now() } });
  }, [setSession]);

  const login = useCallback(async (username: string, pin: string): Promise<string | null> => {
    try {
      const r = await call("/api/login", { username, pin });
      if (r.status !== 200) return r.error === "locked" ? "Too many wrong PINs. Wait five minutes." : "Wrong name or PIN.";
      setSession({ token: r.token as string, sent: true });
      return null;
    } catch { return "Cannot reach the server. Is `npm run poc` running?"; }
  }, [call, setSession]);

  const logout = useCallback(() => { setSession(null); setQueue([]); setState(null); localStorage.removeItem(`${key}-state`); }, [key, setQueue, setSession]);
  const dismissRefused = useCallback(() => setRefused([]), []);

  return { session, state, queue, online, lastOk, refused, dismissRefused, send, signup, login, logout, call };
}

// ---- small shared things -----------------------------------------------------------------------
export const clock = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
export const ago = (t: number, now = Date.now()) => {
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min ago` : `${Math.floor(m / 1440)} ${m < 2880 ? "day" : "days"} ago`;
};

let audio: AudioContext | null = null;
/** A short tone. Browsers only allow sound after the person has tapped something, which signing in is. */
export function beep(kind: "alarm" | "soft") {
  try {
    audio ??= new AudioContext();
    const tones = kind === "alarm" ? [880, 660, 880] : [520];
    tones.forEach((hz, i) => {
      const o = audio!.createOscillator(), g = audio!.createGain();
      o.frequency.value = hz; o.connect(g); g.connect(audio!.destination);
      const t = audio!.currentTime + i * 0.22;
      g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      o.start(t); o.stop(t + 0.2);
    });
  } catch { /* no sound available: the banner still shows */ }
}

/** The phone's own position where the browser allows it (https or localhost), else whatever the page sets by hand. */
export function usePosition() {
  const [fix, setFix] = useState<Fix | null>(null);
  const [source, setSource] = useState<"gps" | "manual" | "none">("none");
  const manual = useRef(false);
  useEffect(() => {
    if (!("geolocation" in navigator) || !window.isSecureContext) return;
    const id = navigator.geolocation.watchPosition(
      (p) => { if (manual.current) return; setSource("gps"); setFix({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, at: p.timestamp, speed: p.coords.speed ?? undefined }); },
      () => { /* refused or unavailable: the page offers "tap the map" instead */ },
      { enableHighAccuracy: true, maximumAge: 5000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, []);
  const set = useCallback((f: Fix | null) => { manual.current = !!f; setSource(f ? "manual" : "none"); setFix(f); }, []);
  return { fix, source, set };
}

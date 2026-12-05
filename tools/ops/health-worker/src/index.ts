/**
 * Solio health check: a Cloudflare Worker on a timer (every 5 minutes).
 *
 * It does three jobs with one call to the database's public.health():
 *   1. keeps the free Supabase project awake (a free project with no activity for a week is paused);
 *   2. watches the database size against the free plan's 500 MB;
 *   3. checks the escalation timer is still running, because help alerts depend on it.
 * When something is wrong it posts to ALERT_URL: on the first failure, then once an hour, and once on recovery.
 *
 * Settings (wrangler.toml / `wrangler secret put`):
 *   SUPABASE_URL        https://<project>.supabase.co
 *   SUPABASE_ANON_KEY   the project's public (anon) key. health() gives away nothing private.
 *   ALERT_URL           where to POST {"text": "..."}; a Telegram bot's sendMessage address works
 *   ALERT_CHAT          optional: Telegram chat id, sent as chat_id
 *   STATE               optional KV namespace, so an alert is sent on change, not every 5 minutes
 *
 * Not deployed yet. Deploy to Solio's Cloudflare account, never as a workers.dev address with secrets in the repo.
 */
export interface Health { ok?: boolean; dbMb?: number; tickAgeS?: number | null; roadSegments?: number; openAlerts?: number }

export const LIMITS = { warnMb: 350, limitMb: 500, tickStaleS: 180, minRoadSegments: 1000 };

/** What is wrong, in plain words. Empty = healthy. `h` is null when the database did not answer. */
export function judge(h: Health | null, error?: string): string[] {
  if (!h || h.ok !== true) return [`The database did not answer the health check${error ? ` (${error})` : ""}. Help alerts and reports cannot be saved.`];
  const out: string[] = [];
  if ((h.dbMb ?? 0) >= LIMITS.warnMb) out.push(`The database is ${h.dbMb} MB of the free plan's ${LIMITS.limitMb} MB. Past the limit it stops accepting new help alerts. Move to the paid plan or reduce what is kept.`);
  if (h.tickAgeS === null || h.tickAgeS === undefined) out.push("The escalation timer has never run. Help alerts will ring once and never be chased. Switch on pg_cron in the project.");
  else if (h.tickAgeS > LIMITS.tickStaleS) out.push(`The escalation timer last ran ${Math.round(h.tickAgeS / 60)} min ago. Help alerts are not being chased.`);
  if ((h.roadSegments ?? 0) < LIMITS.minRoadSegments) out.push("The road data is not loaded. Every position counts as off the road and reports cannot block a road.");
  return out;
}

/** Whether to send, given what was sent last. Says so on the first failure, hourly while it lasts, and on recovery. */
export function decide(problems: string[], last: { text: string; at: number } | null, now: number): string | null {
  const text = problems.join("\n");
  if (!text) return last?.text ? "Solio: back to normal." : null;
  if (!last || last.text !== text || now - last.at >= 3600_000) return `Solio needs attention:\n${text}`;
  return null;
}

interface KV { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> }
interface Env { SUPABASE_URL: string; SUPABASE_ANON_KEY: string; ALERT_URL?: string; ALERT_CHAT?: string; STATE?: KV }

async function check(env: Env): Promise<{ health: Health | null; problems: string[]; sent: string | null }> {
  let health: Health | null = null, error: string | undefined;
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/health`, {
      method: "POST", body: "{}", signal: AbortSignal.timeout(15_000),
      headers: { apikey: env.SUPABASE_ANON_KEY, authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, "content-type": "application/json" },
    });
    if (r.ok) health = (await r.json()) as Health; else error = `status ${r.status}`;
  } catch (e) { error = e instanceof Error ? e.message : String(e); }

  const problems = judge(health, error);
  const now = Date.now();
  const lastRaw = env.STATE ? await env.STATE.get("last") : null;
  // with no KV every failing run alerts: noisy, but never silent
  const last = lastRaw ? (JSON.parse(lastRaw) as { text: string; at: number }) : null;
  const sent = decide(problems, last, now);
  if (sent && env.ALERT_URL) {
    await fetch(env.ALERT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: sent, ...(env.ALERT_CHAT ? { chat_id: env.ALERT_CHAT } : {}) }) });
  }
  if (sent && env.STATE) await env.STATE.put("last", JSON.stringify({ text: problems.join("\n"), at: now }));
  return { health, problems, sent };
}

export default {
  async scheduled(_event: unknown, env: Env): Promise<void> { await check(env); },
  /** Opening the Worker's address runs the check once and shows the result (no secrets in it). */
  async fetch(_req: Request, env: Env): Promise<Response> {
    const { health, problems } = await check(env);
    return new Response(JSON.stringify({ healthy: problems.length === 0, problems, health }, null, 2), { status: problems.length ? 503 : 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  },
};

// HTTP API handlers: POST /api/ingest (prober → DB) and GET /api/status (page ← DB).

import {
  Env,
  IncomingCheck,
  IncomingSpeedtest,
  LatestCheck,
  MonitorGroup,
  MonitorRow,
  monitorRetired,
  proberSilent,
  activateSubscriber,
  bumpDailyCounter,
  confirmSubscriber,
  countPendingSince,
  getControl,
  getSubscriberByConfirmToken,
  getSubscriberByEmail,
  getSubscriberByUnsubToken,
  insertCheck,
  internetDown,
  markIncidentLoud,
  insertSpeedtest,
  latestSpeedtestTs,
  latestCheck,
  listMonitors,
  openIncident,
  resolveIncidents,
  rollbackPendingSubscriber,
  setControl,
  startIncident,
  unsubscribeByToken,
  upsertMonitor,
  upsertPendingSubscriber,
} from "./db";
import { type AlertEvent, liveSpeedThreshold, notify, notifyLowSpeed, sendConfirmEmail, sendWelcomeEmail } from "./alerts";
import { constantTimeEqualString } from "@aswincloud/auth";
import { getSession, ssoConfigured } from "./auth";
import {
  dayBuckets,
  latencySeries,
  recentIncidents,
  speedSummary,
  uptimePct24h,
  uptimePctDays,
} from "./stats";

// The single Durable Object instance that links to the home agent.
function agentLink(env: Env): DurableObjectStub {
  return env.AGENT_LINK.get(env.AGENT_LINK.idFromName("home"));
}

const json = (data: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });

// Apply one incoming check: record it, and open/close incidents + fire alerts on a
// state transition. Shared so the cron watchdog can reuse the same logic.
//
// A service that drops while the home internet is down is a symptom, not news:
// its incident is opened `silent` (no alerts either way). If it's still down once
// the internet is back, it's a real service outage, so it's promoted and alerted.
//
// Alerts are sent before returning unless `defer` is given: then each one is
// handed over as a function to run later, once the caller has finished its own
// writes (see handleIngest).
export async function applyCheck(
  env: Env,
  monitor: MonitorRow,
  up: boolean,
  latencyMs: number | null,
  ts: number,
  source: "prober" | "watchdog",
  defer?: (send: () => Promise<void>) => void,
): Promise<void> {
  const alert = async (ev: AlertEvent) => {
    const send = () => notify(env, monitor, ev);
    if (defer) defer(send);
    else await send();
  };
  const prev = await latestCheck(env.DB, monitor.id);
  await insertCheck(env.DB, monitor.id, ts, up, latencyMs, source);

  const wasUp = prev ? prev.up === 1 : true; // assume up before first data point
  const isService = monitor.grp !== "internet";
  // A "down" written by the cron watchdog means no heartbeat arrived, which is
  // not the same as a failed check: the alert says so.
  const noData = source === "watchdog";
  if (!up) {
    const existing = await openIncident(env.DB, monitor.id);
    if (!existing) {
      // up → down: open an incident. Also covers "already down, but no incident
      // is open": a monitor that was retired while down (its incident closed by
      // the watchdog) and is now being reported again, still down.
      const silent = isService && (await internetDown(env.DB));
      // Only the request that really opened it alerts (see startIncident).
      const opened = await startIncident(env.DB, monitor.id, ts, silent);
      if (opened && !silent) await alert({ kind: "down", since: ts, noData });
    } else if (!wasUp && isService && existing.silent && !(await internetDown(env.DB))) {
      // still down: it was silenced by an internet outage that has since ended,
      // so the service is genuinely broken on its own — alert now.
      if (await markIncidentLoud(env.DB, existing.id)) {
        await alert({ kind: "down", since: existing.started_at, noData });
      }
    }
  } else if (!wasUp) {
    // down → up: resolve the open incident.
    const existing = await openIncident(env.DB, monitor.id);
    if (existing && (await resolveIncidents(env.DB, monitor.id, ts)) && !existing.silent) {
      await alert({
        kind: "recovered",
        since: existing.started_at,
        durationMs: ts - existing.started_at,
      });
    }
  }
}

// Input limits for the authenticated ingest endpoints. Generous for real
// monitors, small enough that a buggy or compromised agent can't bloat D1 or the
// public /api/status payload.
const MAX_ID_LEN = 64;
const MAX_TEXT_LEN = 255;
const MAX_REASONABLE = 1e7; // upper bound for a latency (ms) or a speed (Mbps)

const validText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
// JSON can carry 1e999 (→ Infinity) and negatives; neither is a measurement.
const validNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_REASONABLE;

// POST /api/ingest — authenticated batch heartbeat from the prober.
export async function handleIngest(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!env.INGEST_TOKEN || !constantTimeEqualString(token, env.INGEST_TOKEN)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }

  let body: { checks?: IncomingCheck[] } | null;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, { status: 400 });
  }
  const incoming = body?.checks;
  if (!Array.isArray(incoming)) {
    return json({ error: "missing checks[]" }, { status: 400 });
  }

  const now = Date.now();
  let accepted = 0;
  // Alerts wait until every check in the batch is recorded, and then go out in
  // the background. Sent inline, one slow provider (up to SEND_TIMEOUT_MS per
  // alert) held up the checks behind it and the reply itself, and the prober
  // gives up on a push after 15s: the rest of the batch could go unrecorded.
  const alerts: Array<() => Promise<void>> = [];
  const groupOf = (c: IncomingCheck): MonitorGroup => (c?.group === "internet" ? "internet" : "service");
  // Internet monitors first, so services in the same batch see the fresh line state.
  const checks = [...incoming].sort((a, b) => Number(groupOf(b) === "internet") - Number(groupOf(a) === "internet"));
  for (const c of checks) {
    if (!c || typeof c.up !== "boolean" || !validText(c.id, MAX_ID_LEN)) continue;
    // Every text column is NOT NULL and ends up on the public page, so an entry
    // with a missing/non-string/oversized field is skipped like any other
    // malformed one (binding `undefined` would otherwise fail the whole batch
    // part-way through with a 500).
    if (!validText(c.name, MAX_TEXT_LEN) || !validText(c.type, MAX_ID_LEN) || !validText(c.target, MAX_TEXT_LEN)) continue;
    const monitor: MonitorRow = {
      id: c.id,
      name: c.name,
      type: c.type,
      target: c.target,
      created_at: now,
      grp: groupOf(c),
      display: validText(c.display, MAX_TEXT_LEN) ? c.display : null,
    };
    await upsertMonitor(env.DB, monitor, now);
    const latency = validNumber(c.latency_ms) ? Math.round(c.latency_ms) : null;
    await applyCheck(env, monitor, c.up, latency, now, "prober", (send) => alerts.push(send));
    accepted++;
  }
  if (alerts.length) ctx.waitUntil(Promise.allSettled(alerts.map((send) => send())));
  return json({ ok: true, accepted });
}

// POST /api/speedtest — authenticated speed sample from the home speed agent.
export async function handleSpeedtest(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!env.INGEST_TOKEN || !constantTimeEqualString(token, env.INGEST_TOKEN)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }

  let body: IncomingSpeedtest | null;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, { status: 400 });
  }
  if (!body || !validNumber(body.download_mbps) || !validNumber(body.upload_mbps)) {
    return json({ error: "download_mbps and upload_mbps required" }, { status: 400 });
  }

  const ts = Date.now();
  await insertSpeedtest(env.DB, ts, {
    download_mbps: body.download_mbps,
    upload_mbps: body.upload_mbps,
    ping_ms: validNumber(body.ping_ms) ? body.ping_ms : null,
    server: validText(body.server, MAX_TEXT_LEN) ? body.server : null,
    isp: validText(body.isp, MAX_TEXT_LEN) ? body.isp : null,
  });
  // Fan out a low-speed alert to confirmed subscribers if this sample is below
  // the threshold (throttled inside notifyLowSpeed). In the background: the
  // sample is stored, and the agent's reply must not wait on one email per
  // subscriber. notifyLowSpeed logs its own send failures; this catches the rest.
  ctx.waitUntil(notifyLowSpeed(env, body.download_mbps, body.upload_mbps, ts).catch((err) => console.error("low-speed alert failed", err)));
  return json({ ok: true });
}

// ---- low-speed email subscriptions (public, double opt-in) -------------------

// Shape check for an address: something@domain.tld, one "@", and none of the
// characters that mean something else in an address header. Plain string
// operations in linear time (the previous regex could backtrack polynomially on
// crafted input).
const MAX_EMAIL_LEN = 254;
// Whitespace and control characters, plus the RFC 5322 "specials" that build
// display names, groups and lists ("name<addr>", "a,b"). Mail providers parse
// those forms, so accepting them would let one mailbox be written many ways,
// each counted as a different subscriber.
const EMAIL_FORBIDDEN = '<>()[],;:"\\';
function looksLikeEmail(v: string): boolean {
  if (v.length === 0 || v.length > MAX_EMAIL_LEN) return false;
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false; // control characters and space
    if (v[i].trim() === "") return false; // any other whitespace character
    if (EMAIL_FORBIDDEN.includes(v[i])) return false;
  }
  const at = v.indexOf("@");
  if (at <= 0 || at !== v.lastIndexOf("@")) return false;
  const domain = v.slice(at + 1);
  // a dot with at least one character on each side
  const dot = domain.indexOf(".", 1);
  return dot !== -1 && dot < domain.length - 1;
}
const SUBSCRIBE_WINDOW_MS = 60_000; // rate-limit window
const SUBSCRIBE_MAX_PER_WINDOW = 5; // max new pending subscribes per window (anti-abuse)
// Per-address gap between confirmation emails. Without it, repeating the request
// for one (not yet confirmed) address re-sent the email every time, so the form
// could be used to flood someone else's inbox within the global limit above.
export const CONFIRM_RESEND_GAP_MS = 5 * 60_000;
// Ceiling on confirmation emails per UTC day, across all addresses. The sign-up
// form is public and shares its email account (and that account's sending
// quota) with the outage alerts, so it must not be able to use the quota up.
export const CONFIRM_DAILY_MAX = 40;

const randToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");

const escapeHtml = (v: string) =>
  v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

// A tiny HTML page for the confirm/unsubscribe link landings (GET in a browser).
// With `action`, the page shows a button that POSTs the token back: the link in
// the email only ever *shows* this page, so software that merely fetches links
// (mail security scanners, link previews) can't confirm or unsubscribe anyone.
function landingPage(
  title: string,
  body: string,
  action?: { path: string; token: string; label: string },
  status = 200,
): Response {
  const button = action
    ? `<form method="post" action="${escapeHtml(action.path)}"><input type="hidden" name="token" value="${escapeHtml(action.token)}"><button type="submit">${escapeHtml(action.label)}</button></form>`
    : `<a href="/">Go to status page →</a>`;
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · aswincloud status</title>
<style>body{font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#0b0b0f;color:#f2f2f7;display:grid;place-items:center;min-height:100vh;margin:0}
.box{max-width:420px;text-align:center;padding:32px;border:1px solid #26262f;border-radius:14px;background:#15151c}
h1{font-size:19px;margin:0 0 10px}p{color:#9a9aa6;font-size:14px;margin:0 0 20px}form{margin:0}
a,button{display:inline-block;background:#f2f2f7;color:#14151a;text-decoration:none;font:inherit;font-size:13px;font-weight:600;padding:9px 16px;border:0;border-radius:8px;cursor:pointer}</style>
<div class="box"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>${button}</div></html>`;
  // These URLs carry a subscriber's token: keep them out of caches, search
  // indexes and Referer headers.
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
    },
  });
}

// A mistyped or outdated page address (anything outside /api that isn't a static
// file ends up at the Worker): a small page with a way back, not a JSON error.
export function notFoundPage(): Response {
  return landingPage("Page not found", "There is nothing at this address.", undefined, 404);
}

// The token for a confirm/unsubscribe request: the query string (the emailed
// link, and RFC 8058 one-click POSTs from mail providers) or, for the button on
// the landing page, the form body.
async function linkToken(req: Request): Promise<string> {
  const fromQuery = new URL(req.url).searchParams.get("token");
  if (fromQuery) return fromQuery;
  if (req.method !== "POST") return "";
  try {
    const v = (await req.formData()).get("token");
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

// POST /api/subscribe { email } — creates a PENDING subscriber + sends a confirm
// email. Nothing is delivered to the address until they click confirm (double
// opt-in), so this endpoint can't be used to mail-bomb arbitrary addresses.
export async function handleSubscribe(req: Request, env: Env): Promise<Response> {
  if (!env.RESEND_API_KEY || !env.ALERT_FROM) {
    return json({ error: "email_not_configured" }, { status: 503 });
  }
  let body: { email?: unknown } | null;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, { status: 400 });
  }
  const email = (typeof body?.email === "string" ? body.email : "").trim().toLowerCase();
  if (!looksLikeEmail(email)) {
    return json({ error: "invalid_email" }, { status: 400 });
  }

  const existing = await getSubscriberByEmail(env.DB, email);
  const now = Date.now();

  // If the requester is signed in AND subscribing their OWN verified email, the
  // session already proves they own it — skip double opt-in and activate directly.
  const sessionEmail = (await getSession(req, env))?.toLowerCase();
  if (sessionEmail && sessionEmail === email) {
    if (existing && existing.status === "active") return json({ ok: true, status: "active" });
    const unsubToken = existing?.unsub_token ?? randToken();
    await activateSubscriber(env.DB, email, unsubToken, now);
    await sendWelcomeEmail(env, email, unsubToken);
    return json({ ok: true, status: "active" });
  }

  // Otherwise: double opt-in. Already active → don't re-send anything; respond the
  // same as a fresh request so the endpoint doesn't leak who's already subscribed.
  if (existing && existing.status === "active") {
    return json({ ok: true, status: "pending" });
  }
  // Still pending and mailed moments ago (created_at is refreshed on every send):
  // same response, but no second email and the link already sent stays valid.
  if (existing && now - existing.created_at < CONFIRM_RESEND_GAP_MS) {
    return json({ ok: true, status: "pending" });
  }

  // Rate-limit new pending subscribes (protects the Resend quota from abuse).
  const recent = await countPendingSince(env.DB, now - SUBSCRIBE_WINDOW_MS);
  if (recent >= SUBSCRIBE_MAX_PER_WINDOW) {
    return json({ error: "rate_limited" }, { status: 429 });
  }
  if ((await bumpDailyCounter(env.DB, "confirm_mails", now)) > CONFIRM_DAILY_MAX) {
    return json({ error: "rate_limited" }, { status: 429 });
  }

  // Always mint a fresh confirm token; keep the existing unsub token if any so a
  // prior unsubscribe link (e.g. from an earlier active stint) stays meaningful.
  const confirmToken = randToken();
  const unsubToken = existing?.unsub_token ?? randToken();
  await upsertPendingSubscriber(env.DB, email, confirmToken, unsubToken, now);
  if (!(await sendConfirmEmail(env, email, confirmToken))) {
    // The email provider refused or didn't answer. Saying "check your inbox"
    // would leave the visitor waiting for a message that was never sent, and
    // the row just written would make their next attempts (for the length of
    // the resend gap) do nothing at all. Put things back and say so. The daily
    // counter above stays bumped, so failures can't be used to hammer the
    // provider either.
    await rollbackPendingSubscriber(env.DB, email, confirmToken, existing);
    return json({ error: "send_failed" }, { status: 502 });
  }
  return json({ ok: true, status: "pending" });
}

// PATCH /api/subscribe/threshold { mbps } — set the low-speed alert threshold.
// Session-gated (owner only). Stored in the `control` table so it takes effect
// without a redeploy; liveSpeedThreshold() reads it.
export async function handleSetThreshold(req: Request, env: Env): Promise<Response> {
  const email = await getSession(req, env);
  if (!email) return json({ error: "unauthorized" }, { status: 401 });
  let body: { mbps?: number } | null;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, { status: 400 });
  }
  const mbps = Number(body?.mbps);
  if (!Number.isFinite(mbps) || mbps <= 0 || mbps > 100000) {
    return json({ error: "invalid_mbps" }, { status: 400 });
  }
  await setControl(env.DB, "speed_alert_mbps", String(Math.round(mbps)));
  return json({ ok: true, mbps: Math.round(mbps) });
}

// /api/subscribe/confirm — activate a pending subscriber.
//   GET  ?token=…  shows a "Confirm" button (changes nothing)
//   POST           activates and sends the welcome email
export async function handleSubscribeConfirm(req: Request, env: Env): Promise<Response> {
  const token = await linkToken(req);
  if (!token) return landingPage("Invalid link", "This confirmation link is missing its token.");
  const expired = () => landingPage("Link expired", "This confirmation link is invalid or already used.");
  const already = () => landingPage("Already confirmed ✓", "This subscription is already active. Nothing more to do.");

  if (req.method !== "POST") {
    const sub = await getSubscriberByConfirmToken(env.DB, token);
    if (!sub) return expired();
    if (sub.status === "active") return already();
    return landingPage(
      "Confirm your subscription",
      `Get an email at ${sub.email} if the home internet speed drops below the alert threshold.`,
      { path: "/api/subscribe/confirm", token, label: "Confirm subscription" },
    );
  }

  const row = await confirmSubscriber(env.DB, token, Date.now());
  if (!row) return expired();
  // Only the request that actually activated the row sends the welcome email.
  if (!row.activated) return already();
  await sendWelcomeEmail(env, row.email, row.unsub_token);
  return landingPage("You're subscribed ✓", "You'll get an email if the home internet speed drops below the alert threshold.");
}

// /api/subscribe/unsubscribe — remove a subscriber.
//   GET  ?token=…  shows an "Unsubscribe" button (changes nothing)
//   POST           removes the subscriber; also the target of the one-click
//                  List-Unsubscribe header on every alert email (RFC 8058)
export async function handleUnsubscribe(req: Request, env: Env): Promise<Response> {
  const token = await linkToken(req);
  if (!token) return landingPage("Invalid link", "This unsubscribe link is missing its token.");
  const gone = () => landingPage("Already removed", "That subscription was already removed (or the link is invalid).");

  if (req.method !== "POST") {
    const sub = await getSubscriberByUnsubToken(env.DB, token);
    if (!sub) return gone();
    return landingPage("Unsubscribe?", `Stop sending speed alerts to ${sub.email}.`, {
      path: "/api/subscribe/unsubscribe",
      token,
      label: "Unsubscribe",
    });
  }

  const email = await unsubscribeByToken(env.DB, token);
  if (!email) return gone();
  return landingPage("Unsubscribed", "You won't receive any more speed alerts. You can re-subscribe anytime.");
}

const COOLDOWN_MS = 2 * 60 * 1000; // min gap between on-demand tests

function bearer(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

// Decide whether a request is allowed to trigger an action. Two ways in:
//   1. signed session cookie (owner)         — the normal path (sign-in button)
//   2. legacy CONTROL_TOKEN bearer           — server-side fallback (curl/cron)
async function authorize(
  req: Request,
  env: Env,
): Promise<{ ok: boolean; via: "session" | "token" | null }> {
  if (await getSession(req, env)) return { ok: true, via: "session" };
  if (env.CONTROL_TOKEN && constantTimeEqualString(bearer(req), env.CONTROL_TOKEN)) return { ok: true, via: "token" };
  return { ok: false, via: null };
}

// GET /api/can-test — is THIS visitor signed in as owner? (uncached, per-session)
// Also returns the signed-in email (so the UI can prefill the subscribe field and
// skip opt-in for it) and the live alert threshold (so the owner can edit it).
export async function handleCanTest(req: Request, env: Env): Promise<Response> {
  const sessionEmail = await getSession(req, env);
  const ok = !!sessionEmail || (!!env.CONTROL_TOKEN && constantTimeEqualString(bearer(req), env.CONTROL_TOKEN));
  const via = sessionEmail ? "session" : ok ? "token" : null;
  const [linked, threshold, lastSpeedTs] = await Promise.all([
    agentLink(env)
      .fetch("https://do/connected")
      .then((r) => r.json() as Promise<{ connected: boolean }>)
      .catch(() => ({ connected: false })),
    liveSpeedThreshold(env),
    // Owner only: what the page watches after "Test now" to see the new sample
    // land (one index lookup; /api/status is edge-cached and can't show it).
    ok ? latestSpeedtestTs(env.DB) : null,
  ]);
  return json(
    {
      canTest: ok,
      via,
      agentOnline: linked.connected,
      ssoConfigured: ssoConfigured(env),
      email: sessionEmail ?? null,
      speedThreshold: threshold,
      lastSpeedTs,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

// POST /api/control-check — verify a legacy owner control token (manual unlock).
export async function handleControlCheck(req: Request, env: Env): Promise<Response> {
  const ok = !!env.CONTROL_TOKEN && constantTimeEqualString(bearer(req), env.CONTROL_TOKEN);
  return json({ ok }, { status: ok ? 200 : 401 });
}

// POST /api/request-test — trigger an on-demand speed test. Authorized via session,
// home-IP, or token; rate-limited; pushed to the agent over its WebSocket (no poll).
export async function handleRequestTest(req: Request, env: Env): Promise<Response> {
  const { ok } = await authorize(req, env);
  if (!ok) return json({ error: "unauthorized" }, { status: 401 });

  const now = Date.now();
  const lastReq = Number((await getControl(env.DB, "test_requested_at")) ?? 0);
  if (now - lastReq < COOLDOWN_MS) {
    const retryInSec = Math.ceil((COOLDOWN_MS - (now - lastReq)) / 1000);
    return json({ error: "cooldown", retryInSec }, { status: 429 });
  }

  // Push the command down the agent's live socket.
  const pushed = await agentLink(env)
    .fetch("https://do/push", { method: "POST", body: JSON.stringify({ cmd: "run", at: now }) })
    .then((r) => r.ok)
    .catch(() => false);
  if (!pushed) return json({ error: "agent_offline" }, { status: 503 });

  await setControl(env.DB, "test_requested_at", String(now));
  return json({ ok: true, requestedAt: now });
}

// GET /api/agent-ws — the home agent opens its persistent link here. The agent
// sends INGEST_TOKEN as a Bearer header; `?token=` is still accepted so agents
// built before that change keep working (a URL ends up in logs, a header doesn't).
export async function handleAgentWs(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const token = bearer(req) || (url.searchParams.get("token") ?? "");
  if (!env.INGEST_TOKEN || !constantTimeEqualString(token, env.INGEST_TOKEN)) {
    return new Response("unauthorized", { status: 401 });
  }
  return agentLink(env).fetch("https://do/connect", req);
}

// GET /api/status — public snapshot the page polls. Cached 120s at the edge.
//
// `?fresh=1` from the signed-in owner (or the control token) skips the cached
// copy and rebuilds it. The page asks for that once an on-demand speed test has
// finished: the cached snapshot can be up to two minutes old, so the new result
// used to stay invisible and the "Test now" button gave up waiting for it. For
// everyone else the parameter is ignored, so it can't be used to force D1 reads.
export async function handleStatus(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const cache = caches.default;
  const url = new URL(req.url);
  const cacheKey = new Request(new URL("/api/status", url).toString(), { method: "GET" });
  const fresh = url.searchParams.get("fresh") === "1" && (await authorize(req, env)).ok;
  const hit = fresh ? undefined : await cache.match(cacheKey);
  if (hit) return hit;

  const now = Date.now();
  const monitors = await listMonitors(env.DB);

  const lasts = new Map<string, LatestCheck | null>();
  for (const m of monitors) lasts.set(m.id, await latestCheck(env.DB, m.id));
  const proberAlive = monitors.some((m) => !proberSilent(lasts.get(m.id) ?? null, now));

  const out = [];
  for (const m of monitors) {
    const last = lasts.get(m.id) ?? null;
    // Removed from the prober's config: not listed, and not part of the headline.
    // (Only a monitor with no recent row can be retired, so the incident lookup
    // is skipped for every monitor that is reporting normally.)
    if (monitorRetired(last, now, proberAlive, false) && !(await openIncident(env.DB, m.id))) continue;
    // Stale = the prober has gone quiet (nothing recent, or only the cron
    // watchdog's fill-in rows since).
    const stale = proberSilent(last, now);
    // Effective current state: down if stale (covers a dead prober) or last was down.
    const currentUp = last ? last.up === 1 && !stale : false;
    const [u24, u7, u30, buckets, spark] = await Promise.all([
      uptimePct24h(env.DB, m.id, now),
      uptimePctDays(env.DB, m.id, 7, now),
      uptimePctDays(env.DB, m.id, 30, now),
      dayBuckets(env.DB, m.id, now),
      latencySeries(env.DB, m.id, now),
    ]);
    out.push({
      id: m.id,
      name: m.name,
      group: m.grp,
      // A `display` label replaces type · target so private hosts/ports stay off the page.
      type: m.display ? null : m.type,
      target: m.display ? null : m.target,
      display: m.display,
      up: currentUp,
      stale,
      last_checked: last?.ts ?? null,
      last_latency_ms: last?.up === 1 ? last.latency_ms : null,
      uptime: { d1: u24, d7: u7, d30: u30 },
      days: buckets,
      latency: spark,
    });
  }

  const [incidents, speed] = await Promise.all([
    recentIncidents(env.DB, now),
    speedSummary(env.DB, now),
  ]);

  // Overall: "major" only when the home internet itself is down (everything behind
  // it is unreachable anyway); a service failing on its own is "partial".
  const total = out.length;
  const upCount = out.filter((m) => m.up).length;
  const lineDown = out.some((m) => m.group === "internet" && !m.up);
  const overall =
    total === 0 ? "unknown" : lineDown || upCount === 0 ? "major" : upCount === total ? "operational" : "partial";

  const res = json(
    { generated_at: now, overall, monitors: out, incidents, speed },
    // Must be >= the frontend's REFRESH_MS (60s) or the entry expires just
    // before every poll and the cache never returns a hit. 120s keeps D1
    // rows-read well inside the free tier (each miss reads ~1-2k rows).
    { headers: { "cache-control": "public, max-age=120" } },
  );
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

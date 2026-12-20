// Worker entry: fetch() router for /api/* + scheduled() cron watchdog.
// Static assets (the page) are served by Cloudflare before the Worker runs,
// per the `assets.run_worker_first` config — so only /api/* reaches here.

import {
  Env,
  LatestCheck,
  MonitorRow,
  RETENTION_MS,
  rollupDaily,
  pruneOldDailyStats,
  WATCHDOG_FILL_MS,
  insertWatchdogFill,
  listMonitors,
  latestCheck,
  openIncident,
  proberChecksPerMinute,
  proberSilent,
  resolveIncident,
  pruneOldChecks,
  pruneOldSpeedtests,
  prunePendingSubscribers,
  PENDING_SUBSCRIBER_TTL_MS,
} from "./db";
import {
  applyCheck,
  handleAgentWs,
  handleCanTest,
  handleControlCheck,
  handleIngest,
  handleRequestTest,
  handleSpeedtest,
  handleStatus,
  handleSetThreshold,
  handleSubscribe,
  handleSubscribeConfirm,
  handleUnsubscribe,
} from "./api";
import { handleFeed } from "./feed";
import { handleCallback, handleLogin, handleLogout, handleProviders } from "./auth";

export { AgentLink } from "./agent-link";

// Endpoints a signed-in browser session can act on. The session cookie is
// SameSite=Lax, which already keeps it off cross-site POST/PATCH; refusing a
// foreign Origin outright is a second, independent check. Requests with no
// Origin header (curl, cron, the control token) are unaffected.
const SESSION_ACTIONS = new Set(["/api/request-test", "/api/subscribe", "/api/subscribe/threshold"]);

function crossOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  return origin !== null && origin !== url.origin;
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;

  if (SESSION_ACTIONS.has(p) && req.method !== "GET" && crossOrigin(req, url)) {
    return new Response(JSON.stringify({ error: "cross-origin request refused" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  }

  if (p === "/api/ingest" && req.method === "POST") return handleIngest(req, env);
  if (p === "/api/speedtest" && req.method === "POST") return handleSpeedtest(req, env);
  if (p === "/api/agent-ws") return handleAgentWs(req, env);
  if (p === "/api/can-test" && req.method === "GET") return handleCanTest(req, env);
  if (p === "/api/control-check" && req.method === "POST") return handleControlCheck(req, env);
  if (p === "/api/request-test" && req.method === "POST") return handleRequestTest(req, env);
  // HEAD is what many uptime checkers and `curl -I` send; the runtime drops the body.
  if (p === "/api/status" && (req.method === "GET" || req.method === "HEAD")) return handleStatus(req, env, ctx);

  // Recent incidents as an Atom feed (public, edge-cached like /api/status).
  if (p === "/api/feed.xml" && (req.method === "GET" || req.method === "HEAD")) return handleFeed(req, env, ctx);

  // Low-speed email subscriptions (public; double opt-in)
  if (p === "/api/subscribe" && req.method === "POST") return handleSubscribe(req, env);
  // GET shows a page with a button; only the POST changes anything.
  if (p === "/api/subscribe/confirm" && (req.method === "GET" || req.method === "POST")) return handleSubscribeConfirm(req, env);
  if (p === "/api/subscribe/unsubscribe" && (req.method === "GET" || req.method === "POST")) return handleUnsubscribe(req, env);
  if (p === "/api/subscribe/threshold" && req.method === "PATCH") return handleSetThreshold(req, env);

  // Sign-in via the central OAuth broker (Google / GitHub / Microsoft)
  if (p === "/api/auth/providers" && req.method === "GET") return handleProviders(req, env);
  if (p === "/api/auth/login") return handleLogin(req, env);
  if (p === "/api/auth/callback") return handleCallback(req, env);
  if (p === "/api/auth/logout") return handleLogout(req);

  if (p === "/api/health") {
    return new Response("ok", { headers: { "content-type": "text/plain" } });
  }

  // Anything else under /api is a 404; non-api routes never reach the Worker.
  return new Response(JSON.stringify({ error: "not found" }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
}

// Baseline headers for everything the Worker itself returns (JSON, redirects and
// the small confirm/unsubscribe pages). The static page gets the same set from
// public/_headers. A handler's own value for a header wins.
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
};

function withSecurityHeaders(res: Response): Response {
  // A WebSocket upgrade must be passed through untouched.
  if (res.status === 101 || res.webSocket) return res;
  const out = new Response(res.body, res); // re-wrap: cached/DO responses are immutable
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!out.headers.has(k)) out.headers.set(k, v);
  }
  return out;
}

export default {
  // An unexpected failure (e.g. D1 briefly unavailable) answers with the same
  // JSON error shape as every other API error instead of an opaque platform
  // error page; details go to the Worker logs only.
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return withSecurityHeaders(await route(req, env, ctx));
    } catch (err) {
      console.error("unhandled error", req.method, new URL(req.url).pathname, err);
      return withSecurityHeaders(
        new Response(JSON.stringify({ error: "internal error" }), {
          status: 500,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        }),
      );
    }
  },

  // Cron: every minute. Watchdog for dead probers + retention.
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const now = Date.now();
    // Each step stands alone: one failing (a D1 hiccup, one odd monitor) must
    // not cancel the ones after it. Without this, an error in the watchdog loop
    // also skipped the rollup and every prune for that minute.
    const step = async (name: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        console.error(`cron step failed: ${name}`, err);
      }
    };

    let monitors: MonitorRow[] = [];
    await step("list monitors", async () => {
      monitors = await listMonitors(env.DB);
    });
    // Newest check per monitor, read up front: whether the prober is alive at
    // all (reporting anything) decides how a silent monitor is treated.
    const lasts = new Map<string, LatestCheck | null>();
    await step("latest checks", async () => {
      for (const m of monitors) lasts.set(m.id, await latestCheck(env.DB, m.id));
    });
    const proberAlive = monitors.some((m) => lasts.has(m.id) && !proberSilent(lasts.get(m.id) ?? null, now));
    for (const m of monitors) {
      if (!lasts.has(m.id)) continue; // its read failed; try again next minute
      await step(`watchdog ${m.id}`, () => watchdog(env, m, lasts.get(m.id) ?? null, now, proberAlive));
    }

    // Fold the last minute of checks into daily_stats before pruning, so the
    // aggregate history is never missing rows that retention is about to drop.
    let rolledUp = false;
    await step("rollup", async () => {
      await rollupDaily(env.DB);
      rolledUp = true;
    });
    // Raw checks that were never folded in must not be pruned.
    if (rolledUp) await step("prune checks", () => pruneOldChecks(env.DB, now - RETENTION_MS));
    await step("prune speedtests", () => pruneOldSpeedtests(env.DB, now - RETENTION_MS));
    await step("prune daily stats", () => pruneOldDailyStats(env.DB, now));
    await step("prune pending subscribers", () => prunePendingSubscribers(env.DB, now - PENDING_SUBSCRIBER_TTL_MS));
  },
};

// Minimum spacing between two watchdog rows for one monitor (the cron fires
// every 60s; this only guards against a duplicate or early invocation).
const WATCHDOG_MIN_GAP_MS = 45_000;
// Ceiling on fill-in rows per monitor per tick (a prober checking every 10s).
const WATCHDOG_MAX_ROWS_PER_TICK = 6;

// One monitor's share of the cron tick, for when the prober has gone quiet.
//   last check up    → record a synthetic "down" through applyCheck, which opens
//                      the incident and alerts: a dead prober/server surfaces as
//                      an outage instead of a silent green.
//   last check down  → keep recording "down" at the prober's own rate. Uptime % and the day
//                      bar are computed from check counts, so without these rows
//                      a three-hour silence weighed the same as a single failed
//                      check while the page and the incident both said "down".
async function watchdog(
  env: Env,
  m: MonitorRow,
  last: LatestCheck | null,
  now: number,
  proberAlive: boolean,
): Promise<void> {
  if (!last || !proberSilent(last, now)) return;
  if (last.up === 1) {
    await applyCheck(env, m, false, null, now, "watchdog");
    return;
  }
  if (now - last.ts < WATCHDOG_MIN_GAP_MS) return;
  const incident = await openIncident(env.DB, m.id);
  if (!incident) return;
  if (now - incident.started_at <= WATCHDOG_FILL_MS) {
    // As many rows as the prober would have sent this minute (two at the default
    // 30s interval), so silent time weighs the same as probed time. The rate is
    // read from the ten minutes before the outage began.
    const rate = await proberChecksPerMinute(env.DB, m.id, incident.started_at);
    const count = Math.min(WATCHDOG_MAX_ROWS_PER_TICK, Math.max(1, Math.round(rate)));
    await insertWatchdogFill(env.DB, m.id, now, count);
    return;
  }
  // Silent for the whole fill window while the prober reports other monitors:
  // this one was removed from the prober's config (or renamed). Close its
  // incident quietly. Left open it would sit on the page as "ongoing" for good,
  // and an open incident on a removed *internet* monitor would keep every
  // service outage classed as "during an internet outage", i.e. never alerted.
  // /api/status stops listing the monitor shortly after (monitorRetired).
  if (proberAlive) await resolveIncident(env.DB, incident.id, now);
}

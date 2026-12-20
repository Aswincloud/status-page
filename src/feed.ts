// GET /api/feed.xml — recent incidents as an Atom feed, so outages can be
// followed from a feed reader (or anything that polls feeds) without email.
// Same data the page already shows in "Past incidents"; nothing new is exposed.

import type { Env } from "./db";
import { recentIncidents, type IncidentView } from "./stats";
import { publicOrigin } from "./alerts";

const FEED_CACHE_SECONDS = 120; // same as /api/status: one D1 read per colo per 2 minutes
const FEED_MAX_ENTRIES = 30;

// Escape text for XML and drop the control characters XML 1.0 forbids (a single
// one would make the whole document unparseable for strict readers).
function xml(v: string): string {
  let out = "";
  for (const ch of v) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) continue;
    if (c === 0xfffe || c === 0xffff) continue;
    out += ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : ch === "'" ? "&apos;" : ch;
  }
  return out;
}

const iso = (ms: number) => new Date(ms).toISOString();

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function entry(inc: IncidentView, origin: string, host: string): string {
  const ongoing = inc.resolved_at == null;
  const title = ongoing ? `${inc.monitor_name} is down` : `${inc.monitor_name} outage (${duration(inc.resolved_at! - inc.started_at)})`;
  const summary =
    (ongoing
      ? `Down since ${iso(inc.started_at)}; not resolved yet.`
      : `Down from ${iso(inc.started_at)} to ${iso(inc.resolved_at!)} (${duration(inc.resolved_at! - inc.started_at)}).`) +
    (inc.silent ? " Happened during a home internet outage." : "");
  // Stable per incident: a reader shows "resolved" as an update, not a new item.
  const id = `tag:${host},2026:incident:${encodeURIComponent(inc.monitor_id)}:${inc.started_at}`;
  return [
    "  <entry>",
    `    <id>${xml(id)}</id>`,
    `    <title>${xml(title)}</title>`,
    `    <published>${iso(inc.started_at)}</published>`,
    `    <updated>${iso(inc.resolved_at ?? inc.started_at)}</updated>`,
    `    <link rel="alternate" href="${xml(origin)}/"/>`,
    `    <category term="${ongoing ? "ongoing" : "resolved"}"/>`,
    `    <summary>${xml(summary)}</summary>`,
    "  </entry>",
  ].join("\n");
}

export function renderFeed(incidents: IncidentView[], origin: string, now: number): string {
  let host = "status";
  try {
    host = new URL(origin).host;
  } catch {
    /* keep the fallback */
  }
  const updated = incidents.reduce((max, i) => Math.max(max, i.resolved_at ?? i.started_at), 0) || now;
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${xml(origin)}/api/feed.xml</id>`,
    `  <title>${xml(host)} incidents</title>`,
    `  <updated>${iso(updated)}</updated>`,
    `  <author><name>${xml(host)}</name></author>`,
    `  <link rel="self" type="application/atom+xml" href="${xml(origin)}/api/feed.xml"/>`,
    `  <link rel="alternate" type="text/html" href="${xml(origin)}/"/>`,
    ...incidents.map((i) => entry(i, origin, host)),
    "</feed>",
    "",
  ].join("\n");
}

export async function handleFeed(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/feed.xml", req.url).toString(), { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const now = Date.now();
  const incidents = await recentIncidents(env.DB, now, undefined, FEED_MAX_ENTRIES);
  const res = new Response(renderFeed(incidents, publicOrigin(env), now), {
    headers: {
      "content-type": "application/atom+xml; charset=utf-8",
      "cache-control": `public, max-age=${FEED_CACHE_SECONDS}`,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

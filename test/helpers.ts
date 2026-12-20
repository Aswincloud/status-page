import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { createSessionCookie } from "@aswincloud/auth";
import worker from "../src/index";
import type { Env, MonitorRow } from "../src/db";

export const OWNER = "owner@example.test";
export const INGEST = "test-ingest-token";
export const CONTROL = "test-control-token";

export function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...(env as unknown as Env), ...overrides };
}

export interface OutCall {
  url: string;
  method: string;
  auth: string | null;
  body: any;
  signal: AbortSignal; // the caller's abort/timeout signal
}

/**
 * Network stub installed before every test. Alert channels and the auth broker
 * answer with a canned success and are recorded; ANY other host throws, so no
 * test can reach the real internet. Tests can push a `respond` override.
 */
export const net = {
  calls: [] as OutCall[],
  overrides: [] as Array<(c: OutCall) => Response | undefined | Promise<Response | undefined>>,
  reset() {
    this.calls = [];
    this.overrides = [];
  },
  to(host: string) {
    return this.calls.filter((c) => new URL(c.url).host === host);
  },
  handler: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input as RequestInfo, init);
    const text = req.method === "GET" ? "" : await req.text();
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    const call: OutCall = { url: req.url, method: req.method, auth: req.headers.get("authorization"), body, signal: req.signal };
    net.calls.push(call);
    for (const o of net.overrides) {
      const r = await o(call);
      if (r) return r;
    }
    const host = new URL(req.url).host;
    if (host === "slack.com") return Response.json({ ok: true });
    if (host === "api.resend.com") return Response.json({ id: "email_1" });
    if (host === "api.telegram.org") return Response.json({ ok: true });
    if (host === "broker.example.test") return Response.json({ providers: [{ id: "github", name: "GitHub" }] });
    throw new Error(`unexpected network call in test: ${req.url}`);
  },
};

let hostSeq = 0;
/** A unique origin per call, so the edge cache in /api/status never crosses tests. */
export function freshOrigin(): string {
  return `https://t${++hostSeq}-${Date.now()}.status.example.test`;
}

export async function call(path: string, init: RequestInit = {}, e: Env = testEnv(), origin = freshOrigin()) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(origin + path, { redirect: "manual", ...init }), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function runCron(e: Env = testEnv()) {
  const ctx = createExecutionContext();
  await worker.scheduled({} as ScheduledController, e, ctx);
  await waitOnExecutionContext(ctx);
}

export function ingest(checks: unknown[], token = INGEST, e?: Env) {
  return call(
    "/api/ingest",
    { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ checks }) },
    e,
  );
}

export const internet = (up: boolean, extra: Record<string, unknown> = {}) => ({
  id: "home-internet",
  name: "Home Internet",
  type: "tcp",
  target: "home.example.test:2222",
  group: "internet",
  display: "ISP fiber",
  up,
  latency_ms: up ? 12.4 : null,
  ...extra,
});

export const service = (up: boolean, extra: Record<string, unknown> = {}) => ({
  id: "torrent",
  name: "Torrent",
  type: "http",
  target: "https://torrent.example.test",
  group: "service",
  up,
  latency_ms: up ? 80 : null,
  ...extra,
});

export function monitorRow(over: Partial<MonitorRow> = {}): MonitorRow {
  return { id: "m1", name: "M1", type: "http", target: "https://m1.example.test", created_at: 0, grp: "service", display: null, ...over };
}

export async function sessionCookie(email = OWNER, secret = testEnv().SESSION_SECRET!): Promise<string> {
  const sc = await createSessionCookie({ secret, cookieName: "sess", ttlSeconds: 3600 }, email);
  return sc.split(";")[0];
}

export const db = () => testEnv().DB;

export async function rows<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  const { results } = await db().prepare(sql).bind(...binds).all<T>();
  return results ?? [];
}

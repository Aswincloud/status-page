import { describe, expect, it, vi } from "vitest";
import { signRelay, signToken } from "@aswincloud/auth";
import { getSession } from "../src/auth";
import { setControl } from "../src/db";
import { call, CONTROL, db, freshOrigin, INGEST, net, OWNER, rows, sessionCookie, testEnv } from "./helpers";

const RELAY = "test-relay-secret-0123456789abcdef";

describe("getSession / access policy", () => {
  const req = async (email: string) => new Request("https://x.test/", { headers: { cookie: await sessionCookie(email) } });

  it("accepts the owner and rejects others in owners mode", async () => {
    expect(await getSession(await req(OWNER), testEnv())).toBe(OWNER);
    expect(await getSession(await req("other@example.test"), testEnv())).toBeNull();
  });

  it.each([undefined, "", " ", ",", " , "])("fails closed on an empty owner list (%j)", async (owners) => {
    expect(await getSession(await req("anyone@example.test"), testEnv({ OWNER_EMAIL: owners }))).toBeNull();
  });

  it("returns null without SESSION_SECRET", async () => {
    expect(await getSession(await req(OWNER), testEnv({ SESSION_SECRET: undefined }))).toBeNull();
  });

  it("supports domain mode", async () => {
    const e = testEnv({ ACCESS_MODE: "domain", ACCESS_DOMAINS: "corp.example.test" });
    expect(await getSession(await req("dev@corp.example.test"), e)).toBe("dev@corp.example.test");
    expect(await getSession(await req("dev@evil.example.test"), e)).toBeNull();
  });
});

describe("broker sign-in", () => {
  it("login 503s when SSO isn't configured", async () => {
    expect((await call("/api/auth/login", {}, testEnv({ RELAY_SECRET: undefined }))).status).toBe(503);
  });

  it("login redirects to the broker with site, return URL and nonce (unknown providers fall back to google)", async () => {
    const origin = freshOrigin();
    for (const [asked, expected] of [["github", "github"], ["evil", "google"], [null, "google"]] as const) {
      const r = await call(`/api/auth/login${asked ? `?provider=${asked}` : ""}`, {}, undefined, origin);
      expect(r.status).toBe(302);
      const loc = new URL(r.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(`https://broker.example.test/api/oauth/${expected}/start`);
      expect(loc.searchParams.get("site")).toBe("status");
      expect(loc.searchParams.get("return")).toBe(`${origin}/api/auth/callback`);
      expect(loc.searchParams.get("nonce")).toMatch(/.{16,}/);
      expect(r.headers.get("set-cookie")).toMatch(/^oauth_nonce=/);
    }
    expect(net.calls).toEqual([]); // the login redirect itself makes no outbound call
  });

  async function callback(email: string, opts: { nonceMatches?: boolean; relaySecret?: string } = {}) {
    const origin = freshOrigin();
    const login = await call("/api/auth/login", {}, undefined, origin);
    const nonce = new URL(login.headers.get("location")!).searchParams.get("nonce")!;
    const nonceCookie = login.headers.get("set-cookie")!.split(";")[0];
    const relay = await signRelay(opts.relaySecret ?? RELAY, {
      email,
      provider: "google",
      nonce: opts.nonceMatches === false ? "different-nonce" : nonce,
    });
    return call(`/api/auth/callback?relay=${encodeURIComponent(relay)}`, { headers: { cookie: nonceCookie } }, undefined, origin);
  }
  const sessCookie = (r: Response) => r.headers.getSetCookie().find((c) => /^sess=[^;]/.test(c));

  it("issues a session for the owner", async () => {
    const r = await callback(OWNER);
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!).pathname).toBe("/");
    expect(sessCookie(r)).toBeTruthy();
  });

  it("denies a non-owner and clears the session", async () => {
    const r = await callback("other@example.test");
    expect(r.headers.get("location")).toMatch(/\/\?auth=denied$/);
    expect(sessCookie(r)).toBeUndefined();
  });

  it("rejects a relay with the wrong nonce (replay / cross-login)", async () => {
    const r = await callback(OWNER, { nonceMatches: false });
    expect(r.headers.get("location")).toMatch(/\/\?auth=state$/);
    expect(sessCookie(r)).toBeUndefined();
  });

  it("rejects a relay signed with another site's secret", async () => {
    const r = await callback(OWNER, { relaySecret: "some-other-site-secret-000000000000" });
    expect(r.headers.get("location")).toMatch(/\/\?auth=state$/);
  });

  it("rejects a callback without a nonce cookie", async () => {
    const relay = await signRelay(RELAY, { email: OWNER, provider: "google", nonce: "n" });
    const r = await call(`/api/auth/callback?relay=${encodeURIComponent(relay)}`);
    expect(r.headers.get("location")).toMatch(/\/\?auth=state$/);
  });

  it("rejects a nonce cookie signed for another purpose", async () => {
    const forged = await signToken("test-session-secret-0123456789abcdef", "n", "session", 600);
    const relay = await signRelay(RELAY, { email: OWNER, provider: "google", nonce: "n" });
    const r = await call(`/api/auth/callback?relay=${encodeURIComponent(relay)}`, { headers: { cookie: `oauth_nonce=${forged}` } });
    expect(r.headers.get("location")).toMatch(/\/\?auth=state$/);
  });

  it("maps broker relay errors", async () => {
    expect((await call("/api/auth/callback?relay_error=email_not_verified")).headers.get("location")).toMatch(/auth=unverified$/);
    expect((await call("/api/auth/callback?relay_error=boom")).headers.get("location")).toMatch(/auth=exchange$/);
    expect((await call("/api/auth/callback")).headers.get("location")).toMatch(/auth=state$/);
  });

  it("proxies the broker's provider list and falls back to Google", async () => {
    expect(await (await call("/api/auth/providers")).json()).toEqual({ providers: [{ id: "github", name: "GitHub" }] });
    expect(net.calls[0].url).toBe("https://broker.example.test/api/oauth/providers?site=status");

    net.overrides.push(() => new Response("down", { status: 500 }));
    expect(await (await call("/api/auth/providers")).json()).toEqual({ providers: [{ id: "google", name: "Google" }] });
    net.overrides = [() => { throw new Error("offline"); }];
    expect(await (await call("/api/auth/providers")).json()).toEqual({ providers: [{ id: "google", name: "Google" }] });
    expect(await (await call("/api/auth/providers", {}, testEnv({ AUTH_BROKER_URL: undefined }))).json()).toEqual({ providers: [] });
  });

  it("logout clears the session", async () => {
    const r = await call("/api/auth/logout");
    expect(r.headers.get("set-cookie")).toMatch(/^sess=;.*Max-Age=0/i);
    const sameOrigin = await call("/api/auth/logout", { headers: { "sec-fetch-site": "same-origin" } });
    expect(sameOrigin.headers.get("set-cookie")).toMatch(/^sess=;.*Max-Age=0/i);
  });

  it("logout triggered from another site changes nothing", async () => {
    const r = await call("/api/auth/logout", { headers: { "sec-fetch-site": "cross-site" } });
    expect(r.status).toBe(302);
    expect(r.headers.get("set-cookie")).toBeNull();
  });
});

describe("owner controls", () => {
  it("control-check accepts only the control token", async () => {
    const post = (auth?: string, e = testEnv()) => call("/api/control-check", { method: "POST", headers: auth ? { authorization: auth } : {} }, e);
    expect((await post(`Bearer ${CONTROL}`)).status).toBe(200);
    expect((await post(`Bearer ${INGEST}`)).status).toBe(401);
    expect((await post()).status).toBe(401);
    expect((await post("Bearer ", testEnv({ CONTROL_TOKEN: undefined }))).status).toBe(401);
  });

  it("can-test reports who is signed in, the agent link and the live threshold", async () => {
    await setControl(db(), "speed_alert_mbps", "123");
    const anon = await (await call("/api/can-test")).json();
    expect(anon).toEqual({ canTest: false, via: null, agentOnline: false, ssoConfigured: true, email: null, speedThreshold: 123, lastSpeedTs: null });

    const owner = await call("/api/can-test", { headers: { cookie: await sessionCookie() } });
    expect(owner.headers.get("cache-control")).toBe("no-store");
    expect(await owner.json()).toMatchObject({ canTest: true, via: "session", email: OWNER });

    const token = await (await call("/api/can-test", { headers: { authorization: `Bearer ${CONTROL}` } })).json();
    expect(token).toMatchObject({ canTest: true, via: "token", email: null });
  });

  it("can-test tells only the owner when the newest speed sample arrived", async () => {
    const owner = async () => (await (await call("/api/can-test", { headers: { cookie: await sessionCookie() } })).json()) as { lastSpeedTs: number | null };
    expect((await owner()).lastSpeedTs).toBeNull(); // no samples yet

    const before = Date.now();
    const post = await call("/api/speedtest", {
      method: "POST",
      headers: { authorization: `Bearer ${INGEST}`, "content-type": "application/json" },
      body: JSON.stringify({ download_mbps: 300, upload_mbps: 300 }),
    });
    expect(post.status).toBe(200);
    expect((await owner()).lastSpeedTs).toBeGreaterThanOrEqual(before);

    const token = (await (await call("/api/can-test", { headers: { authorization: `Bearer ${CONTROL}` } })).json()) as { lastSpeedTs: number | null };
    expect(token.lastSpeedTs).toBeGreaterThanOrEqual(before);
    const anon = (await (await call("/api/can-test")).json()) as { lastSpeedTs: number | null };
    expect(anon.lastSpeedTs).toBeNull();
    const stranger = (await (await call("/api/can-test", { headers: { cookie: await sessionCookie("someone@example.test") } })).json()) as { lastSpeedTs: number | null };
    expect(stranger.lastSpeedTs).toBeNull();
  });

  it("request-test is 401 without auth and 503 when the agent is offline (no cooldown consumed)", async () => {
    expect((await call("/api/request-test", { method: "POST" })).status).toBe(401);
    const r = await call("/api/request-test", { method: "POST", headers: { cookie: await sessionCookie() } });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "agent_offline" });
    expect(await rows("SELECT * FROM control WHERE k = 'test_requested_at'")).toEqual([]);
  });

  it("request-test enforces a 2 minute cooldown", async () => {
    await setControl(db(), "test_requested_at", String(Date.now() - 30_000));
    const r = await call("/api/request-test", { method: "POST", headers: { authorization: `Bearer ${CONTROL}` } });
    expect(r.status).toBe(429);
    const body = (await r.json()) as { retryInSec: number };
    expect(body.retryInSec).toBeGreaterThan(80);
    expect(body.retryInSec).toBeLessThanOrEqual(90);
  });
});

describe("origin check on session-backed actions", () => {
  const send = (path: string, method: string, origin: string | null, target: string, body?: unknown) =>
    call(path, {
      method,
      headers: { "content-type": "application/json", ...(origin === null ? {} : { origin }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, testEnv(), target);

  it("refuses a foreign Origin before doing anything, even with a valid session cookie", async () => {
    const site = "https://status.example.test";
    const cookie = await sessionCookie();
    for (const [path, method, body] of [
      ["/api/request-test", "POST", undefined],
      ["/api/subscribe", "POST", { email: OWNER }],
      ["/api/subscribe/threshold", "PATCH", { mbps: 10 }],
    ] as const) {
      for (const origin of ["https://evil.example.test", "https://status.example.test.evil.example", "http://status.example.test", "null"]) {
        const r = await call(path, {
          method,
          headers: { "content-type": "application/json", origin, cookie },
          body: body === undefined ? undefined : JSON.stringify(body),
        }, testEnv(), site);
        expect(r.status, `${method} ${path} from ${origin}`).toBe(403);
      }
    }
    expect(await rows("SELECT * FROM subscribers")).toEqual([]);
    expect(await rows("SELECT * FROM control")).toEqual([]);
    expect(net.calls).toEqual([]);
  });

  it("same-origin and Origin-less requests pass through to the handler", async () => {
    const site = "https://status.example.test";
    expect((await send("/api/subscribe", "POST", site, site, { email: "a@example.test" })).status).toBe(200);
    expect((await send("/api/subscribe", "POST", null, site, { email: "b@example.test" })).status).toBe(200);
    expect((await send("/api/request-test", "POST", site, site)).status).toBe(401); // reached the auth check
    expect((await send("/api/subscribe/threshold", "PATCH", null, site, { mbps: 10 })).status).toBe(401);
  });
});

describe("agent link (Durable Object)", () => {
  it("agent-ws requires the ingest token", async () => {
    expect((await call("/api/agent-ws?token=nope", { headers: { upgrade: "websocket" } })).status).toBe(401);
    expect((await call("/api/agent-ws", { headers: { upgrade: "websocket" } }, testEnv({ INGEST_TOKEN: undefined }))).status).toBe(401);
  });

  it("accepts the token as a Bearer header (current agents) and rejects a wrong one", async () => {
    const hdr = (t: string) => ({ headers: { upgrade: "websocket", authorization: `Bearer ${t}` } });
    expect((await call("/api/agent-ws", hdr("nope"))).status).toBe(401);
    const r = await call("/api/agent-ws", hdr(INGEST));
    expect(r.status).toBe(101);
    r.webSocket!.accept();
    r.webSocket!.close();
  });

  it("an authenticated agent links up, answers pings, and receives on-demand test commands", async () => {
    const r = await call(`/api/agent-ws?token=${INGEST}`, { headers: { upgrade: "websocket" } });
    expect(r.status).toBe(101);
    const ws = r.webSocket!;
    ws.accept();
    const received: string[] = [];
    const next = () => new Promise<string>((resolve) => ws.addEventListener("message", (e) => resolve(String(e.data)), { once: true }));
    ws.addEventListener("message", (e) => received.push(String(e.data)));

    const pong = next();
    ws.send(JSON.stringify({ cmd: "ping" }));
    expect(JSON.parse(await pong)).toEqual({ cmd: "pong" });

    expect(await (await call("/api/can-test")).json()).toMatchObject({ agentOnline: true });

    const cmd = next();
    const req = await call("/api/request-test", { method: "POST", headers: { authorization: `Bearer ${CONTROL}` } });
    expect(req.status).toBe(200);
    expect(JSON.parse(await cmd)).toMatchObject({ cmd: "run" });
    expect(await rows("SELECT k FROM control WHERE k = 'test_requested_at'")).toHaveLength(1);

    // Cooldown now applies.
    expect((await call("/api/request-test", { method: "POST", headers: { authorization: `Bearer ${CONTROL}` } })).status).toBe(429);
    ws.close(1000, "done");
  });

  const link = async () => {
    const r = await call("/api/agent-ws", { headers: { upgrade: "websocket", authorization: `Bearer ${INGEST}` } });
    expect(r.status).toBe(101);
    const ws = r.webSocket!;
    ws.accept();
    const messages: string[] = [];
    ws.addEventListener("message", (e) => messages.push(String(e.data)));
    const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener("close", resolve, { once: true }));
    return { ws, messages, closed };
  };
  const online = async () => ((await (await call("/api/can-test")).json()) as { agentOnline: boolean }).agentOnline;
  const requestTest = () => call("/api/request-test", { method: "POST", headers: { authorization: `Bearer ${CONTROL}` } });

  it("reports the agent offline once it has disconnected", async () => {
    const a = await link();
    expect(await online()).toBe(true);
    a.ws.close(1000, "bye");
    await a.closed;
    await vi.waitFor(async () => expect(await online()).toBe(false));
    expect((await requestTest()).status).toBe(503);
  });

  it("a reconnecting agent replaces the old link, and commands go to the new one", async () => {
    const first = await link();
    const second = await link();
    const ev = await first.closed;
    expect(ev.code).toBe(1000);
    expect(ev.reason).toBe("replaced");
    expect(await online()).toBe(true);

    expect((await requestTest()).status).toBe(200);
    await vi.waitFor(() => expect(second.messages.map((m) => JSON.parse(m).cmd)).toEqual(["run"]));
    expect(first.messages).toEqual([]);
    second.ws.close(1000, "done");
    await second.closed;
  });

  it("answers a heartbeat that isn't byte-for-byte the usual one", async () => {
    const a = await link();
    a.ws.send('{ "cmd": "ping" }');
    await vi.waitFor(() => expect(a.messages).toEqual(['{"cmd":"pong"}']));
    a.ws.send("not json"); // ignored, link stays up
    expect(await online()).toBe(true);
    a.ws.close(1000, "done");
    await a.closed;
  });
});

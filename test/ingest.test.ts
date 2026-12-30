import { describe, expect, it } from "vitest";
import { call, ingest, internet, INGEST, net, rows, service, testEnv } from "./helpers";

const post = (path: string, body: unknown, auth?: string, e = testEnv()) =>
  call(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth !== undefined ? { authorization: auth } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }, e);

describe("POST /api/ingest auth", () => {
  it.each([
    ["no header", undefined],
    ["wrong token", "Bearer nope"],
    ["token without Bearer", INGEST],
    ["empty bearer", "Bearer "],
    ["prefix of the token", `Bearer ${INGEST.slice(0, -1)}`],
  ])("rejects %s", async (_label, auth) => {
    const r = await post("/api/ingest", { checks: [service(true)] }, auth);
    expect(r.status).toBe(401);
    expect(await rows("SELECT id FROM checks")).toEqual([]);
  });

  it("fails closed when INGEST_TOKEN isn't configured, even for an empty bearer", async () => {
    const e = testEnv({ INGEST_TOKEN: undefined });
    expect((await post("/api/ingest", { checks: [] }, "Bearer ", e)).status).toBe(401);
    expect((await post("/api/ingest", { checks: [] }, undefined, e)).status).toBe(401);
  });

  it("is only routed for POST", async () => {
    expect((await call("/api/ingest", { headers: { authorization: `Bearer ${INGEST}` } })).status).toBe(404);
  });
});

describe("POST /api/ingest payload", () => {
  it("400s on bad JSON and on a missing checks[]", async () => {
    expect((await post("/api/ingest", "{nope", `Bearer ${INGEST}`)).status).toBe(400);
    const r = await post("/api/ingest", { checks: "x" }, `Bearer ${INGEST}`);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "missing checks[]" });
  });

  it("400s (not 500) on a JSON null body", async () => {
    expect((await post("/api/ingest", "null", `Bearer ${INGEST}`)).status).toBe(400);
    expect((await post("/api/speedtest", "null", `Bearer ${INGEST}`)).status).toBe(400);
  });

  it("skips malformed entries and counts only accepted ones", async () => {
    const r = await ingest([null, { id: 1, up: true }, { id: "x", up: "yes" }, service(true)]);
    expect(await r.json()).toEqual({ ok: true, accepted: 1 });
    expect(await rows("SELECT id FROM monitors")).toEqual([{ id: "torrent" }]);
  });

  it("upserts monitors (group, display) and records rounded latency", async () => {
    await ingest([internet(true), service(true, { group: "bogus" })]);
    expect(await rows("SELECT id, name, grp, display FROM monitors ORDER BY id")).toEqual([
      { id: "home-internet", name: "Home Internet", grp: "internet", display: "ISP fiber" },
      { id: "torrent", name: "Torrent", grp: "service", display: null },
    ]);
    expect(await rows("SELECT monitor_id, latency_ms FROM checks ORDER BY monitor_id")).toEqual([
      { monitor_id: "home-internet", latency_ms: 12 },
      { monitor_id: "torrent", latency_ms: 80 },
    ]);

    await ingest([service(true, { name: "Renamed", display: "public label" })]);
    expect(await rows("SELECT name, display FROM monitors WHERE id = 'torrent'")).toEqual([{ name: "Renamed", display: "public label" }]);
  });

  it("skips entries with missing, non-string or oversized text fields instead of failing the batch", async () => {
    const r = await ingest([
      { id: "no-name", up: true },
      service(true, { id: "bad-target", target: 42 }),
      service(true, { id: "bad-type", type: null }),
      service(true, { id: "empty-name", name: "" }),
      service(true, { id: "x".repeat(65) }),
      service(true, { id: "long-name", name: "n".repeat(256) }),
      service(true),
    ]);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, accepted: 1 });
    expect(await rows("SELECT id FROM monitors")).toEqual([{ id: "torrent" }]);
    expect(await rows("SELECT monitor_id FROM checks")).toEqual([{ monitor_id: "torrent" }]);
  });

  it("drops an unusable display label but keeps the check", async () => {
    await ingest([service(true, { display: "d".repeat(256) })]);
    expect(await rows("SELECT id, display FROM monitors")).toEqual([{ id: "torrent", display: null }]);
  });

  it.each(["-5", "1e999", "1e12"])("stores null latency for the non-measurement %s", async (latency_ms) => {
    const body = `{"checks":[${JSON.stringify(service(true)).replace('"latency_ms":80', `"latency_ms":${latency_ms}`)}]}`;
    expect((await post("/api/ingest", body, `Bearer ${INGEST}`)).status).toBe(200);
    expect(await rows("SELECT latency_ms FROM checks")).toEqual([{ latency_ms: null }]);
  });

  it("stores null latency for non-numeric values", async () => {
    await ingest([service(true, { latency_ms: "fast" })]);
    expect(await rows("SELECT latency_ms FROM checks")).toEqual([{ latency_ms: null }]);
  });
});

describe("POST /api/speedtest", () => {
  it("requires the ingest token", async () => {
    expect((await post("/api/speedtest", { download_mbps: 1, upload_mbps: 1 }, "Bearer nope")).status).toBe(401);
    expect(await rows("SELECT id FROM speedtests")).toEqual([]);
  });

  it("validates the numbers", async () => {
    expect((await post("/api/speedtest", "{", `Bearer ${INGEST}`)).status).toBe(400);
    expect((await post("/api/speedtest", { download_mbps: "300", upload_mbps: 300 }, `Bearer ${INGEST}`)).status).toBe(400);
    expect((await post("/api/speedtest", { download_mbps: -1, upload_mbps: 300 }, `Bearer ${INGEST}`)).status).toBe(400);
    expect((await post("/api/speedtest", '{"download_mbps":300,"upload_mbps":1e999}', `Bearer ${INGEST}`)).status).toBe(400);
    expect(await rows("SELECT id FROM speedtests")).toEqual([]);
  });

  it("stores a sample, dropping wrongly-typed optional fields", async () => {
    const r = await post(
      "/api/speedtest",
      { download_mbps: 320.5, upload_mbps: 310, ping_ms: "x", server: "Chennai", isp: 7 },
      `Bearer ${INGEST}`,
    );
    expect(r.status).toBe(200);
    expect(await rows("SELECT download_mbps, upload_mbps, ping_ms, server, isp FROM speedtests")).toEqual([
      { download_mbps: 320.5, upload_mbps: 310, ping_ms: null, server: "Chennai", isp: null },
    ]);
    expect(net.calls).toEqual([]); // above threshold: no alert work
  });
});

describe("hardening", () => {
  const CSP = "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'";

  it("every Worker response carries the baseline security headers", async () => {
    const responses = [
      await call("/api/health"),
      await call("/api/nope"),
      await call("/api/status"),
      await call("/api/status"), // second read may come from the edge cache
      await call("/api/can-test"),
      await call("/api/auth/login"),
      await call("/api/subscribe/confirm?token=bogus"),
      await post("/api/ingest", { checks: [] }, "Bearer nope"),
    ];
    for (const r of responses) {
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("content-security-policy")).toBe(CSP);
      expect(r.headers.get("referrer-policy")).toBeTruthy();
    }
  });

  it("public/_headers gives the static page the same policy", async () => {
    const { default: raw } = await import("../public/_headers?raw");
    expect(raw).toContain(`Content-Security-Policy: ${CSP}`);
    expect(raw).toContain("X-Frame-Options: DENY");
    expect(raw).toContain("X-Content-Type-Options: nosniff");
  });

  it("an unexpected failure is a JSON 500, not an unhandled exception", async () => {
    const broken = testEnv({ DB: { prepare() { throw new Error("D1 unavailable"); } } as unknown as D1Database });
    const r = await call("/api/status", {}, broken);
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "internal error" });
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("misc routes", () => {
  it("HEAD works on the read-only endpoints", async () => {
    for (const path of ["/api/health", "/api/status"]) {
      const r = await call(path, { method: "HEAD" });
      expect(r.status).toBe(200);
    }
    expect((await call("/api/status", { method: "HEAD" })).headers.get("cache-control")).toBe("public, max-age=120");
  });

  it("health and 404", async () => {
    expect(await (await call("/api/health")).text()).toBe("ok");
    const r = await call("/api/nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not found" });
  });

  it("a page address that doesn't exist gets a small HTML 404 with a way back, not JSON", async () => {
    const r = await call("/no-such-page");
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await r.text();
    expect(html).toContain("Page not found");
    expect(html).toContain('<a href="/">');
    // Not a browser navigation: still the JSON shape.
    const post = await call("/no-such-page", { method: "POST" });
    expect(post.status).toBe(404);
    expect(await post.json()).toEqual({ error: "not found" });
  });
});

describe("alerts never hold up the heartbeat", () => {
  it("records the whole batch and answers while an alert provider is still hanging", async () => {
    const { createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
    const { default: worker } = await import("../src/index");
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    // Slack accepts the connection and does not answer until released.
    net.overrides.push(async (c) => {
      if (new URL(c.url).host !== "slack.com") return undefined;
      await hang;
      return Response.json({ ok: true });
    });

    const ctx = createExecutionContext();
    const req = new Request("https://hang.status.example.test/api/ingest", {
      method: "POST",
      headers: { authorization: `Bearer ${INGEST}`, "content-type": "application/json" },
      body: JSON.stringify({ checks: [service(false, { id: "a", name: "A" }), service(false, { id: "b", name: "B" })] }),
    });
    const res = await Promise.race([
      worker.fetch(req, testEnv(), ctx),
      new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
    ]);
    expect(res, "the reply waited for the alert").not.toBeNull();
    expect(await res!.json()).toEqual({ ok: true, accepted: 2 });
    expect(await rows("SELECT monitor_id, up FROM checks ORDER BY monitor_id")).toEqual([
      { monitor_id: "a", up: 0 },
      { monitor_id: "b", up: 0 },
    ]);
    expect(await rows("SELECT monitor_id FROM incidents ORDER BY monitor_id")).toEqual([{ monitor_id: "a" }, { monitor_id: "b" }]);

    // The alerts still go out, in the background.
    release();
    await waitOnExecutionContext(ctx);
    expect(net.to("slack.com").map((c) => c.body.text).sort()).toEqual(["🔴 A is DOWN", "🔴 B is DOWN"]);
  });
});

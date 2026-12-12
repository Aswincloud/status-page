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

describe("misc routes", () => {
  it("health and 404", async () => {
    expect(await (await call("/api/health")).text()).toBe("ok");
    const r = await call("/api/nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not found" });
  });
});

import { describe, expect, it, vi } from "vitest";
import { STALE_MS } from "../src/db";
import { CONTROL, call, freshOrigin, ingest, internet, rows, service, sessionCookie } from "./helpers";

type Status = {
  overall: string;
  monitors: Array<Record<string, any>>;
  incidents: Array<Record<string, any>>;
  speed: Record<string, any>;
};
const status = async (origin?: string) => (await (await call("/api/status", {}, undefined, origin)).json()) as Status;

describe("GET /api/status overall state", () => {
  it("is unknown with no monitors", async () => {
    expect((await status()).overall).toBe("unknown");
  });

  it("is operational when everything is up", async () => {
    await ingest([internet(true), service(true)]);
    expect((await status()).overall).toBe("operational");
  });

  it("is partial when only a service is down", async () => {
    await ingest([internet(true), service(false)]);
    expect((await status()).overall).toBe("partial");
  });

  it("is major when the internet line is down", async () => {
    await ingest([internet(false), service(true)]);
    expect((await status()).overall).toBe("major");
  });

  it("is major when every monitor is down", async () => {
    await ingest([service(false), service(false, { id: "other", name: "Other" })]);
    expect((await status()).overall).toBe("major");
  });

  it("treats a stale monitor as down (dead prober)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(5_000_000);
      await ingest([internet(true), service(true)]);
      vi.setSystemTime(5_000_000 + STALE_MS + 1);
      const s = await status();
      expect(s.overall).toBe("major");
      expect(s.monitors.every((m) => m.stale && !m.up)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("GET /api/status monitor payload", () => {
  it("lists internet monitors first and hides type/target behind a display label", async () => {
    await ingest([service(true), internet(true)]);
    const [inet, svc] = (await status()).monitors;
    expect(inet).toMatchObject({ id: "home-internet", group: "internet", display: "ISP fiber", type: null, target: null, up: true });
    expect(svc).toMatchObject({ id: "torrent", group: "service", display: null, type: "http", target: "https://torrent.example.test" });
    expect(JSON.stringify(inet)).not.toContain("home.example.test");
  });

  it("reports last latency only when up, and 90 day buckets", async () => {
    await ingest([service(true)]);
    await ingest([service(false)]);
    const [m] = (await status()).monitors;
    expect(m.last_latency_ms).toBeNull();
    expect(m.days).toHaveLength(90);
    expect(m.latency.map((p: { latency_ms: number | null }) => p.latency_ms)).toEqual([80, null]);
  });

  it("includes recent incidents and the speed summary", async () => {
    await ingest([internet(false)]);
    const s = await status();
    expect(s.incidents).toEqual([
      expect.objectContaining({ monitor_id: "home-internet", monitor_name: "Home Internet", monitor_group: "internet", resolved_at: null, silent: 0 }),
    ]);
    expect(s.speed).toMatchObject({ latest: null, series: [], windowHours: 24 });
  });
});

describe("GET /api/status caching", () => {
  it("is cacheable for 120s and served from the edge cache on a repeat", async () => {
    const origin = freshOrigin();
    await ingest([service(true)]);
    const first = await call("/api/status", {}, undefined, origin);
    expect(first.headers.get("cache-control")).toBe("public, max-age=120");
    expect(((await first.json()) as Status).overall).toBe("operational");

    await ingest([service(false)]);
    // Same origin → cached snapshot; a different origin sees the new state.
    expect((await status(origin)).overall).toBe("operational");
    expect((await status()).overall).toBe("major");
  });

  it("caches only one key regardless of query string", async () => {
    const origin = freshOrigin();
    await status(origin);
    await ingest([service(false)]);
    const busted = (await (await call("/api/status?x=1", {}, undefined, origin)).json()) as Status;
    expect(busted.overall).toBe("unknown");
  });

  it("?fresh=1 skips the cached snapshot for the owner only, and refreshes it for everyone", async () => {
    const origin = freshOrigin();
    await ingest([service(true)]);
    expect((await status(origin)).overall).toBe("operational");
    await ingest([service(false)]);

    const get = async (init: RequestInit) => (await (await call("/api/status?fresh=1", init, undefined, origin)).json()) as Status;
    // A visitor, a signed-in non-owner and a wrong token all get the cached copy.
    expect((await get({})).overall).toBe("operational");
    expect((await get({ headers: { cookie: await sessionCookie("someone@example.test") } })).overall).toBe("operational");
    expect((await get({ headers: { authorization: "Bearer wrong" } })).overall).toBe("operational");
    // Only fresh=1 is the switch.
    expect(((await (await call("/api/status?fresh=0", { headers: { cookie: await sessionCookie() } }, undefined, origin)).json()) as Status).overall).toBe("operational");

    const owner = await call("/api/status?fresh=1", { headers: { cookie: await sessionCookie() } }, undefined, origin);
    expect(owner.headers.get("cache-control")).toBe("public, max-age=120");
    expect(((await owner.json()) as Status).overall).toBe("major");
    // The rebuilt snapshot replaced the cached one.
    expect((await status(origin)).overall).toBe("major");

    await ingest([service(true)]);
    expect((await get({ headers: { authorization: `Bearer ${CONTROL}` } })).overall).toBe("operational");
  });
});

describe("seed data", () => {
  it("schema.sql seeds the starter internet monitor", async () => {
    // setup.ts empties tables per test; re-run the seed statement to check it.
    const { SCHEMA_STATEMENTS } = (await import("cloudflare:workers")).env as unknown as { SCHEMA_STATEMENTS: string[] };
    const seed = SCHEMA_STATEMENTS.find((s) => s.startsWith("INSERT OR IGNORE INTO monitors"))!;
    const { db } = await import("./helpers");
    await db().prepare(seed).run();
    await db().prepare(seed).run(); // idempotent
    expect(await rows("SELECT id, grp FROM monitors")).toEqual([{ id: "home-internet", grp: "internet" }]);
  });
});

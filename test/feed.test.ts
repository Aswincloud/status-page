import { describe, expect, it, vi } from "vitest";
import { call, freshOrigin, ingest, internet, service } from "./helpers";
import { renderFeed } from "../src/feed";

const feed = (origin?: string) => call("/api/feed.xml", {}, undefined, origin);

describe("GET /api/feed.xml", () => {
  it("is a valid, empty Atom feed when nothing has happened", async () => {
    const r = await feed();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/atom+xml; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("public, max-age=120");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await r.text();
    expect(body.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">')).toBe(true);
    expect(body).toContain("<id>https://status.example.test/api/feed.xml</id>");
    expect(body).not.toContain("<entry>");
  });

  it("lists ongoing and resolved incidents, newest first, with stable ids", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
      vi.setSystemTime(t0);
      await ingest([internet(true), service(false)]);
      const ongoing = await (await feed()).text();
      expect(ongoing).toContain("<title>Torrent is down</title>");
      expect(ongoing).toContain('<category term="ongoing"/>');
      const id = /<entry>\s*<id>([^<]+)<\/id>/.exec(ongoing)![1];
      expect(id).toBe(`tag:status.example.test,2026:incident:torrent:${t0}`);

      vi.setSystemTime(t0 + 5 * 60_000);
      await ingest([internet(false), service(true)]);
      const later = await (await feed()).text();
      const titles = [...later.matchAll(/<entry>[\s\S]*?<title>([^<]+)<\/title>/g)].map((m) => m[1]);
      expect(titles).toEqual(["Home Internet is down", "Torrent outage (5m)"]);
      // Same id once resolved, with a newer <updated>.
      expect(later).toContain(`<id>${id}</id>`);
      expect(later).toContain("<updated>2026-12-01T10:05:00.000Z</updated>");
      expect(later).toContain("Down from 2026-12-01T10:00:00.000Z to 2026-12-01T10:05:00.000Z (5m).");
      // The feed never carries a monitor's target.
      expect(later).not.toContain("example.test:2222");
      expect(later).not.toContain("torrent.example.test");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is served from the edge cache on a repeat, and answers HEAD", async () => {
    const origin = freshOrigin();
    const first = await (await feed(origin)).text();
    await ingest([service(false)]);
    expect(await (await feed(origin)).text()).toBe(first);
    expect((await call("/api/feed.xml", { method: "HEAD" })).status).toBe(200);
    expect((await call("/api/feed.xml", { method: "POST" })).status).toBe(404);
  });

  it("escapes monitor names and drops characters XML forbids", () => {
    const out = renderFeed(
      [{ monitor_id: "a b/<c>", monitor_name: `R&D <"x'>\u0000\u0008 ok`, monitor_group: "service", silent: 1, started_at: 1000, resolved_at: null }],
      "https://status.example.test",
      5000,
    );
    expect(out).toContain("<title>R&amp;D &lt;&quot;x&apos;&gt; ok is down</title>");
    expect(out).toContain("<id>tag:status.example.test,2026:incident:a%20b%2F%3Cc%3E:1000</id>");
    expect(out).toContain("Happened during a home internet outage.");
    expect(out).not.toMatch(/[\u0000-\u0008]/);
  });
});

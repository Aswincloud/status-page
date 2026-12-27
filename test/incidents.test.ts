import { describe, expect, it, vi } from "vitest";
import { applyCheck } from "../src/api";
import { PENDING_SUBSCRIBER_TTL_MS, RETENTION_MS, RETIRED_HIDE_MS, STALE_MS, WATCHDOG_FILL_MS } from "../src/db";
import { call, db, ingest, internet, monitorRow, net, rows, runCron, service, testEnv } from "./helpers";

type Incident = { id: number; monitor_id: string; started_at: number; resolved_at: number | null; silent: number };
const incidents = () => rows<Incident>("SELECT * FROM incidents ORDER BY id");
const slackTexts = () => net.to("slack.com").map((c) => c.body.text as string);

describe("applyCheck: incident lifecycle", () => {
  it("does nothing on a healthy first check", async () => {
    await applyCheck(testEnv(), monitorRow(), true, 10, 1_000, "prober");
    expect(await incidents()).toEqual([]);
    expect(net.calls).toEqual([]);
  });

  it("opens an incident and alerts when a monitor goes down (even with no history)", async () => {
    await applyCheck(testEnv(), monitorRow(), false, null, 1_000, "prober");
    expect(await incidents()).toEqual([{ id: 1, monitor_id: "m1", started_at: 1_000, resolved_at: null, silent: 0 }]);
    expect(slackTexts()).toEqual(["🔴 M1 is DOWN"]);
  });

  it("does not duplicate the incident or the alert while it stays down", async () => {
    const env = testEnv();
    await applyCheck(env, monitorRow(), false, null, 1_000, "prober");
    await applyCheck(env, monitorRow(), false, null, 2_000, "prober");
    await applyCheck(env, monitorRow(), false, null, 3_000, "watchdog");
    expect(await incidents()).toHaveLength(1);
    expect(slackTexts()).toHaveLength(1);
  });

  it("resolves the incident and sends a recovery alert with the duration", async () => {
    const env = testEnv();
    await applyCheck(env, monitorRow(), true, 10, 0, "prober");
    await applyCheck(env, monitorRow(), false, null, 60_000, "prober");
    await applyCheck(env, monitorRow(), true, 10, 60_000 + 5 * 60_000, "prober");
    expect(await incidents()).toEqual([{ id: 1, monitor_id: "m1", started_at: 60_000, resolved_at: 360_000, silent: 0 }]);
    expect(slackTexts()).toEqual(["🔴 M1 is DOWN", "🟢 M1 recovered"]);
    const recovery = net.to("slack.com")[1].body.blocks[0].text.text as string;
    expect(recovery).toContain("was down for 5m");
  });

  it("records the check with latency only when up", async () => {
    const env = testEnv();
    await applyCheck(env, monitorRow(), true, 42, 1, "prober");
    await applyCheck(env, monitorRow(), false, 99, 2, "watchdog");
    expect(await rows("SELECT ts, up, latency_ms, source FROM checks ORDER BY ts")).toEqual([
      { ts: 1, up: 1, latency_ms: 42, source: "prober" },
      { ts: 2, up: 0, latency_ms: null, source: "watchdog" },
    ]);
  });
});

describe("applyCheck: internet vs services", () => {
  const inet = monitorRow({ id: "inet", name: "Home Internet", grp: "internet" });
  const svc = monitorRow({ id: "svc", name: "Svc" });
  const addMonitor = (m: ReturnType<typeof monitorRow>) =>
    db().prepare("INSERT INTO monitors (id, name, type, target, created_at, grp, display) VALUES (?,?,?,?,?,?,?)")
      .bind(m.id, m.name, m.type, m.target, m.created_at, m.grp, m.display).run();

  it("opens a SILENT service incident while the internet is down, and recovers it silently", async () => {
    const env = testEnv();
    await addMonitor(inet);
    await addMonitor(svc);
    await applyCheck(env, inet, false, null, 1_000, "prober");
    await applyCheck(env, svc, false, null, 1_000, "prober");
    expect((await incidents()).map((i) => [i.monitor_id, i.silent])).toEqual([["inet", 0], ["svc", 1]]);
    expect(slackTexts()).toEqual(["🔴 Home Internet is DOWN"]);

    await applyCheck(env, inet, true, 5, 2_000, "prober");
    await applyCheck(env, svc, true, 5, 2_000, "prober");
    expect(slackTexts()).toEqual(["🔴 Home Internet is DOWN", "🟢 Home Internet recovered"]);
    expect((await incidents()).every((i) => i.resolved_at === 2_000)).toBe(true);
  });

  it("promotes a silent service incident to loud once the internet is back but the service is still down", async () => {
    const env = testEnv();
    await addMonitor(inet);
    await addMonitor(svc);
    await applyCheck(env, inet, false, null, 1_000, "prober");
    await applyCheck(env, svc, false, null, 1_000, "prober");
    await applyCheck(env, inet, true, 5, 2_000, "prober");
    await applyCheck(env, svc, false, null, 2_000, "prober");

    const svcInc = (await incidents()).find((i) => i.monitor_id === "svc")!;
    expect(svcInc.silent).toBe(0);
    expect(svcInc.started_at).toBe(1_000); // keeps the original start
    expect(slackTexts()).toEqual(["🔴 Home Internet is DOWN", "🟢 Home Internet recovered", "🔴 Svc is DOWN"]);

    // ...and its recovery is now announced too.
    await applyCheck(env, svc, true, 5, 3_000, "prober");
    expect(slackTexts().at(-1)).toBe("🟢 Svc recovered");
  });

  it("alerts a service outage normally when the internet is fine", async () => {
    const env = testEnv();
    await addMonitor(inet);
    await addMonitor(svc);
    await applyCheck(env, inet, true, 5, 1_000, "prober");
    await applyCheck(env, svc, false, null, 1_000, "prober");
    expect((await incidents())[0]).toMatchObject({ monitor_id: "svc", silent: 0 });
    expect(slackTexts()).toEqual(["🔴 Svc is DOWN"]);
  });

  it("never silences an internet monitor", async () => {
    const env = testEnv();
    const inet2 = monitorRow({ id: "inet2", name: "Backup line", grp: "internet" });
    await addMonitor(inet);
    await addMonitor(inet2);
    await applyCheck(env, inet, false, null, 1_000, "prober");
    await applyCheck(env, inet2, false, null, 1_000, "prober");
    expect((await incidents()).map((i) => i.silent)).toEqual([0, 0]);
  });
});

describe("ingest batches", () => {
  it("processes internet monitors first so services in the same batch see the line state", async () => {
    // The service is listed FIRST, but the line is down in this same batch.
    const r = await ingest([service(false), internet(false)]);
    expect(await r.json()).toEqual({ ok: true, accepted: 2 });
    const inc = await incidents();
    expect(inc.find((i) => i.monitor_id === "torrent")!.silent).toBe(1);
    expect(slackTexts()).toEqual(["🔴 Home Internet is DOWN"]);
  });
});

describe("cron watchdog", () => {
  it("writes a synthetic down for a monitor whose last check is stale and up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      await ingest([service(true)]);
      vi.setSystemTime(1_000_000 + STALE_MS + 1);
      await runCron();
      const checks = await rows("SELECT up, source FROM checks ORDER BY id");
      expect(checks).toEqual([{ up: 1, source: "prober" }, { up: 0, source: "watchdog" }]);
      expect(await incidents()).toHaveLength(1);
      expect(slackTexts()).toEqual(["🔴 Torrent is DOWN"]);

      // Running again doesn't pile on: the last check is now down.
      await runCron();
      expect(await rows("SELECT id FROM checks")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps recording downtime while the prober stays silent, without new incidents or alerts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = 20_000 * 86_400_000 + 3_600_000; // 01:00 UTC, so the whole test sits in one UTC day
      vi.setSystemTime(t0);
      await ingest([service(true)]);
      // The prober dies. One cron tick a minute for the next hour.
      for (let min = 3; min <= 62; min++) {
        vi.setSystemTime(t0 + min * 60_000);
        await runCron();
      }
      const checks = await rows<{ up: number; source: string }>("SELECT up, source FROM checks ORDER BY id");
      expect(checks).toHaveLength(61);
      expect(checks.slice(1).every((c) => c.up === 0 && c.source === "watchdog")).toBe(true);
      expect(await incidents()).toHaveLength(1);
      expect(slackTexts()).toEqual(["🔴 Torrent is DOWN"]);

      // An hour of silence now weighs like an hour, not like one failed check.
      const s = (await (await call("/api/status")).json()) as { monitors: Array<Record<string, any>> };
      expect(s.monitors[0]).toMatchObject({ up: false, stale: true });
      expect(s.monitors[0].uptime.d1).toBeLessThan(5);

      // The prober comes back: the incident closes and the monitor is live again.
      vi.setSystemTime(t0 + 63 * 60_000);
      await ingest([service(true)]);
      expect((await incidents())[0].resolved_at).toBe(t0 + 63 * 60_000);
      expect(slackTexts()).toEqual(["🔴 Torrent is DOWN", "🟢 Torrent recovered"]);
      const after = (await (await call("/api/status")).json()) as { monitors: Array<Record<string, any>> };
      expect(after.monitors[0]).toMatchObject({ up: true, stale: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fills in at the prober's own rate, so silent time weighs the same as probed time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = 20_000 * 86_400_000 + 3_600_000; // 01:00 UTC
      // A healthy prober: a check every 30s for 30 minutes (60 up checks).
      for (let i = 0; i < 60; i++) {
        vi.setSystemTime(t0 + i * 30_000);
        await ingest([service(true)]);
      }
      // Then silence. The cron ticks once a minute for the next 30 minutes.
      const died = t0 + 60 * 30_000;
      for (let min = 1; min <= 30; min++) {
        vi.setSystemTime(died + min * 60_000);
        await runCron();
      }
      const fill = await rows<{ ts: number }>("SELECT ts FROM checks WHERE source = 'watchdog' ORDER BY id");
      // Tick 2 opens the incident (1 row); ticks 3..30 add two rows each, 30s apart.
      expect(fill).toHaveLength(1 + 28 * 2);
      expect(fill.at(-1)!.ts - fill.at(-2)!.ts).toBe(30_000);
      expect(fill.at(-1)!.ts).toBe(died + 30 * 60_000);
      // 30 minutes up, 30 minutes silent: close to 50%, not 67%.
      await runCron();
      const s = (await (await call("/api/status")).json()) as { monitors: Array<Record<string, any>> };
      expect(s.monitors[0].uptime.d1).toBeGreaterThan(48);
      expect(s.monitors[0].uptime.d1).toBeLessThan(54);
    } finally {
      vi.useRealTimers();
    }
  });

  it("also fills in when the prober dies while the monitor was already down", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      await ingest([service(false)]);
      // Still reporting: nothing for the watchdog to do.
      vi.setSystemTime(1_000_000 + 60_000);
      await runCron();
      expect(await rows("SELECT id FROM checks")).toHaveLength(1);
      vi.setSystemTime(1_000_000 + STALE_MS + 1);
      await runCron();
      expect(await rows("SELECT up, source FROM checks ORDER BY id")).toEqual([
        { up: 0, source: "prober" },
        { up: 0, source: "watchdog" },
      ]);
      expect(slackTexts()).toEqual(["🔴 Torrent is DOWN"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops filling in once the outage is older than the cap (e.g. a monitor removed from the prober)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      await ingest([service(true)]);
      vi.setSystemTime(1_000_000 + STALE_MS + 1);
      await runCron(); // opens the incident
      // The window is measured from the last check the prober sent.
      vi.setSystemTime(1_000_000 + WATCHDOG_FILL_MS - 1);
      await runCron();
      expect(await rows("SELECT id FROM checks")).toHaveLength(3);
      vi.setSystemTime(1_000_000 + WATCHDOG_FILL_MS + 60_000);
      await runCron();
      await runCron();
      expect(await rows("SELECT id FROM checks")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failing step doesn't cancel the rest of the tick", async () => {
    const now = Date.now();
    await ingest([service(true)]);
    await db()
      .prepare("INSERT INTO subscribers (email, status, confirm_token, unsub_token, created_at) VALUES ('old@example.test', 'pending', 'c', 'u', ?)")
      .bind(now - PENDING_SUBSCRIBER_TTL_MS - 60_000)
      .run();
    // A D1 binding whose "latest check" query fails: the watchdog step throws.
    const real = db();
    const flaky = new Proxy(real, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("FROM checks WHERE monitor_id")) throw new Error("D1 unavailable");
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await runCron(testEnv({ DB: flaky as D1Database }));
    // The rollup and the prunes still ran.
    expect(await rows("SELECT total FROM daily_stats")).toEqual([{ total: 1 }]);
    expect(await rows("SELECT id FROM subscribers")).toEqual([]);
  });

  it("leaves fresh monitors alone", async () => {
    await ingest([service(true)]);
    await runCron();
    expect(await rows("SELECT id FROM checks")).toHaveLength(1);
    expect(await incidents()).toEqual([]);
  });

  it("rolls up before pruning, so history outlives raw-check retention", async () => {
    const DAY = 86_400_000;
    const now = 20_000 * DAY + DAY / 2; // fixed UTC noon
    const today = 20_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      const old = now - RETENTION_MS - 60_000; // just past raw retention, day today-90
      await db().batch([
        db().prepare("INSERT INTO checks (monitor_id, ts, up, latency_ms, source) VALUES ('m', ?, 1, 1, 'prober')").bind(old),
        db().prepare("INSERT INTO speedtests (ts, download_mbps, upload_mbps) VALUES (?, 1, 1)").bind(old),
        db().prepare("INSERT INTO speedtests (ts, download_mbps, upload_mbps) VALUES (?, 1, 1)").bind(now),
        db().prepare("INSERT INTO daily_stats (monitor_id, day_idx, total, ups) VALUES ('m', ?, 1, 1)").bind(today - 91),
      ]);
      await runCron();
      // The old check is folded into daily_stats before being pruned...
      expect(await rows("SELECT day_idx, total, ups FROM daily_stats ORDER BY day_idx")).toEqual([
        { day_idx: today - 90, total: 1, ups: 1 },
      ]);
      expect(await rows("SELECT id FROM checks")).toEqual([]);
      // ...old speedtests and daily_stats older than 90 days are gone, recent ones stay.
      expect(await rows("SELECT ts FROM speedtests")).toEqual([{ ts: now }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("monitors removed from the prober's config", () => {
  type Status = { overall: string; monitors: Array<{ id: string; up: boolean }>; incidents: Array<Record<string, any>> };
  const status = async () => (await (await call("/api/status")).json()) as Status;
  const ids = (s: Status) => s.monitors.map((m) => m.id);
  const old = service(true, { id: "old-svc", name: "Old Service" });

  /** Both monitors report at t0, then only the internet line keeps reporting. Returns the time old-svc's incident opened. */
  async function dropOldService(t0: number): Promise<number> {
    vi.setSystemTime(t0);
    await ingest([internet(true), old]);
    const opened = t0 + STALE_MS + 1;
    vi.setSystemTime(opened);
    await ingest([internet(true)]);
    await runCron();
    return opened;
  }

  it("is retired after the fill window: incident closed quietly, then left off the page", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const opened = await dropOldService(1_000_000);
      expect(slackTexts()).toEqual(["🔴 Old Service is DOWN"]);
      // Until then it is shown as down, like any silent monitor.
      let s = await status();
      expect(ids(s)).toEqual(["home-internet", "old-svc"]);
      expect(s.overall).toBe("partial");

      const retiredAt = opened + WATCHDOG_FILL_MS + 60_000;
      vi.setSystemTime(retiredAt);
      await ingest([internet(true)]);
      await runCron();
      expect((await incidents()).map((i) => [i.monitor_id, i.resolved_at])).toEqual([["old-svc", retiredAt]]);
      expect(slackTexts()).toEqual(["🔴 Old Service is DOWN"]); // no "recovered": it didn't

      // No more fill-in rows, and once the last one has aged it is no longer listed.
      const before = (await rows("SELECT id FROM checks WHERE monitor_id = 'old-svc'")).length;
      vi.setSystemTime(retiredAt + RETIRED_HIDE_MS + 60_000);
      await ingest([internet(true)]);
      await runCron();
      expect(await rows("SELECT id FROM checks WHERE monitor_id = 'old-svc'")).toHaveLength(before);
      s = await status();
      expect(ids(s)).toEqual(["home-internet"]);
      expect(s.overall).toBe("operational");
      // Nothing was deleted.
      expect(await rows("SELECT id FROM monitors ORDER BY id")).toEqual([{ id: "home-internet" }, { id: "old-svc" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("comes back when reported again, and a still-down return opens a fresh incident", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const opened = await dropOldService(1_000_000);
      const retiredAt = opened + WATCHDOG_FILL_MS + 60_000;
      vi.setSystemTime(retiredAt);
      await ingest([internet(true)]);
      await runCron();
      const back = retiredAt + RETIRED_HIDE_MS + 60_000;
      vi.setSystemTime(back);
      await ingest([internet(true), { ...old, up: false, latency_ms: null }]);
      const s = await status();
      expect(s.monitors.map((m) => [m.id, m.up])).toEqual([["home-internet", true], ["old-svc", false]]);
      const inc = await incidents();
      expect(inc).toHaveLength(2);
      expect(inc[1]).toMatchObject({ monitor_id: "old-svc", started_at: back, resolved_at: null });
      expect(slackTexts()).toEqual(["🔴 Old Service is DOWN", "🔴 Old Service is DOWN"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a removed internet monitor stops silencing service alerts once retired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The line is renamed in the prober config: "home-internet" is no longer reported.
      const line2 = internet(true, { id: "line-2", name: "Line 2" });
      vi.setSystemTime(1_000_000);
      await ingest([internet(true), line2, service(true)]);
      const opened = 1_000_000 + STALE_MS + 1;
      vi.setSystemTime(opened);
      await ingest([line2, service(true)]);
      await runCron();
      const retiredAt = opened + WATCHDOG_FILL_MS + 60_000;
      vi.setSystemTime(retiredAt);
      await ingest([line2, service(true)]);
      await runCron();
      net.reset();
      vi.spyOn(globalThis, "fetch").mockImplementation(net.handler);
      await ingest([line2, service(false)]);
      expect(slackTexts()).toEqual(["🔴 Torrent is DOWN"]);
      expect((await incidents()).at(-1)).toMatchObject({ monitor_id: "torrent", silent: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays hidden while the prober itself is briefly quiet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const opened = await dropOldService(1_000_000);
      const retiredAt = opened + WATCHDOG_FILL_MS + 60_000;
      vi.setSystemTime(retiredAt);
      await ingest([internet(true)]);
      await runCron();
      // An hour and a bit later the prober has been quiet for a few minutes.
      vi.setSystemTime(retiredAt + RETIRED_HIDE_MS + 10 * 60_000);
      await runCron();
      const s = await status();
      expect(s.monitors.map((m) => [m.id, m.up])).toEqual([["home-internet", false]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a long real outage is not retired just because the prober paused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The service has been down, and reported down, for eight days.
      const t0 = 1_000_000;
      vi.setSystemTime(t0);
      await ingest([internet(true), service(false)]);
      const later = t0 + WATCHDOG_FILL_MS + 86_400_000;
      vi.setSystemTime(later);
      await ingest([internet(true), service(false)]);
      // The prober pauses for three minutes; only the internet line has reported again so far.
      vi.setSystemTime(later + 3 * 60_000);
      await ingest([internet(true)]);
      await runCron();
      const inc = await incidents();
      expect(inc).toHaveLength(1);
      expect(inc[0]).toMatchObject({ monitor_id: "torrent", started_at: t0, resolved_at: null });
      // The pause is recorded as downtime, measured from the prober's last check.
      expect(await rows("SELECT id FROM checks WHERE source = 'watchdog'")).toHaveLength(1);
      expect(ids(await status())).toEqual(["home-internet", "torrent"]);
      expect(slackTexts()).toEqual(["🔴 Torrent is DOWN"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the watchdog acts on the newest check, not on an earlier snapshot", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      await ingest([internet(true), service(true)]);
      const tick = 1_000_000 + STALE_MS + 1;
      vi.setSystemTime(tick);
      // While the cron is busy alerting for the internet line, a late heartbeat lands.
      let landed = false;
      net.overrides.push(async (c) => {
        if (!landed && new URL(c.url).host === "slack.com") {
          landed = true;
          await db()
            .prepare("INSERT INTO checks (monitor_id, ts, up, latency_ms, source) VALUES ('torrent', ?, 1, 80, 'prober')")
            .bind(tick)
            .run();
        }
        return undefined;
      });
      await runCron();
      expect(landed).toBe(true);
      expect((await incidents()).map((i) => i.monitor_id)).toEqual(["home-internet"]);
      expect(await rows("SELECT id FROM checks WHERE monitor_id = 'torrent' AND source = 'watchdog'")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never retires anything while the whole prober is dead", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      await ingest([internet(true), service(true)]);
      const opened = 1_000_000 + STALE_MS + 1;
      vi.setSystemTime(opened);
      await runCron();
      vi.setSystemTime(opened + WATCHDOG_FILL_MS + RETIRED_HIDE_MS + 3_600_000);
      await runCron();
      await runCron();
      expect((await incidents()).every((i) => i.resolved_at === null)).toBe(true);
      const s = await status();
      expect(ids(s)).toEqual(["home-internet", "torrent"]);
      expect(s.overall).toBe("major");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("incidents under concurrent requests", () => {
  it("two simultaneous 'down' reports open one incident and send one alert", async () => {
    const env = testEnv();
    // e.g. the cron watchdog and a returning prober, or two overlapping heartbeats
    await Promise.all([
      applyCheck(env, monitorRow(), false, null, 1_000, "prober"),
      applyCheck(env, monitorRow(), false, null, 1_001, "watchdog"),
    ]);
    expect(await incidents()).toHaveLength(1);
    expect(slackTexts()).toHaveLength(1);
  });

  it("a recovery closes every open incident of the monitor, with one alert", async () => {
    const env = testEnv();
    // Duplicates left behind by the earlier, non-atomic open.
    await db().prepare("INSERT INTO incidents (monitor_id, started_at, resolved_at, silent) VALUES ('m1', 500, NULL, 0), ('m1', 600, NULL, 0)").run();
    await applyCheck(env, monitorRow(), false, null, 1_000, "prober");
    expect(await incidents()).toHaveLength(2); // no third one
    await Promise.all([
      applyCheck(env, monitorRow(), true, 10, 2_000, "prober"),
      applyCheck(env, monitorRow(), true, 10, 2_001, "prober"),
    ]);
    expect((await incidents()).every((i) => i.resolved_at !== null)).toBe(true);
    expect(slackTexts().filter((t) => t.includes("recovered"))).toHaveLength(1);
  });

  it("says so when the outage is a missing heartbeat rather than a failed check", async () => {
    const env = testEnv();
    await applyCheck(env, monitorRow(), true, 10, 0, "prober");
    await applyCheck(env, monitorRow(), false, null, 200_000, "watchdog");
    const line = net.to("slack.com")[0].body.blocks[0].text.text as string;
    expect(line).toContain("M1 is DOWN since");
    expect(line).toContain("no heartbeat from the prober");
  });
});

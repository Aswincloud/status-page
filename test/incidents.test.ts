import { describe, expect, it, vi } from "vitest";
import { applyCheck } from "../src/api";
import { RETENTION_MS, STALE_MS } from "../src/db";
import { db, ingest, internet, monitorRow, net, rows, runCron, service, testEnv } from "./helpers";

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

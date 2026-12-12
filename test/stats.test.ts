import { describe, expect, it } from "vitest";
import { rollupDaily } from "../src/db";
import { dayBuckets, latencySeries, recentIncidents, speedSummary, uptimePct24h, uptimePctDays } from "../src/stats";
import { db, rows } from "./helpers";

const DAY = 86_400_000;
const TODAY = 20_000;
const NOON = TODAY * DAY + DAY / 2;

const check = (ts: number, up: 0 | 1, latency: number | null = up ? 10 : null, id = "m") =>
  db().prepare("INSERT INTO checks (monitor_id, ts, up, latency_ms, source) VALUES (?, ?, ?, ?, 'prober')").bind(id, ts, up, latency);
const stat = (day: number, total: number, ups: number, id = "m") =>
  db().prepare("INSERT INTO daily_stats (monitor_id, day_idx, total, ups) VALUES (?, ?, ?, ?)").bind(id, day, total, ups);

describe("rollupDaily", () => {
  it("folds checks into per-day counters and is incremental via the cursor", async () => {
    await db().batch([check(NOON, 1), check(NOON + 1, 0), check(NOON - DAY, 1), check(NOON, 1, 5, "other")]);
    await rollupDaily(db());
    const snapshot = await rows("SELECT monitor_id, day_idx, total, ups FROM daily_stats ORDER BY monitor_id, day_idx");
    expect(snapshot).toEqual([
      { monitor_id: "m", day_idx: TODAY - 1, total: 1, ups: 1 },
      { monitor_id: "m", day_idx: TODAY, total: 2, ups: 1 },
      { monitor_id: "other", day_idx: TODAY, total: 1, ups: 1 },
    ]);
    expect(await rows("SELECT v FROM control WHERE k = 'rollup_cursor'")).toEqual([{ v: "4" }]);

    // Nothing new → nothing changes (no double counting).
    await rollupDaily(db());
    expect(await rows("SELECT monitor_id, day_idx, total, ups FROM daily_stats ORDER BY monitor_id, day_idx")).toEqual(snapshot);

    // New rows are added on top.
    await check(NOON + 2, 0).run();
    await rollupDaily(db());
    expect(await rows("SELECT total, ups FROM daily_stats WHERE monitor_id = 'm' AND day_idx = ?", TODAY)).toEqual([{ total: 3, ups: 1 }]);
  });

  it("is a no-op on an empty table", async () => {
    await rollupDaily(db());
    expect(await rows("SELECT * FROM control")).toEqual([]);
  });
});

describe("uptime", () => {
  it("24h: today counts fully, yesterday by the share still in the window", async () => {
    // At noon, half of yesterday is inside the trailing 24h.
    await db().batch([stat(TODAY, 10, 10), stat(TODAY - 1, 10, 0), stat(TODAY - 2, 100, 0)]);
    // (10 + 0*0.5) / (10 + 10*0.5) = 66.67%
    expect(await uptimePct24h(db(), "m", NOON)).toBeCloseTo(66.667, 2);
  });

  it("24h/7d/30d return null with no data", async () => {
    expect(await uptimePct24h(db(), "m", NOON)).toBeNull();
    expect(await uptimePctDays(db(), "m", 7, NOON)).toBeNull();
  });

  it("N days covers today and the previous N-1 days only", async () => {
    await db().batch([stat(TODAY, 1, 1), stat(TODAY - 6, 1, 0), stat(TODAY - 7, 50, 0)]);
    expect(await uptimePctDays(db(), "m", 7, NOON)).toBe(50);
    expect(await uptimePctDays(db(), "m", 30, NOON)).toBeCloseTo((1 / 52) * 100, 5);
  });
});

describe("dayBuckets", () => {
  it("returns `days` buckets, oldest first, classified up/down/partial/nodata", async () => {
    await db().batch([stat(TODAY, 4, 4), stat(TODAY - 1, 4, 0), stat(TODAY - 2, 4, 3), stat(TODAY - 3, 0, 0), stat(TODAY - 90, 1, 1)]);
    const b = await dayBuckets(db(), "m", NOON);
    expect(b).toHaveLength(90);
    expect(b[0].day).toBe((TODAY - 89) * DAY);
    expect(b.at(-1)).toEqual({ day: TODAY * DAY, state: "up", uptime: 100 });
    expect(b.at(-2)).toEqual({ day: (TODAY - 1) * DAY, state: "down", uptime: 0 });
    expect(b.at(-3)).toEqual({ day: (TODAY - 2) * DAY, state: "partial", uptime: 75 });
    expect(b.at(-4)).toEqual({ day: (TODAY - 3) * DAY, state: "nodata", uptime: null });
    expect(b.filter((x) => x.state === "nodata")).toHaveLength(87);
  });
});

describe("latencySeries", () => {
  it("returns the last 2h, with null for down checks", async () => {
    await db().batch([check(NOON - 3 * 3600_000, 1, 1), check(NOON - 60_000, 1, 20), check(NOON - 30_000, 0)]);
    expect(await latencySeries(db(), "m", NOON)).toEqual([
      { ts: NOON - 60_000, latency_ms: 20 },
      { ts: NOON - 30_000, latency_ms: null },
    ]);
  });

  it("down-samples evenly to maxPoints", async () => {
    await db().batch(Array.from({ length: 120 }, (_, i) => check(NOON - 120_000 + i * 1000, 1, i)));
    const s = await latencySeries(db(), "m", NOON);
    expect(s).toHaveLength(60);
    expect(s[0].latency_ms).toBe(0);
    expect(s[1].latency_ms).toBe(2);
  });
});

describe("speedSummary", () => {
  const sample = (ts: number, down: number, up: number, server: string | null = null) =>
    db().prepare("INSERT INTO speedtests (ts, download_mbps, upload_mbps, ping_ms, server, isp) VALUES (?, ?, ?, 5, ?, 'ISP')").bind(ts, down, up, server);

  it("is empty with no samples", async () => {
    expect(await speedSummary(db(), NOON)).toMatchObject({ latest: null, avgDown: null, peakUp: null, series: [], windowHours: 24 });
  });

  it("averages, peaks and reports the latest sample in the window", async () => {
    await db().batch([sample(NOON - 25 * 3600_000, 999, 999), sample(NOON - 7200_000, 100, 200, "A"), sample(NOON - 3600_000, 300, 100, "B")]);
    const s = await speedSummary(db(), NOON);
    expect(s).toMatchObject({ avgDown: 200, avgUp: 150, peakDown: 300, peakUp: 200, server: "B", isp: "ISP" });
    expect(s.latest).toEqual({ ts: NOON - 3600_000, down: 300, up: 100, ping: 5 });
    expect(s.series).toHaveLength(2);
  });

  it("down-samples the chart series", async () => {
    await db().batch(Array.from({ length: 200 }, (_, i) => sample(NOON - 200_000 + i * 1000, i, i)));
    expect((await speedSummary(db(), NOON)).series).toHaveLength(96);
  });
});

describe("recentIncidents", () => {
  it("joins names, filters to the window, orders newest first and limits", async () => {
    await db().batch([
      db().prepare("INSERT INTO monitors (id, name, type, target, created_at, grp) VALUES ('m', 'Mon', 'http', 'x', 0, 'service')"),
      ...Array.from({ length: 35 }, (_, i) =>
        db().prepare("INSERT INTO incidents (monitor_id, started_at, resolved_at, silent) VALUES ('m', ?, NULL, 0)").bind(NOON - i * 1000),
      ),
      db().prepare("INSERT INTO incidents (monitor_id, started_at) VALUES ('m', ?)").bind(NOON - 91 * DAY),
    ]);
    const r = await recentIncidents(db(), NOON);
    expect(r).toHaveLength(30);
    expect(r[0]).toEqual({ monitor_id: "m", monitor_name: "Mon", monitor_group: "service", silent: 0, started_at: NOON, resolved_at: null });
    expect(r.at(-1)!.started_at).toBe(NOON - 29_000);
  });
});

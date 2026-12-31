import { expect, test } from "@playwright/test";
import { E2E_INGEST_TOKEN, E2E_PORT } from "./constants";

const LOCAL = `http://127.0.0.1:${E2E_PORT}`;
const auth = { authorization: `Bearer ${E2E_INGEST_TOKEN}` };

// One serial flow: /api/status is edge-cached for 120s, so all writes happen
// first (beforeAll), and every read afterwards sees the same snapshot.
test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ request }) => {
  const ingest = await request.post("/api/ingest", {
    headers: auth,
    data: {
      checks: [
        { id: "svc-down", name: "Broken Service", type: "http", target: "http://10.0.0.5", group: "service", up: false, latency_ms: null },
        { id: "home-internet", name: "Home Internet", type: "tcp", target: "home.example.test:2222", group: "internet", display: "ISP fiber", up: true, latency_ms: 14 },
        { id: "svc-up", name: "Healthy Service", type: "http", target: "http://10.0.0.6", group: "service", up: true, latency_ms: 40 },
      ],
    },
  });
  expect(ingest.status()).toBe(200);
  expect(await ingest.json()).toEqual({ ok: true, accepted: 3 });

  const speed = await request.post("/api/speedtest", { headers: auth, data: { download_mbps: 321, upload_mbps: 298, ping_ms: 4, server: "Local" } });
  expect(speed.status()).toBe(200);
});

test("API: health, auth and routing", async ({ request }) => {
  expect(await (await request.get("/api/health")).text()).toBe("ok");
  expect((await request.post("/api/ingest", { headers: { authorization: "Bearer wrong" }, data: { checks: [] } })).status()).toBe(401);
  expect((await request.post("/api/speedtest", { data: { download_mbps: 1, upload_mbps: 1 } })).status()).toBe(401);
  expect((await request.post("/api/control-check")).status()).toBe(401);
  expect((await request.post("/api/request-test")).status()).toBe(401);
  expect((await request.get("/api/nope")).status()).toBe(404);
  // SSO isn't configured on this server: login is closed, providers list is empty.
  expect((await request.get("/api/auth/login", { maxRedirects: 0 })).status()).toBe(503);
  expect(await (await request.get("/api/auth/providers")).json()).toEqual({ providers: [] });
});

test("static page and API share the baseline security headers", async ({ request }) => {
  for (const path of ["/", "/app.js", "/theme.js", "/api/health"]) {
    const h = (await request.get(path)).headers();
    expect(h["x-content-type-options"], path).toBe("nosniff");
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["content-security-policy"], path).toBe("frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
  }
});

test("API: the cron watchdog runs cleanly", async ({ request }) => {
  const r = await request.get("/__scheduled?cron=*+*+*+*+*");
  expect(r.ok()).toBeTruthy();
});

test("API: /api/status aggregates the ingested checks", async ({ request }) => {
  const r = await request.get("/api/status");
  expect(r.status()).toBe(200);
  expect(r.headers()["cache-control"]).toBe("public, max-age=120");
  const s = await r.json();
  expect(s.overall).toBe("partial");
  expect(s.monitors.map((m: { id: string; up: boolean }) => [m.id, m.up])).toEqual([
    ["home-internet", true],
    ["svc-down", false],
    ["svc-up", true],
  ]);
  const line = s.monitors[0];
  expect(line).toMatchObject({ display: "ISP fiber", type: null, target: null, last_latency_ms: 14 });
  expect(s.incidents).toEqual([expect.objectContaining({ monitor_id: "svc-down", resolved_at: null, silent: 0 })]);
  expect(s.speed.latest).toMatchObject({ down: 321, up: 298 });
});

test("API: the incident feed is Atom and lists the open incident", async ({ request }) => {
  const r = await request.get("/api/feed.xml");
  expect(r.status()).toBe(200);
  expect(r.headers()["content-type"]).toBe("application/atom+xml; charset=utf-8");
  const body = await r.text();
  expect(body).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
  expect(body).toContain("<title>Broken Service is down</title>");
});

test("UI: renders the banner, monitors, incidents and speed with no outside requests", async ({ page, context }) => {
  const outside: string[] = [];
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith(LOCAL + "/")) return route.continue();
    outside.push(url);
    return route.abort("blockedbyclient");
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/");
  await expect(page.locator("#overall-title")).toHaveText("Internet up · service issue");
  await expect(page.locator("#overall-sub")).toHaveText("Broken Service is down");
  await expect(page.locator("#monitors")).toContainText("Home Internet");
  await expect(page.locator("#monitors")).toContainText("ISP fiber");
  await expect(page.locator("#monitors")).not.toContainText("home.example.test");
  await expect(page.locator("#services")).toBeVisible();
  await expect(page.locator("#service-list")).toContainText("Broken Service");
  await expect(page.locator("#service-list")).toContainText("Healthy Service");
  await expect(page.locator("#incident-list")).toContainText("Broken Service");
  await expect(page.locator("#speed")).toBeVisible();
  await expect(page.locator("#updated")).toContainText("Updated");
  await expect(page.locator(".site-foot")).toContainText("auto-refreshes every minute");
  await expect(page.locator('.site-foot a[href="/api/feed.xml"]')).toHaveText("Incident feed");
  await expect(page.locator('link[rel="alternate"][type="application/atom+xml"]')).toHaveAttribute("href", "/api/feed.xml");

  // The tab reflects the state: headline in the title, amber dot as the favicon.
  await expect(page).toHaveTitle("Internet up · service issue — aswincloud status");
  expect(decodeURIComponent((await page.locator('link[rel="icon"]').getAttribute("href"))!)).toContain("#ffd60a");
  // Day bars carry a text summary for assistive tech.
  await expect(page.locator("#monitors .daybar")).toHaveAttribute("role", "img");
  await expect(page.locator("#monitors .daybar")).toHaveAttribute("aria-label", /Daily uptime|No uptime history/);

  // Speed-alerts dialog: Tab stays inside it, Escape closes and restores focus.
  await page.locator("#sub-open").click();
  await expect(page.locator("#sub-email")).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("#sub-modal"))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(page.locator("#sub-modal")).toBeHidden();
  await expect(page.locator("#sub-open")).toBeFocused();

  expect(errors).toEqual([]);
  expect(outside).toEqual([]);
});

test("UI: uptime figures round down, never up to 100%", async ({ page }) => {
  const day = Date.UTC(2026, 0, 1);
  const monitor = {
    id: "home-internet", name: "Home Internet", group: "internet", type: null, target: null, display: "ISP fiber",
    up: true, stale: false, last_checked: Date.now(), last_latency_ms: 20,
    uptime: { d1: 99.996, d7: 100, d30: 98.386 },
    days: [
      { day, state: "partial", uptime: 99.9653 }, // one failed check out of 2880
      { day: day + 86_400_000, state: "up", uptime: 100 },
    ],
    latency: [{ ts: Date.now() - 60_000, latency_ms: 20 }, { ts: Date.now(), latency_ms: 20 }],
  };
  await page.route("**/api/status", (route) =>
    route.fulfill({ json: { generated_at: Date.now(), overall: "operational", monitors: [monitor], incidents: [], speed: { latest: null, series: [] } } }),
  );
  await page.goto("/");
  const stats = page.locator("#monitors .stat-val");
  await expect(stats).toHaveText(["99.99%", "100%", "98.38%"]);
  const cells = page.locator("#monitors .day");
  await expect(cells.nth(0)).toHaveAttribute("data-tip", /· 99\.96% up$/);
  await expect(cells.nth(0)).toHaveClass(/minor/);
  await expect(cells.nth(1)).toHaveAttribute("data-tip", /· 100% up$/);
  // A flat latency series gets distinct whole-number ticks.
  await expect(page.locator("#monitors .chart-y span")).toHaveText(["19", "20", "21"]);
});

test("UI: follows the system colour scheme until the visitor picks a theme", async ({ browser }) => {
  const context = await browser.newContext({ colorScheme: "light", baseURL: LOCAL });
  const page = await context.newPage();
  const html = page.locator("html");
  await page.goto("/");
  await expect(html).toHaveAttribute("data-theme", "light");
  // No saved choice yet: a system change is followed live.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveAttribute("data-theme", "light");
  // The toggle is an explicit choice: it survives a reload and beats the system setting.
  await page.locator("#theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveAttribute("data-theme", "dark");
  await context.close();
});

test("UI: on a phone, charts read on touch and tooltips stay on screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true, baseURL: LOCAL });
  const page = await context.newPage();
  await page.goto("/");
  const tip = page.locator("#tip");
  const onScreen = async () => {
    const box = (await tip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  };

  // Tap the speed chart: the reading appears and stays after the finger lifts.
  const chart = page.locator("#speed-card svg[data-chart]");
  await chart.scrollIntoViewIfNeeded();
  await chart.tap({ position: { x: 3, y: 40 } });
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("Download");
  await onScreen();
  // A tap elsewhere dismisses it.
  await page.locator(".speed-title").tap();
  await expect(tip).toBeHidden();

  // First and last day cells sit at the screen edges; their tooltip must not be cut off.
  const days = page.locator("#monitors .day");
  await days.first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(200); // scrolling dismisses tooltips; let it settle first
  for (const cell of [days.first(), days.last()]) {
    await cell.tap();
    await expect(tip).toBeVisible();
    await onScreen();
  }
  await context.close();
});

test("UI: a silent prober reads as 'no recent checks', and the footer age keeps counting", async ({ page }) => {
  const monitor = {
    id: "home-internet", name: "Home Internet", group: "internet", type: null, target: null, display: "ISP fiber",
    up: false, stale: true, last_checked: Date.now(), last_latency_ms: null,
    uptime: { d1: 50, d7: 90, d30: 95 }, days: [], latency: [],
  };
  await page.clock.install();
  await page.route("**/api/status", (route) =>
    route.fulfill({ json: { generated_at: Date.now(), overall: "major", monitors: [monitor], incidents: [], speed: { latest: null, series: [] } } }),
  );
  await page.goto("/");
  // Every monitor is stale: the banner says the data stopped, not that home is down.
  await expect(page.locator("#overall-title")).toHaveText("No recent monitoring data");
  await expect(page.locator("#overall")).toHaveClass(/overall--major/);
  await expect(page.locator("#monitors .pill")).toHaveText("No data");
  await expect(page.locator("#monitors .chart-now")).toContainText("no recent checks");
  await expect(page.locator("#monitors .chart-now")).not.toContainText("checked");
  await expect(page.locator("#updated")).toHaveText("Updated just now");
  await page.clock.fastForward(31_000);
  await expect(page.locator("#updated")).toHaveText("Updated 31s ago");
});

test("UI: charts place samples at their real time, so a gap in the data shows as a gap", async ({ page }) => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0);
  const HOUR = 3_600_000;
  // Two tests 15 minutes apart, then nothing for almost 12 hours, then one more.
  const series = [
    { ts: t0, down: 300, up: 300, ping: 5 },
    { ts: t0 + HOUR / 4, down: 200, up: 300, ping: 5 },
    { ts: t0 + 12 * HOUR, down: 100, up: 300, ping: 5 },
  ];
  const day = Date.UTC(2026, 0, 1);
  const monitor = {
    id: "home-internet", name: "Home Internet", group: "internet", type: null, target: null, display: "ISP fiber",
    up: true, stale: false, last_checked: Date.now(), last_latency_ms: 20,
    uptime: { d1: 100, d7: 100, d30: 100 },
    days: [{ day, state: "nodata", uptime: null }, { day: day + 86_400_000, state: "up", uptime: 100 }],
    // A failed check in the middle: the line breaks there, and each side keeps its own fill.
    latency: [0, 1, 2, 3, 4].map((i) => ({ ts: t0 + i * 60_000, latency_ms: i === 2 ? null : 20 })),
  };
  await page.route("**/api/status", (route) =>
    route.fulfill({
      json: {
        generated_at: Date.now(), overall: "operational", monitors: [monitor], incidents: [],
        speed: { latest: series[2], avgDown: 200, avgUp: 300, peakDown: 300, peakUp: 300, server: null, isp: null, windowHours: 24, series },
      },
    }),
  );
  await page.goto("/");

  // x positions (viewBox is 600 wide, 4 of padding): 0h, 0.25h and 12h.
  const line = (await page.locator("#speed-card svg[data-chart] path[stroke='var(--dl)']").getAttribute("d"))!;
  const xs = line.split(/[ML]/).filter(Boolean).map((seg) => Number(seg.trim().split(" ")[0]));
  expect(xs).toHaveLength(3);
  expect(xs[0]).toBe(4);
  expect(xs[1]).toBeCloseTo(4 + (0.25 / 12) * 592, 0);
  expect(xs[2]).toBe(596);

  // Hovering the empty stretch reads the nearest real sample, not an invented one.
  const svg = page.locator("#speed-card svg[data-chart]");
  await svg.scrollIntoViewIfNeeded();
  const box = (await svg.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
  await expect(page.locator("#tip")).toContainText("100 Mbps");
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2);
  await expect(page.locator("#tip")).toContainText("200 Mbps");

  // Latency: two separate runs, each with its own closed area.
  const area = (await page.locator("#monitors svg.chart path[fill^='url']").getAttribute("d"))!;
  expect(area.split("M")).toHaveLength(3);
  expect(area.split("Z")).toHaveLength(3);

  // The label under the day bar's left end is the first cell's (UTC) day.
  await expect(page.locator("#monitors .daybar-legend span").first()).toHaveText(/Jan 1/);
  await expect(page.locator("#monitors .day").first()).toHaveAttribute("data-tip", /^Jan 1 /);
});

test("UI: the sign-in provider menu works from the keyboard", async ({ page }) => {
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({ json: { providers: [{ id: "google", name: "Google" }, { id: "github", name: "GitHub" }, { id: "microsoft", name: "Microsoft" }] } }),
  );
  await page.goto("/");
  const btn = page.locator("#signin");
  const items = page.locator("#provider-menu [role=menuitem]");

  // Opening moves focus into the menu (it sits at the end of the document).
  await btn.focus();
  await page.keyboard.press("Enter");
  await expect(items).toHaveText(["Continue with Google", "Continue with GitHub", "Continue with Microsoft"]);
  await expect(btn).toHaveAttribute("aria-haspopup", "menu");
  await expect(btn).toHaveAttribute("aria-expanded", "true");
  await expect(items.nth(0)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await expect(items.nth(1)).toHaveAttribute("href", "/api/auth/login?provider=github");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(items.nth(2)).toBeFocused();

  // Escape closes it and hands focus back to the button.
  await page.keyboard.press("Escape");
  await expect(page.locator("#provider-menu")).toHaveCount(0);
  await expect(btn).toBeFocused();
  await expect(btn).toHaveAttribute("aria-expanded", "false");

  // With the mouse: the button toggles, and a click elsewhere closes.
  await btn.click();
  await expect(page.locator("#provider-menu")).toHaveCount(1);
  await btn.click();
  await expect(page.locator("#provider-menu")).toHaveCount(0);
  await btn.click();
  await page.locator("#overall-title").click();
  await expect(page.locator("#provider-menu")).toHaveCount(0);
});

test("UI: a failing line check while services still answer is not shown as a full outage", async ({ page }) => {
  const base = { type: null, target: null, stale: false, last_checked: Date.now(), uptime: { d1: 99, d7: 99, d30: 99 }, days: [], latency: [] };
  const started = Date.now() - 5 * 60_000;
  await page.route("**/api/status", (route) =>
    route.fulfill({
      json: {
        generated_at: Date.now(), overall: "major",
        monitors: [
          { ...base, id: "home-internet", name: "Home Internet", group: "internet", display: "ISP fiber", up: false, last_latency_ms: null },
          { ...base, id: "svc", name: "Torrent", group: "service", display: "app", up: true, last_latency_ms: 80 },
        ],
        incidents: [{ monitor_id: "home-internet", monitor_name: "Home Internet", monitor_group: "internet", silent: 0, started_at: started, resolved_at: null }],
        speed: { latest: null, series: [] },
      },
    }),
  );
  await page.goto("/");
  await expect(page.locator("#overall-title")).toHaveText("Home line check failing · services reachable");
  await expect(page.locator("#overall-sub")).toContainText("1 of 1 service still up");
  await expect(page.locator("#overall-sub")).not.toContainText("offline too");
  await expect(page.locator("#overall")).toHaveClass(/overall--partial/);
  await expect(page.locator("#monitors .pill")).toHaveText("Down"); // the line's own card is unchanged
  expect(decodeURIComponent((await page.locator('link[rel="icon"]').getAttribute("href"))!)).toContain("#ffd60a");
});

test("UI: day tooltips say how long the downtime was, and same-day incidents don't repeat the date", async ({ page }) => {
  const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const start = noon.getTime() - 3 * 86_400_000; // local midday: both ends fall on one day in any timezone
  const monitor = {
    id: "home-internet", name: "Home Internet", group: "internet", type: null, target: null, display: "ISP fiber",
    up: true, stale: false, last_checked: Date.now(), last_latency_ms: 20,
    uptime: { d1: 100, d7: 99.9, d30: 99.9 },
    days: [
      { day: today - 4 * 86_400_000, state: "nodata", uptime: null },
      { day: today - 3 * 86_400_000, state: "partial", uptime: 50 }, // first day with data: coverage unknown
      { day: today - 2 * 86_400_000, state: "partial", uptime: 99 }, // 1% of 24h
      { day: today - 86_400_000, state: "partial", uptime: 99.99 },
      { day: today, state: "up", uptime: 100 },
    ],
    latency: [{ ts: Date.now() - 60_000, latency_ms: 20 }, { ts: Date.now(), latency_ms: 20 }],
  };
  const incidents = [
    { monitor_id: "home-internet", monitor_name: "Home Internet", monitor_group: "internet", silent: 0, started_at: start, resolved_at: start + 14 * 60_000 },
    { monitor_id: "home-internet", monitor_name: "Home Internet", monitor_group: "internet", silent: 0, started_at: start - 86_400_000, resolved_at: start + 60_000 },
  ];
  await page.route("**/api/status", (route) =>
    route.fulfill({ json: { generated_at: Date.now(), overall: "operational", monitors: [monitor], incidents, speed: { latest: null, series: [] } } }),
  );
  await page.goto("/");
  const cells = page.locator("#monitors .day");
  await expect(cells.nth(0)).toHaveAttribute("data-tip", /· No data$/);
  await expect(cells.nth(1)).toHaveAttribute("data-tip", /· 50\.00% up$/);
  await expect(cells.nth(2)).toHaveAttribute("data-tip", /· 99\.00% up · about 14m down$/);
  await expect(cells.nth(3)).toHaveAttribute("data-tip", /· 99\.99% up · under 1m down$/);
  await expect(cells.nth(4)).toHaveAttribute("data-tip", /· 100% up$/);

  const when = page.locator("#incident-list .incident-when");
  await expect(when.nth(0)).toHaveText(/^\w+ \d+, 12:00 PM → 12:14 PM$/);
  await expect(when.nth(1)).toHaveText(/^\w+ \d+, 12:00 PM → \w+ \d+, 12:01 PM$/);
});

test("UI: the speed-alerts dialog names the actual threshold", async ({ page }) => {
  await page.goto("/");
  await page.locator("#sub-open").click();
  // 150 = SPEED_ALERT_MBPS from wrangler.jsonc (nothing stored in the control table here).
  await expect(page.locator("#sub-modal-text")).toHaveText(/drops below 150 Mbps\.$/);

  // A server-side failure isn't reported as the visitor's typo.
  await page.route("**/api/subscribe", (route) => route.fulfill({ status: 500, json: { error: "internal error" } }));
  await page.locator("#sub-email").fill("someone@example.test");
  await page.locator("#sub-submit").click();
  await expect(page.locator("#sub-msg")).toHaveText(/Something went wrong/);
  await page.unroute("**/api/subscribe");
  await page.route("**/api/subscribe", (route) => route.fulfill({ status: 400, json: { error: "invalid_email" } }));
  await page.locator("#sub-submit").click();
  await expect(page.locator("#sub-msg")).toHaveText(/valid email/);
});

test("a page address that doesn't exist shows a 404 page with a link home", async ({ page }) => {
  const res = await page.goto("/no-such-page");
  expect(res!.status()).toBe(404);
  await expect(page.locator("h1")).toHaveText("Page not found");
  await page.getByRole("link", { name: /status page/ }).click();
  await expect(page.locator("#overall-title")).toBeVisible();
});

test("UI: an unchanged banner is left alone on a refresh (the live region isn't re-announced)", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#overall-title")).toHaveText("Internet up · service issue");
  await page.evaluate(() => {
    (window as any).__bannerChanges = 0;
    new MutationObserver((list) => ((window as any).__bannerChanges += list.length)).observe(document.querySelector("#overall")!, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  // Coming back to the tab triggers a refresh; wait until it has rendered.
  const refreshed = page.waitForResponse("**/api/status");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await refreshed;
  await expect.poll(() => page.evaluate(() => document.querySelector("#monitors")!.getAttribute("aria-busy"))).toBeNull();
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => (window as any).__bannerChanges)).toBe(0);
  // ...and a real change still gets through.
  await page.route("**/api/status", (route) =>
    route.fulfill({ json: { generated_at: Date.now(), overall: "unknown", monitors: [], incidents: [], speed: { latest: null, series: [] } } }),
  );
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator("#overall-title")).toHaveText("No monitors yet");
  expect(await page.evaluate(() => (window as any).__bannerChanges)).toBeGreaterThan(0);
});

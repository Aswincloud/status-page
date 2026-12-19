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
  for (const path of ["/", "/app.js", "/api/health"]) {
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

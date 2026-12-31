import { describe, expect, it, vi } from "vitest";
import { CONFIRM_DAILY_MAX, CONFIRM_RESEND_GAP_MS } from "../src/api";
import { PENDING_SUBSCRIBER_TTL_MS, bumpDailyCounter, getControl, setControl } from "../src/db";
import { call, db, net, OWNER, rows, runCron, sessionCookie, testEnv } from "./helpers";

const subscribe = (email: unknown, headers: Record<string, string> = {}, e = testEnv()) =>
  call("/api/subscribe", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ email }) }, e);
type Sub = { email: string; status: string; confirm_token: string; unsub_token: string };
const subs = () => rows<Sub>("SELECT email, status, confirm_token, unsub_token FROM subscribers ORDER BY id");
const mails = () => net.to("api.resend.com").map((c) => c.body);
/** Press the button on a confirm/unsubscribe landing page (the state-changing POST). */
const press = (path: string) => call(path, { method: "POST" });
const tokenFrom = (text: string, kind: "confirm" | "unsubscribe") =>
  decodeURIComponent(new RegExp(`/api/subscribe/${kind}\\?token=([^\\s"]+)`).exec(text)![1]);

describe("POST /api/subscribe", () => {
  it("503s when email isn't configured", async () => {
    expect((await subscribe("a@example.test", {}, testEnv({ RESEND_API_KEY: undefined }))).status).toBe(503);
  });

  it.each(["", "nope", "a@b", "a b@example.test", `${"x".repeat(250)}@example.test`, 42])("rejects %j", async (email) => {
    const r = await subscribe(email);
    expect(r.status).toBe(400);
    expect(await subs()).toEqual([]);
  });

  it.each(["@example.test", "a@", "a@.test", "a@example.", "a@@example.test", "a@b@example.test", "a\t@example.test", "a@exa mple.test"])(
    "rejects the malformed address %j",
    async (email) => {
      expect((await subscribe(email)).status).toBe(400);
    },
  );

  it.each(["a@b.c", "first.last+tag@sub.example.test", "a@b..c", "a@.b.c"])("accepts %j like before", async (email) => {
    expect((await subscribe(email)).status).toBe(200);
  });

  it("rejects a long adversarial address quickly", async () => {
    const t0 = Date.now();
    expect((await subscribe("!@" + "!.".repeat(100_000))).status).toBe(400);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("400s (not 500) on a JSON null body", async () => {
    const r = await call("/api/subscribe", { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    expect(r.status).toBe(400);
  });

  it("creates a pending subscriber and sends a confirm link (double opt-in)", async () => {
    const r = await subscribe("  Alice@Example.TEST ");
    expect(await r.json()).toEqual({ ok: true, status: "pending" });
    const [s] = await subs();
    expect(s).toMatchObject({ email: "alice@example.test", status: "pending" });
    expect(s.confirm_token).toMatch(/^[0-9a-f]{48}$/);

    const [mail] = mails();
    expect(mail.to).toEqual(["alice@example.test"]);
    expect(tokenFrom(mail.text, "confirm")).toBe(s.confirm_token);
    expect(mail.text).toContain("https://status.example.test/api/subscribe/confirm?token=");
  });

  it("confirm activates and sends a welcome with the unsubscribe link; unsubscribe removes", async () => {
    await subscribe("alice@example.test");
    const confirmToken = tokenFrom(mails()[0].text, "confirm");

    const c = await press(`/api/subscribe/confirm?token=${confirmToken}`);
    expect(await c.text()).toContain("subscribed ✓");
    expect((await subs())[0].status).toBe("active");
    const unsub = tokenFrom(mails()[1].text, "unsubscribe");

    expect(await (await press(`/api/subscribe/unsubscribe?token=${unsub}`)).text()).toContain("Unsubscribed");
    expect(await subs()).toEqual([]);
    expect(await (await press(`/api/subscribe/unsubscribe?token=${unsub}`)).text()).toContain("Already removed");
  });

  it("rejects missing or unknown confirm/unsubscribe tokens", async () => {
    expect(await (await call("/api/subscribe/confirm")).text()).toContain("Invalid link");
    expect(await (await call("/api/subscribe/confirm?token=bogus")).text()).toContain("Link expired");
    expect(await (await call("/api/subscribe/unsubscribe")).text()).toContain("Invalid link");
  });

  it("an empty token can't match an owner-activated row (confirm_token = '')", async () => {
    await subscribe(OWNER, { cookie: await sessionCookie() });
    expect(await (await call("/api/subscribe/confirm?token=")).text()).toContain("Invalid link");
  });

  it("re-subscribing an active address sends nothing and doesn't reveal it", async () => {
    await subscribe("alice@example.test");
    await press(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
    net.reset();
    const r = await subscribe("alice@example.test");
    expect(await r.json()).toEqual({ ok: true, status: "pending" });
    expect(net.calls).toEqual([]);
  });

  it("re-subscribing a pending address within the resend gap sends nothing and keeps the first link valid", async () => {
    await subscribe("alice@example.test");
    const before = (await subs())[0];
    for (let i = 0; i < 3; i++) {
      expect(await (await subscribe("alice@example.test")).json()).toEqual({ ok: true, status: "pending" });
    }
    expect(mails()).toHaveLength(1);
    expect((await subs())[0].confirm_token).toBe(before.confirm_token);
    expect(await (await press(`/api/subscribe/confirm?token=${before.confirm_token}`)).text()).toContain("subscribed ✓");
  });

  it("repeats for one pending address don't use up the global rate limit", async () => {
    for (let i = 0; i < 8; i++) await subscribe("alice@example.test");
    expect((await subscribe("bob@example.test")).status).toBe(200);
    expect(mails().map((m) => m.to[0])).toEqual(["alice@example.test", "bob@example.test"]);
  });

  it("re-subscribing a pending address after the gap rotates the confirm token but keeps the unsubscribe token", async () => {
    await subscribe("alice@example.test");
    const before = (await subs())[0];
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_RESEND_GAP_MS + 1);
    await subscribe("alice@example.test");
    expect(mails()).toHaveLength(2);
    const after = (await subs())[0];
    expect(after.confirm_token).not.toBe(before.confirm_token);
    expect(after.unsub_token).toBe(before.unsub_token);
    expect(await (await press(`/api/subscribe/confirm?token=${before.confirm_token}`)).text()).toContain("Link expired");
  });

  it("says so when the confirmation email can't be sent, and a retry right away works", async () => {
    net.overrides.push((c) => (new URL(c.url).host === "api.resend.com" ? new Response("quota", { status: 429 }) : undefined));
    const failed = await subscribe("alice@example.test");
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "send_failed" });
    expect(await subs()).toEqual([]); // no unverified address left behind

    net.overrides.length = 0;
    const retry = await subscribe("alice@example.test");
    expect(await retry.json()).toEqual({ ok: true, status: "pending" });
    const [s] = await subs();
    expect(tokenFrom(mails().at(-1).text, "confirm")).toBe(s.confirm_token);
  });

  it("a failed re-send keeps the link from the earlier email valid", async () => {
    await subscribe("alice@example.test");
    const [first] = await subs();
    // Past the resend gap, so the next request tries to mail a new link.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_RESEND_GAP_MS + 1000);
    net.overrides.push((c) => (new URL(c.url).host === "api.resend.com" ? new Response("down", { status: 500 }) : undefined));
    expect((await subscribe("alice@example.test")).status).toBe(502);
    expect(await subs()).toEqual([first]);
    net.overrides.length = 0;

    expect((await press(`/api/subscribe/confirm?token=${first.confirm_token}`)).status).toBe(200);
    expect((await subs())[0].status).toBe("active");
  });

  it("rate-limits new pending subscribes to 5 a minute", async () => {
    for (let i = 0; i < 5; i++) expect((await subscribe(`u${i}@example.test`)).status).toBe(200);
    const r = await subscribe("u5@example.test");
    expect(r.status).toBe(429);
    expect(mails()).toHaveLength(5);
  });

  it.each(["eve<alice@example.test>", "alice@example.test,bob@example.test", '"x"alice@example.test', "a(c)@example.test", "group:alice@example.test;", "a\\b@example.test", "a\u0000@example.test", "a\u00a0@example.test"])(
    "rejects %j: address-header syntax is not an address",
    async (email) => {
      expect((await subscribe(email)).status).toBe(400);
      expect(mails()).toEqual([]);
    },
  );

  it("caps confirmation emails per day across all addresses", async () => {
    const DAY = 86_400_000;
    const t0 = 20_000 * DAY + 1000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Spread out so the per-minute limit never triggers.
      for (let i = 0; i < CONFIRM_DAILY_MAX; i++) {
        vi.setSystemTime(t0 + i * 61_000);
        expect((await subscribe(`u${i}@example.test`)).status).toBe(200);
      }
      vi.setSystemTime(t0 + CONFIRM_DAILY_MAX * 61_000);
      expect((await subscribe("late@example.test")).status).toBe(429);
      expect(mails()).toHaveLength(CONFIRM_DAILY_MAX);
      expect((await subs()).some((s) => s.email === "late@example.test")).toBe(false);
      // The signed-in owner's own address needs no confirmation email and still works.
      expect((await subscribe(OWNER, { cookie: await sessionCookie() })).status).toBe(200);
      // A new UTC day starts a new count.
      vi.setSystemTime(t0 + DAY);
      expect((await subscribe("late@example.test")).status).toBe(200);
      expect(await getControl(db(), "confirm_mails")).toBe("20001:1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the daily counter counts up within a day and restarts on the next", async () => {
    const DAY = 86_400_000;
    expect(await bumpDailyCounter(db(), "k", 5 * DAY)).toBe(1);
    expect(await bumpDailyCounter(db(), "k", 5 * DAY + 1)).toBe(2);
    expect(await Promise.all([1, 2, 3].map(() => bumpDailyCounter(db(), "k", 5 * DAY + 2)))).toEqual([3, 4, 5]);
    expect(await bumpDailyCounter(db(), "k", 6 * DAY)).toBe(1);
    expect(await bumpDailyCounter(db(), "k", 15 * DAY)).toBe(1); // day 15 vs a stored "6:…": prefix must match whole
    expect(await bumpDailyCounter(db(), "k", 1 * DAY)).toBe(1); // "1" is a prefix of "15"
  });

  it("the signed-in owner subscribing their own email skips opt-in", async () => {
    const r = await subscribe("OWNER@example.test", { cookie: await sessionCookie() });
    expect(await r.json()).toEqual({ ok: true, status: "active" });
    expect((await subs())[0]).toMatchObject({ email: OWNER, status: "active" });
    expect(mails()[0].subject).toBe("You're subscribed to aswincloud status alerts");
  });

  it("a signed-in owner subscribing SOMEONE ELSE still goes through opt-in", async () => {
    const r = await subscribe("victim@example.test", { cookie: await sessionCookie() });
    expect(await r.json()).toEqual({ ok: true, status: "pending" });
  });

  it("a second click on a used confirm link does not re-send the welcome email", async () => {
    await subscribe("alice@example.test");
    const link = `/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`;
    expect(await (await press(link)).text()).toContain("subscribed ✓");
    expect(await (await press(link)).text()).toContain("Already confirmed");
    expect(mails()).toHaveLength(2); // confirm + ONE welcome
    expect((await subs())[0].status).toBe("active");
  });

  it("concurrent clicks on the confirm link send exactly one welcome email", async () => {
    await subscribe("alice@example.test");
    const link = `/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`;
    await Promise.all([press(link), press(link), press(link)]);
    expect(mails()).toHaveLength(2);
  });

  it("the welcome email quotes the live (owner-edited) threshold, not the env default", async () => {
    await setControl(db(), "speed_alert_mbps", "80");
    await subscribe("alice@example.test");
    await press(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
    expect(mails()[1].text).toContain("below 80 Mbps");
    expect(mails()[1].html).toContain("below 80 Mbps");
  });

  it("opening the emailed links changes nothing: GET only shows a button", async () => {
    await subscribe("alice@example.test");
    const confirmToken = tokenFrom(mails()[0].text, "confirm");
    for (let i = 0; i < 2; i++) {
      const page = await (await call(`/api/subscribe/confirm?token=${confirmToken}`)).text();
      expect(page).toContain('<form method="post" action="/api/subscribe/confirm">');
      expect(page).toContain(`name="token" value="${confirmToken}"`);
      expect(page).toContain("alice@example.test");
    }
    expect((await subs())[0].status).toBe("pending");
    expect(mails()).toHaveLength(1); // no welcome email yet

    await press(`/api/subscribe/confirm?token=${confirmToken}`);
    const unsub = tokenFrom(mails()[1].text, "unsubscribe");
    const page = await (await call(`/api/subscribe/unsubscribe?token=${unsub}`)).text();
    expect(page).toContain('<form method="post" action="/api/subscribe/unsubscribe">');
    expect((await subs())[0].status).toBe("active"); // still subscribed
    expect(await (await call(`/api/subscribe/confirm?token=${confirmToken}`)).text()).toContain("Already confirmed");
  });

  it("the landing-page button posts the token as a form field", async () => {
    await subscribe("alice@example.test");
    const form = (token: string) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
    const c = await call("/api/subscribe/confirm", form(tokenFrom(mails()[0].text, "confirm")));
    expect(await c.text()).toContain("subscribed ✓");
    const u = await call("/api/subscribe/unsubscribe", form(tokenFrom(mails()[1].text, "unsubscribe")));
    expect(await u.text()).toContain("Unsubscribed");
    expect(await subs()).toEqual([]);
    expect(await (await call("/api/subscribe/confirm", { method: "POST" })).text()).toContain("Invalid link");
    expect(await (await call("/api/subscribe/unsubscribe", { method: "POST", body: "not a form" })).text()).toContain("Invalid link");
  });

  it("emails that carry an unsubscribe link also carry one-click List-Unsubscribe headers", async () => {
    await subscribe("alice@example.test");
    expect(mails()[0].headers).toBeUndefined(); // confirmation: nothing to unsubscribe from yet
    await press(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
    const welcome = mails()[1];
    const url = `https://status.example.test/api/subscribe/unsubscribe?token=${(await subs())[0].unsub_token}`;
    expect(welcome.headers).toEqual({ "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    // A mail provider's one-click request: POST to that URL with this exact body.
    const r = await call(new URL(url).pathname + new URL(url).search, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(await r.text()).toContain("Unsubscribed");
    expect(await subs()).toEqual([]);
  });

  it("landing pages escape what they echo", async () => {
    await db().prepare("INSERT INTO subscribers (email, status, confirm_token, unsub_token, created_at) VALUES (?, 'pending', ?, 'u', ?)")
      .bind(`"><b>@example.test`, `t"><i>`, Date.now()).run();
    const page = await (await call(`/api/subscribe/confirm?token=${encodeURIComponent('t"><i>')}`)).text();
    expect(page).not.toContain("<b>");
    expect(page).not.toContain("<i>");
    expect(page).toContain("&lt;b&gt;@example.test");
  });

  it("the cron drops sign-ups left unconfirmed for a week, and nothing else", async () => {
    const old = Date.now() - PENDING_SUBSCRIBER_TTL_MS - 1000;
    const ins = (email: string, status: string, at: number) =>
      db().prepare("INSERT INTO subscribers (email, status, confirm_token, unsub_token, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(email, status, `c-${email}`, `u-${email}`, at).run();
    await ins("stale-pending@example.test", "pending", old);
    await ins("old-active@example.test", "active", old);
    await ins("fresh-pending@example.test", "pending", Date.now());
    await runCron();
    expect((await subs()).map((s) => s.email)).toEqual(["old-active@example.test", "fresh-pending@example.test"]);
  });

  it("confirm/unsubscribe pages are uncacheable, unindexed and send no referrer", async () => {
    for (const path of ["/api/subscribe/confirm?token=bogus", "/api/subscribe/unsubscribe?token=bogus"]) {
      const r = await call(path);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("x-robots-tag")).toBe("noindex");
    }
  });
});

describe("PATCH /api/subscribe/threshold", () => {
  const patch = (body: unknown, headers: Record<string, string> = {}) =>
    call("/api/subscribe/threshold", { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("requires an owner session (the control token is not enough)", async () => {
    expect((await patch({ mbps: 100 })).status).toBe(401);
    expect((await patch({ mbps: 100 }, { authorization: "Bearer test-control-token" })).status).toBe(401);
    expect((await patch({ mbps: 100 }, { cookie: await sessionCookie("someone@example.test") })).status).toBe(401);
  });

  it.each([0, -1, 100001, "abc", null])("rejects %j", async (mbps) => {
    expect((await patch({ mbps }, { cookie: await sessionCookie() })).status).toBe(400);
  });

  it("400s (not 500) on a JSON null body", async () => {
    expect((await patch(null, { cookie: await sessionCookie() })).status).toBe(400);
  });

  it("stores a rounded threshold", async () => {
    const r = await patch({ mbps: 99.6 }, { cookie: await sessionCookie() });
    expect(await r.json()).toEqual({ ok: true, mbps: 100 });
    expect(await rows("SELECT v FROM control WHERE k = 'speed_alert_mbps'")).toEqual([{ v: "100" }]);
  });
});

describe("speedtest → subscriber alert", () => {
  it("a slow sample reaches confirmed subscribers", async () => {
    await subscribe("alice@example.test");
    await press(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
    net.reset();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600_000);
    const r = await call("/api/speedtest", {
      method: "POST",
      headers: { authorization: "Bearer test-ingest-token", "content-type": "application/json" },
      body: JSON.stringify({ download_mbps: 20, upload_mbps: 300 }),
    });
    expect(r.status).toBe(200);
    expect(mails().map((m) => m.to[0])).toEqual(["alice@example.test"]);
  });
});

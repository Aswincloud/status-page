import { describe, expect, it, vi } from "vitest";
import { CONFIRM_RESEND_GAP_MS } from "../src/api";
import { setControl } from "../src/db";
import { call, db, net, OWNER, rows, sessionCookie, testEnv } from "./helpers";

const subscribe = (email: unknown, headers: Record<string, string> = {}, e = testEnv()) =>
  call("/api/subscribe", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ email }) }, e);
type Sub = { email: string; status: string; confirm_token: string; unsub_token: string };
const subs = () => rows<Sub>("SELECT email, status, confirm_token, unsub_token FROM subscribers ORDER BY id");
const mails = () => net.to("api.resend.com").map((c) => c.body);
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

    const c = await call(`/api/subscribe/confirm?token=${confirmToken}`);
    expect(await c.text()).toContain("You're subscribed");
    expect((await subs())[0].status).toBe("active");
    const unsub = tokenFrom(mails()[1].text, "unsubscribe");

    expect(await (await call(`/api/subscribe/unsubscribe?token=${unsub}`)).text()).toContain("Unsubscribed");
    expect(await subs()).toEqual([]);
    expect(await (await call(`/api/subscribe/unsubscribe?token=${unsub}`)).text()).toContain("Already removed");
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
    await call(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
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
    expect(await (await call(`/api/subscribe/confirm?token=${before.confirm_token}`)).text()).toContain("You're subscribed");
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
    expect(await (await call(`/api/subscribe/confirm?token=${before.confirm_token}`)).text()).toContain("Link expired");
  });

  it("rate-limits new pending subscribes to 5 a minute", async () => {
    for (let i = 0; i < 5; i++) expect((await subscribe(`u${i}@example.test`)).status).toBe(200);
    const r = await subscribe("u5@example.test");
    expect(r.status).toBe(429);
    expect(mails()).toHaveLength(5);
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
    expect(await (await call(link)).text()).toContain("You're subscribed");
    expect(await (await call(link)).text()).toContain("Already confirmed");
    expect(mails()).toHaveLength(2); // confirm + ONE welcome
    expect((await subs())[0].status).toBe("active");
  });

  it("concurrent clicks on the confirm link send exactly one welcome email", async () => {
    await subscribe("alice@example.test");
    const link = `/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`;
    await Promise.all([call(link), call(link), call(link)]);
    expect(mails()).toHaveLength(2);
  });

  it("the welcome email quotes the live (owner-edited) threshold, not the env default", async () => {
    await setControl(db(), "speed_alert_mbps", "80");
    await subscribe("alice@example.test");
    await call(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
    expect(mails()[1].text).toContain("below 80 Mbps");
    expect(mails()[1].html).toContain("below 80 Mbps");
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
    await call(`/api/subscribe/confirm?token=${tokenFrom(mails()[0].text, "confirm")}`);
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

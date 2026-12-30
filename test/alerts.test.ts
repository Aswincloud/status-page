import { describe, expect, it, vi } from "vitest";
import { liveSpeedThreshold, notify, notifyLowSpeed } from "../src/alerts";
import { setControl } from "../src/db";
import { db, monitorRow, net, rows, testEnv } from "./helpers";

const HOUR = 3600_000;

describe("notify: channel dispatch", () => {
  it("sends to every configured channel with the right auth and payload", async () => {
    await notify(testEnv(), monitorRow({ name: "Torrent" }), { kind: "down", since: Date.UTC(2026, 0, 2, 3, 4) });
    expect(net.calls.map((c) => new URL(c.url).host).sort()).toEqual(["api.resend.com", "api.telegram.org", "slack.com"]);

    const [email] = net.to("api.resend.com");
    expect(email.auth).toBe("Bearer test-resend-key");
    expect(email.body).toMatchObject({
      from: "status <status@example.test>",
      to: ["owner@example.test", "oncall@example.test"],
      subject: "🔴 Torrent is DOWN",
      text: expect.stringContaining("Torrent is DOWN since 2026-01-02 03:04 UTC."),
    });

    const [slack] = net.to("slack.com");
    expect(slack.auth).toBe("Bearer test-slack-token");
    expect(slack.body).toMatchObject({ channel: "C0TEST", text: "🔴 Torrent is DOWN" });

    const [tg] = net.to("api.telegram.org");
    expect(tg.url).toBe("https://api.telegram.org/bottest-telegram-token/sendMessage");
    expect(tg.body).toEqual({ chat_id: "42", text: "🔴 Torrent is DOWN since 2026-01-02 03:04 UTC." });
  });

  it("formats recovery durations", async () => {
    for (const [ms, label] of [[45_000, "45s"], [5 * 60_000, "5m"], [2 * HOUR + 7 * 60_000, "2h 7m"]] as const) {
      net.reset();
      await notify(testEnv(), monitorRow({ name: "X" }), { kind: "recovered", since: 0, durationMs: ms });
      expect(net.to("api.telegram.org")[0].body.text).toBe(`🟢 X recovered — was down for ${label}.`);
    }
  });

  it("skips channels that aren't fully configured", async () => {
    const e = testEnv({ ALERT_TO: undefined, SLACK_CHANNEL: undefined, TELEGRAM_BOT_TOKEN: undefined });
    await notify(e, monitorRow(), { kind: "down", since: 0 });
    expect(net.calls).toEqual([]);
  });

  it("a failing channel doesn't stop the others", async () => {
    net.overrides.push((c) => {
      const host = new URL(c.url).host;
      if (host === "slack.com") throw new Error("slack down");
      if (host === "api.resend.com") return new Response("nope", { status: 500 });
      return undefined;
    });
    await expect(notify(testEnv(), monitorRow(), { kind: "down", since: 0 })).resolves.toBeUndefined();
    expect(net.to("api.telegram.org")).toHaveLength(1);
  });

  it("a provider that never answers is cut off by the send timeout and the others still go out", async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(30); // same mechanism, shortened so the test is quick
    });
    net.overrides.push((c) => {
      if (new URL(c.url).host !== "slack.com") return undefined;
      // Accepts the request, never responds: only the caller's signal ends it.
      return new Promise<Response>((_, reject) => c.signal.addEventListener("abort", () => reject(c.signal.reason)));
    });
    await expect(notify(testEnv(), monitorRow(), { kind: "down", since: 0 })).resolves.toBeUndefined();
    expect(net.to("api.resend.com")).toHaveLength(1);
    expect(net.to("api.telegram.org")).toHaveLength(1);
    expect(timeouts).toEqual([8000, 8000, 8000]); // one bounded call per channel
  });

  it("escapes monitor fields in the email HTML", async () => {
    await notify(testEnv(), monitorRow({ name: '<img src=x onerror="alert(1)">', target: "a&b" }), { kind: "down", since: 0 });
    const html = net.to("api.resend.com")[0].body.html as string;
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("a&amp;b");
  });

  it("sends monitor fields to Slack as plain text, not markup", async () => {
    await notify(testEnv(), monitorRow({ name: "<!channel> A & B", target: "https://x.example.test/?a=1&b=<2>" }), { kind: "down", since: 0 });
    const body = net.to("slack.com")[0].body;
    const sent = JSON.stringify(body);
    expect(sent).not.toContain("<!channel>");
    expect(body.text).toBe("🔴 &lt;!channel&gt; A &amp; B is DOWN");
    expect(body.blocks[0].text.text).toContain("&lt;!channel&gt; A &amp; B is DOWN since");
    expect(body.blocks[1].elements[0].text).toBe("http · https://x.example.test/?a=1&amp;b=&lt;2&gt;");
    // The one link the message is meant to carry is still a link.
    expect(body.blocks[1].elements[1].text).toBe("<https://status.aswincloud.com|View status page>");
  });
});

describe("speed threshold", () => {
  it("prefers the runtime control value, then the env var, then 150", async () => {
    expect(await liveSpeedThreshold(testEnv({ SPEED_ALERT_MBPS: "200" }))).toBe(200);
    expect(await liveSpeedThreshold(testEnv({ SPEED_ALERT_MBPS: "junk" }))).toBe(150);
    expect(await liveSpeedThreshold(testEnv({ SPEED_ALERT_MBPS: "-5" }))).toBe(150);
    await setControl(db(), "speed_alert_mbps", "90");
    expect(await liveSpeedThreshold(testEnv({ SPEED_ALERT_MBPS: "200" }))).toBe(90);
  });
});

describe("notifyLowSpeed", () => {
  const T0 = 1_000 * HOUR;
  const addSub = (email: string, status: "active" | "pending", lastAlert: number | null = null) =>
    db().prepare("INSERT INTO subscribers (email, status, confirm_token, unsub_token, created_at, last_alert_at) VALUES (?, ?, 'c', ?, 0, ?)")
      .bind(email, status, `unsub-${email}`, lastAlert);
  const mailedTo = () => net.to("api.resend.com").map((c) => c.body.to[0]);

  it("does nothing when both directions are at or above the threshold", async () => {
    await addSub("a@example.test", "active").run();
    await notifyLowSpeed(testEnv(), 150, 150, T0);
    expect(net.calls).toEqual([]);
  });

  it("emails only ACTIVE subscribers when download OR upload is slow, with their own unsubscribe link", async () => {
    await db().batch([addSub("a@example.test", "active"), addSub("p@example.test", "pending")]);
    await notifyLowSpeed(testEnv(), 300, 40.4, T0);
    expect(mailedTo()).toEqual(["a@example.test"]);
    const mail = net.to("api.resend.com")[0].body;
    expect(mail.subject).toBe("🐢 Home internet is slow — 40 Mbps");
    expect(mail.text).toContain("https://status.example.test/api/subscribe/unsubscribe?token=unsub-a%40example.test");
    expect(await rows("SELECT email, last_alert_at FROM subscribers WHERE status = 'active'")).toEqual([{ email: "a@example.test", last_alert_at: T0 }]);
  });

  it("fans out at most once per 30 minutes", async () => {
    await db().batch([addSub("a@example.test", "active"), addSub("b@example.test", "active")]);
    await notifyLowSpeed(testEnv(), 10, 10, T0);
    await db().prepare("UPDATE subscribers SET last_alert_at = NULL").run();
    await notifyLowSpeed(testEnv(), 10, 10, T0 + 29 * 60_000);
    expect(mailedTo()).toHaveLength(2);
    await notifyLowSpeed(testEnv(), 10, 10, T0 + 30 * 60_000);
    expect(mailedTo()).toHaveLength(4);
  });

  it("skips subscribers alerted within the last 6 hours", async () => {
    await db().batch([addSub("recent@example.test", "active", T0 - 5 * HOUR), addSub("old@example.test", "active", T0 - 6 * HOUR)]);
    await notifyLowSpeed(testEnv(), 10, 10, T0);
    expect(mailedTo()).toEqual(["old@example.test"]);
  });

  it("does not mark a subscriber alerted when the send fails", async () => {
    await addSub("a@example.test", "active").run();
    net.overrides.push(() => new Response("rate limited", { status: 429 }));
    await notifyLowSpeed(testEnv(), 10, 10, T0);
    expect(await rows("SELECT last_alert_at FROM subscribers")).toEqual([{ last_alert_at: null }]);
  });

  it("does not start the global throttle when there is nobody to tell", async () => {
    await notifyLowSpeed(testEnv(), 10, 10, T0);
    expect(await rows("SELECT * FROM control WHERE k = 'lowspeed_fanout_at'")).toEqual([]);
  });

  it("is a no-op when email isn't configured", async () => {
    await addSub("a@example.test", "active").run();
    await notifyLowSpeed(testEnv({ RESEND_API_KEY: undefined }), 10, 10, T0);
    expect(net.calls).toEqual([]);
  });

  it("uses the live threshold from the control table", async () => {
    await addSub("a@example.test", "active").run();
    await setControl(db(), "speed_alert_mbps", "50");
    await notifyLowSpeed(testEnv(), 60, 60, T0);
    expect(net.calls).toEqual([]);
    await notifyLowSpeed(testEnv(), 49, 60, T0);
    expect(mailedTo()).toEqual(["a@example.test"]);
  });
});

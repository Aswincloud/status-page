// D1 query helpers. All time values are unix milliseconds.

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  AGENT_LINK: DurableObjectNamespace; // holds the home agent's WebSocket
  INGEST_TOKEN?: string;
  CONTROL_TOKEN?: string; // owner-only actions (legacy manual unlock)
  // Sign-in via the central OAuth broker + session:
  SESSION_SECRET?: string; // HMAC key for the session cookie (+ the sign-in nonce cookie)
  OWNER_EMAIL?: string; // comma-separated allow-list of accounts that may sign in
  // Central broker (auth.aswincloud.com) — set by the provision dashboard:
  AUTH_BROKER_URL?: string; // e.g. https://auth.aswincloud.com
  RELAY_SECRET?: string; // per-site shared secret; verifies the broker's relay token
  ACCESS_MODE?: string; // "public" | "domain" | "owners" (default "owners")
  ACCESS_DOMAINS?: string; // comma-separated, used when ACCESS_MODE=domain
  // Legacy fields (kept so older config still typechecks; unused once on broker):
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // Alert channels (optional — alerts.ts no-ops for a channel when its vars are unset):
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  // Email via Resend:
  RESEND_API_KEY?: string;
  ALERT_FROM?: string; // e.g. "aswincloud status <status@aswincloud.com>"
  ALERT_TO?: string; // e.g. "aswin@aswincloud.com"
  // Low-speed subscriber alerts (public subscribe + confirm/unsubscribe):
  SPEED_ALERT_MBPS?: string; // threshold; alert subscribers if down OR up drops below it (default 150)
  PUBLIC_ORIGIN?: string; // e.g. "https://status.aswincloud.com" — for confirm/unsub links
  // Slack (bot token + channel id):
  SLACK_BOT_TOKEN?: string;
  SLACK_CHANNEL?: string; // channel ID, e.g. C0XXXXXXXXX
}

// "internet" monitors stand for the home line itself (drive the headline);
// "service" monitors are individual apps behind it.
export type MonitorGroup = "internet" | "service";

export interface MonitorRow {
  id: string;
  name: string;
  type: string;
  target: string;
  created_at: number;
  grp: MonitorGroup;
  display: string | null; // public label shown instead of type · target (hides host/port)
}

export interface IncomingCheck {
  id: string;
  name: string;
  type: string;
  target: string;
  group?: MonitorGroup;
  display?: string | null;
  up: boolean;
  latency_ms: number | null;
}

// How long without a fresh check before a monitor is considered stale/down.
export const STALE_MS = 120_000; // 2 minutes
// While the prober stays silent the cron watchdog keeps recording "down" checks
// at the prober's own rate, so uptime figures count the whole gap (see watchdog() in
// index.ts). It stops this long after the outage began: a monitor that was
// removed from the prober's config must not collect rows forever. If the prober
// is alive at that point, the monitor's incident is closed too (it is retired).
export const WATCHDOG_FILL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// A monitor the prober no longer reports, while the prober itself is alive and
// reporting others, has been removed from its config (or renamed). Once the
// watchdog has stopped recording for it, /api/status leaves it out after this
// long. Nothing is deleted, and it is back the moment it is reported again.
export const RETIRED_HIDE_MS = 60 * 60 * 1000; // 1 hour after the last recorded row
// How long raw checks are retained.
export const RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
// How many UTC days of aggregated history daily_stats keeps (drives the bar).
export const ROLLUP_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
// How long an unconfirmed (pending) subscriber row, and its confirm link, lives.
export const PENDING_SUBSCRIBER_TTL_MS = 7 * DAY_MS;

export async function upsertMonitor(
  db: D1Database,
  m: { id: string; name: string; type: string; target: string; grp: MonitorGroup; display: string | null },
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO monitors (id, name, type, target, created_at, grp, display)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         type = excluded.type,
         target = excluded.target,
         grp = excluded.grp,
         display = excluded.display`,
    )
    .bind(m.id, m.name, m.type, m.target, now, m.grp, m.display)
    .run();
}

export async function insertCheck(
  db: D1Database,
  monitorId: string,
  ts: number,
  up: boolean,
  latencyMs: number | null,
  source: "prober" | "watchdog",
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO checks (monitor_id, ts, up, latency_ms, source)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(monitorId, ts, up ? 1 : 0, up ? latencyMs : null, source)
    .run();
}

// How many checks a minute the prober was sending for this monitor in the
// `windowMs` before `before`. Used by the watchdog to record a silence at the
// prober's own rate. An index range read of a few dozen rows. `before` is the
// time of the last prober check and is included.
export async function proberChecksPerMinute(
  db: D1Database,
  monitorId: string,
  before: number,
  windowMs = 10 * 60_000,
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM checks WHERE monitor_id = ? AND ts > ? AND ts <= ? AND source = 'prober'`)
    .bind(monitorId, before - windowMs, before)
    .first<{ n: number }>();
  return ((row?.n ?? 0) * 60_000) / windowMs;
}

// Record `count` watchdog "down" checks spread evenly over the minute ending at `now`.
export async function insertWatchdogFill(db: D1Database, monitorId: string, now: number, count: number): Promise<void> {
  const stmt = db.prepare(`INSERT INTO checks (monitor_id, ts, up, latency_ms, source) VALUES (?, ?, 0, NULL, 'watchdog')`);
  const gap = 60_000 / count;
  // Oldest first, so the newest row (ts = now) also has the highest id.
  await db.batch(Array.from({ length: count }, (_, i) => stmt.bind(monitorId, Math.round(now - (count - 1 - i) * gap))));
}

export async function listMonitors(db: D1Database): Promise<MonitorRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, type, target, created_at, grp, display FROM monitors
       ORDER BY grp = 'internet' DESC, created_at, name`,
    )
    .all<MonitorRow>();
  return results ?? [];
}

export interface LatestCheck {
  ts: number;
  up: number;
  latency_ms: number | null;
  source: string; // 'prober' | 'watchdog'
}

// Most recent check for a monitor (null if none yet).
export async function latestCheck(db: D1Database, monitorId: string): Promise<LatestCheck | null> {
  return await db
    .prepare(`SELECT ts, up, latency_ms, source FROM checks WHERE monitor_id = ? ORDER BY ts DESC LIMIT 1`)
    .bind(monitorId)
    .first<LatestCheck>();
}

// Has the prober gone quiet for this monitor? True when there is no check, the
// newest one is older than STALE_MS, or the newest one was written by the cron
// watchdog (which only writes while the prober is silent).
export function proberSilent(last: LatestCheck | null, now: number): boolean {
  return !last || last.source === "watchdog" || now - last.ts > STALE_MS;
}

// Is this monitor retired, i.e. gone from the prober's config? The watchdog
// retires a monitor by closing its incident (only while the prober is alive and
// reporting others); after that it records nothing more, so the newest row ages.
// A monitor that is merely down because the whole prober died keeps its open
// incident and is never hidden, however long that lasts. One that has no checks
// at all is hidden only while the prober is reporting other monitors.
export function monitorRetired(
  last: LatestCheck | null,
  now: number,
  proberAlive: boolean,
  hasOpenIncident: boolean,
): boolean {
  if (hasOpenIncident || !proberSilent(last, now)) return false;
  return last ? now - last.ts > RETIRED_HIDE_MS : proberAlive;
}

// The currently-open incident for a monitor, if any.
export async function openIncident(
  db: D1Database,
  monitorId: string,
): Promise<{ id: number; started_at: number; silent: number } | null> {
  return await db
    .prepare(
      `SELECT id, started_at, silent FROM incidents
       WHERE monitor_id = ? AND resolved_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
    )
    .bind(monitorId)
    .first<{ id: number; started_at: number; silent: number }>();
}

// `silent` marks an incident whose alerts were suppressed (a service that went
// down only because the home internet did), so its recovery stays quiet too.
//
// Opens the incident only if the monitor has none open, in one statement, and
// reports whether it did. Two requests can reach this point together (the cron
// watchdog and a prober heartbeat, or two heartbeats): with a separate "is one
// open?" read both would insert, and since a recovery closed just one row the
// other stayed "ongoing" for good (for an internet monitor that also kept every
// later service outage classed as "during an internet outage").
export async function startIncident(db: D1Database, monitorId: string, at: number, silent = false): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO incidents (monitor_id, started_at, resolved_at, silent)
       SELECT ?1, ?2, NULL, ?3
       WHERE NOT EXISTS (SELECT 1 FROM incidents WHERE monitor_id = ?1 AND resolved_at IS NULL)`,
    )
    .bind(monitorId, at, silent ? 1 : 0)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

// Un-silence an incident. True only for the call that actually changed it, so
// the "still down" alert that follows is sent once.
export async function markIncidentLoud(db: D1Database, incidentId: number): Promise<boolean> {
  const res = await db.prepare(`UPDATE incidents SET silent = 0 WHERE id = ? AND silent <> 0`).bind(incidentId).run();
  return (res.meta.changes ?? 0) > 0;
}

// Is any internet monitor currently down (open incident)? Used to tell "service
// broke" apart from "service unreachable because the home line is out".
export async function internetDown(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 FROM incidents i JOIN monitors m ON m.id = i.monitor_id
       WHERE m.grp = 'internet' AND i.resolved_at IS NULL LIMIT 1`,
    )
    .first();
  return !!row;
}

// Close every open incident of a monitor (normally exactly one; more only if
// duplicates were left behind before startIncident became atomic). True only
// for the call that actually closed something, so the recovery alert is sent once.
export async function resolveIncidents(db: D1Database, monitorId: string, at: number): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE incidents SET resolved_at = ? WHERE monitor_id = ? AND resolved_at IS NULL`)
    .bind(at, monitorId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function pruneOldChecks(db: D1Database, olderThan: number): Promise<void> {
  await db.prepare(`DELETE FROM checks WHERE ts < ?`).bind(olderThan).run();
}

// ---- daily rollup ----

// Fold new checks into daily_stats. Incremental by design: `control.rollup_cursor`
// holds the highest checks.id already counted, and `id` is the rowid, so
// `WHERE id > ?` is a seek — each tick reads only the rows written since the last
// tick (~2), not the whole table. Counters are additive, so a row is never
// counted twice and pruning raw checks does not disturb history.
export async function rollupDaily(db: D1Database): Promise<void> {
  const cur = await db
    .prepare(`SELECT v FROM control WHERE k = 'rollup_cursor'`)
    .first<{ v: string }>();
  const since = cur ? Number(cur.v) || 0 : 0;

  const { results } = await db
    .prepare(
      `SELECT monitor_id,
              CAST(ts / 86400000 AS INTEGER) AS day_idx,
              COUNT(*) AS total,
              SUM(up)  AS ups,
              MAX(id)  AS max_id
       FROM checks
       WHERE id > ?
       GROUP BY monitor_id, day_idx`,
    )
    .bind(since)
    .all<{ monitor_id: string; day_idx: number; total: number; ups: number | null; max_id: number }>();

  const rows = results ?? [];
  if (rows.length === 0) return;

  let maxId = since;
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    if (r.max_id > maxId) maxId = r.max_id;
    stmts.push(
      db
        .prepare(
          `INSERT INTO daily_stats (monitor_id, day_idx, total, ups) VALUES (?, ?, ?, ?)
           ON CONFLICT(monitor_id, day_idx)
           DO UPDATE SET total = total + excluded.total, ups = ups + excluded.ups`,
        )
        .bind(r.monitor_id, r.day_idx, r.total, r.ups ?? 0),
    );
  }
  // Cursor moves in the SAME batch as the counters, so a mid-way failure cannot
  // advance it past rows that were never folded in.
  stmts.push(
    db
      .prepare(
        `INSERT INTO control (k, v) VALUES ('rollup_cursor', ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      )
      .bind(String(maxId)),
  );
  await db.batch(stmts);
}

export async function pruneOldDailyStats(db: D1Database, now: number): Promise<void> {
  const cutoff = Math.floor(now / DAY_MS) - ROLLUP_RETENTION_DAYS;
  await db.prepare(`DELETE FROM daily_stats WHERE day_idx < ?`).bind(cutoff).run();
}

// ---- speed tests ----

export interface IncomingSpeedtest {
  download_mbps: number;
  upload_mbps: number;
  ping_ms?: number | null;
  server?: string | null;
  isp?: string | null;
}

export async function insertSpeedtest(
  db: D1Database,
  ts: number,
  s: IncomingSpeedtest,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO speedtests (ts, download_mbps, upload_mbps, ping_ms, server, isp)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(ts, s.download_mbps, s.upload_mbps, s.ping_ms ?? null, s.server ?? null, s.isp ?? null)
    .run();
}

// Time of the newest speed sample (null if none). MAX over idx_speedtests_ts.
export async function latestSpeedtestTs(db: D1Database): Promise<number | null> {
  const row = await db.prepare(`SELECT MAX(ts) AS ts FROM speedtests`).first<{ ts: number | null }>();
  return row?.ts ?? null;
}

export async function pruneOldSpeedtests(db: D1Database, olderThan: number): Promise<void> {
  await db.prepare(`DELETE FROM speedtests WHERE ts < ?`).bind(olderThan).run();
}

// ---- control key/value ----

export async function getControl(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare(`SELECT v FROM control WHERE k = ?`).bind(key).first<{ v: string }>();
  return row?.v ?? null;
}

export async function setControl(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(`INSERT INTO control (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`)
    .bind(key, value)
    .run();
}

// Add one to a per-UTC-day counter and return the new count. The value is
// stored as "<day>:<count>" under a single key, and the bump is one statement,
// so concurrent requests can't both read the same count.
export async function bumpDailyCounter(db: D1Database, key: string, now: number): Promise<number> {
  const day = String(Math.floor(now / DAY_MS));
  const row = await db
    .prepare(
      `INSERT INTO control (k, v) VALUES (?1, ?2 || ':1')
       ON CONFLICT(k) DO UPDATE SET v = CASE
         WHEN substr(v, 1, length(?2) + 1) = ?2 || ':'
           THEN ?2 || ':' || (CAST(substr(v, length(?2) + 2) AS INTEGER) + 1)
         ELSE ?2 || ':1'
       END
       RETURNING v`,
    )
    .bind(key, day)
    .first<{ v: string }>();
  return Number(row?.v.slice(day.length + 1)) || 1;
}

// ---- subscribers (low-speed email alerts; double opt-in) ----

export interface SubscriberRow {
  id: number;
  email: string;
  status: string;
  confirm_token: string;
  unsub_token: string;
  created_at: number;
  confirmed_at: number | null;
  last_alert_at: number | null;
}

export async function getSubscriberByEmail(db: D1Database, email: string): Promise<SubscriberRow | null> {
  return await db
    .prepare(`SELECT * FROM subscribers WHERE email = ?`)
    .bind(email)
    .first<SubscriberRow>();
}

// Create a pending subscriber, or refresh the confirm token if one already exists
// but isn't active yet. Returns the (new or existing) row's tokens.
export async function upsertPendingSubscriber(
  db: D1Database,
  email: string,
  confirmToken: string,
  unsubToken: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO subscribers (email, status, confirm_token, unsub_token, created_at)
       VALUES (?, 'pending', ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         confirm_token = excluded.confirm_token,
         created_at = excluded.created_at`,
    )
    .bind(email, confirmToken, unsubToken, now)
    .run();
}

// Undo upsertPendingSubscriber after its confirmation email could not be sent:
// a new row is removed, an older pending one gets back the token and time it had
// (the link in the email that did go out earlier keeps working). Matches on the
// token just written, so a row that has changed since is left alone.
export async function rollbackPendingSubscriber(
  db: D1Database,
  email: string,
  writtenToken: string,
  previous: { confirm_token: string; created_at: number } | null,
): Promise<void> {
  if (!previous) {
    await db
      .prepare(`DELETE FROM subscribers WHERE email = ? AND status = 'pending' AND confirm_token = ?`)
      .bind(email, writtenToken)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE subscribers SET confirm_token = ?, created_at = ?
       WHERE email = ? AND status = 'pending' AND confirm_token = ?`,
    )
    .bind(previous.confirm_token, previous.created_at, email, writtenToken)
    .run();
}

// Activate a pending subscriber by its confirm token. The flip is a single
// conditional UPDATE, so `activated` is true for exactly one request per
// subscription: repeat clicks (or a mail scanner pre-fetching the link) find the
// row already active and must not trigger another welcome email.
export async function confirmSubscriber(
  db: D1Database,
  token: string,
  now: number,
): Promise<{ email: string; unsub_token: string; activated: boolean } | null> {
  const flipped = await db
    .prepare(
      `UPDATE subscribers SET status = 'active', confirmed_at = ?
       WHERE confirm_token = ? AND status <> 'active'
       RETURNING email, unsub_token`,
    )
    .bind(now, token)
    .first<{ email: string; unsub_token: string }>();
  if (flipped) return { ...flipped, activated: true };
  const row = await db
    .prepare(`SELECT email, unsub_token FROM subscribers WHERE confirm_token = ?`)
    .bind(token)
    .first<{ email: string; unsub_token: string }>();
  return row ? { ...row, activated: false } : null;
}

// Read-only lookups for the confirm/unsubscribe landing pages (GET changes nothing).
export async function getSubscriberByConfirmToken(
  db: D1Database,
  token: string,
): Promise<{ email: string; status: string } | null> {
  return await db
    .prepare(`SELECT email, status FROM subscribers WHERE confirm_token = ?`)
    .bind(token)
    .first<{ email: string; status: string }>();
}

export async function getSubscriberByUnsubToken(db: D1Database, token: string): Promise<{ email: string } | null> {
  return await db.prepare(`SELECT email FROM subscribers WHERE unsub_token = ?`).bind(token).first<{ email: string }>();
}

// Drop sign-ups that were never confirmed. They hold an email address nobody
// proved they own, and would otherwise sit in the table forever.
export async function prunePendingSubscribers(db: D1Database, olderThan: number): Promise<void> {
  await db.prepare(`DELETE FROM subscribers WHERE status = 'pending' AND created_at < ?`).bind(olderThan).run();
}

// Remove a subscriber by its unsubscribe token. Returns the email if matched.
export async function unsubscribeByToken(db: D1Database, token: string): Promise<string | null> {
  const row = await db.prepare(`SELECT email FROM subscribers WHERE unsub_token = ?`).bind(token).first<{ email: string }>();
  if (!row) return null;
  await db.prepare(`DELETE FROM subscribers WHERE unsub_token = ?`).bind(token).run();
  return row.email;
}

// Create or activate a subscriber directly as 'active' (used when the request is
// from the signed-in owner subscribing their own verified email — no opt-in needed).
export async function activateSubscriber(
  db: D1Database,
  email: string,
  unsubToken: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO subscribers (email, status, confirm_token, unsub_token, created_at, confirmed_at)
       VALUES (?, 'active', '', ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         status = 'active',
         confirmed_at = COALESCE(subscribers.confirmed_at, excluded.confirmed_at)`,
    )
    .bind(email, unsubToken, now, now)
    .run();
}

export async function listActiveSubscribers(db: D1Database): Promise<SubscriberRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM subscribers WHERE status = 'active'`)
    .all<SubscriberRow>();
  return results ?? [];
}

export async function markSubscriberAlerted(db: D1Database, id: number, now: number): Promise<void> {
  await db.prepare(`UPDATE subscribers SET last_alert_at = ? WHERE id = ?`).bind(now, id).run();
}

export async function countPendingSince(db: D1Database, since: number): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM subscribers WHERE created_at > ?`)
    .bind(since)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

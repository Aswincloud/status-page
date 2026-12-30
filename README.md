<div align="center">

# 🟢 aswincloud status

**A self-hosted, [BetterStack](https://betterstack.com/)-style live status page for a home network.**

Built on the Cloudflare edge so the page stays up *even when home — or the prober — is down.*

[**▶ Live demo: status.aswincloud.com**](https://status.aswincloud.com)

[![Deploy](https://img.shields.io/badge/deploy-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Database](https://img.shields.io/badge/data-D1%20SQLite-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![Prober](https://img.shields.io/badge/prober-Docker-2496ED?logo=docker&logoColor=white)](#-part-2--run-the-prober-external-always-on-server)
[![CI](https://img.shields.io/badge/CI%2FCD-Workers%20Builds-success?logo=githubactions&logoColor=white)](#-continuous-deployment)
[![Free tier](https://img.shields.io/badge/cost-%240%20free%20tier-30d158)](#-notes--limits)
[![Deps](https://img.shields.io/badge/frontend%20deps-zero-9a9aa6)](#)

</div>

---

## How it works

A status page that lives *at home* dies *with* home — useless. So the page runs on
**Cloudflare's global edge** (a Worker + a D1 SQLite database), and an
**external always-on server** runs a tiny **Docker prober** that checks your
home and pushes heartbeats in.

```
 ┌─ external always-on server ─┐         ┌──────────── Cloudflare edge ───────────┐
 │  prober (Docker)            │         │  Worker  ·  D1  ·  per-minute cron      │
 │   every 30s:                │  HTTPS  │                                         │
 │     check home  ───────────────────▶  │  POST /api/ingest   → record + detect   │
 │     POST heartbeat          │ (Bearer)│                       up/down flips     │
 └─────────────────────────────┘         │  GET  /api/status   → JSON for the page │
                                         │  scheduled()        → watchdog + prune  │
   visitor ─── GET / ─────────────────▶  │  static assets      → the status page   │
                                         └─────────────────────────────────────────┘
                                                        │ on a down/up flip
                                                        ▼
                                            📧 Email · 💬 Slack · ✈ Telegram
```

**Both failure modes surface correctly:**

| What breaks | How it's caught |
|---|---|
| 🌐 **Home internet is down** | The direct TCP check to the home line fails → pushes `down` → recorded, incident opened, alerts fire. Services behind it show *Unreachable* and don't send their own alerts. |
| 🧩 **One service is down** (line fine) | That service's check fails → banner shows *partial*, the service alerts on its own. |
| 🖥️ **The prober/server itself dies** | No heartbeats arrive → the Worker's per-minute **cron watchdog** sees stale data (>2 min) and records a synthetic outage, then keeps recording "down" checks at the prober's usual rate until it is back (for up to 7 days), so the uptime figures cover the whole gap. No silent green. The banner then reads *No recent monitoring data* and the alert says no heartbeat arrived, since it may be the prober that is offline rather than home. |

### Internet vs services

Each monitor has a `group`:

- **`internet`**: the home line itself. It drives the headline (*Home internet is down*).
  The demo checks **TCP `ssh.aswincloud.com:2222`**. That's a DNS-only name (CNAME →
  the router's TP-Link DDNS) pointing at the real home IP, with a port forwarded on the
  router. The connection goes straight to the house, not through Cloudflare. `display`
  replaces the host and port on the public page, so they aren't shown.
- **`service`**: apps behind the line, such as `torrent.aswincloud.com`. It's
  **proxied through Cloudflare**, so it gets an **HTTP check** that flows through the
  tunnel to the origin (`200` up, `52x` down). A `ping` would only reach Cloudflare's
  edge and always show green.

**Dynamic home IP:** set `"freshDns": true` on the internet monitor. Each cycle the
prober follows the CNAME and asks the DDNS provider's **authoritative** nameservers.
When the ISP hands out a new IP it's picked up on the next check, instead of after the
15-minute DDNS TTL, which would otherwise look like an outage. If that lookup can't be
done (for example the prober's host blocks direct DNS queries), the prober logs
`fresh DNS for <id> is not working` once and falls back to the system resolver; it
also logs every `address changed` it sees, and each failed check's log line says
which address was tried (`DOWN[tried 203.0.113.7]`) or that it came from the system
resolver (`DOWN[address from the system resolver, may be stale]`). A daily "outage"
of up to 15 minutes while the services stay up is the sign to look for those lines in
`docker compose logs`.

**Flap damping:** when the first sample agrees with the current state it's reported
straight away (one connection per cycle). Only a possible flip triggers the 5-sample /
5-second confirmation window, and the state changes only if every sample agrees.

---

## ✨ Features

- **Overall banner** — *All systems operational · Partial outage · Major outage*
- **Per-monitor cards** with a live status pill
- **90-day uptime bar** — hover any day for that day's uptime % (brief blips ≥ 99% are shaded lighter than real outages)
- **Uptime %** over 24h / 7d / 30d
- **Response-time chart** (last 2 hours, SVG, breaks the line on downtime)
- **Internet speed graph** — real download/upload Mbps over time (current · avg · peak),
  measured **at home** by a separate speed agent so it reflects your actual connection
- **Incident timeline** — ongoing + resolved, with durations
- **Incident feed** — the same incidents as Atom at `/api/feed.xml`, for feed readers
- **On-demand "Test now"** — owner-only button triggers a speed test instantly over a
  WebSocket push; gated by owner sign-in (`OWNER_EMAIL` allow-list)
- **Alerts** on every down/recovery — **Email (Resend)**, **Slack**, and **Telegram**, each independent
- **Dark / light theme** — follows the system setting until you use the toggle · fully responsive · charts read by touch · **zero frontend dependencies**
- **Config-driven** — add a monitor by editing one JSON file; the page auto-discovers it

Supported check types: `http` · `tcp` · `ping`.

---

## 🗂️ Layout

```
wrangler.jsonc     Worker + D1 + cron + static-assets + custom-domain config
schema.sql         D1 tables + starter monitor seed (fresh installs)
migrations/        one-off ALTERs for an existing DB (run each once, in order)
src/
  index.ts         fetch() router + scheduled() cron watchdog
  api.ts           /api/ingest (auth) + /api/status (edge-cached JSON)
  db.ts            D1 helpers + Env types + tunables (STALE_MS, RETENTION_MS)
  stats.ts         uptime %, 90-day buckets, latency series, incidents
  feed.ts          /api/feed.xml — recent incidents as an Atom feed (edge-cached)
  alerts.ts        email / Slack / Telegram — each activates only when its secrets exist
  auth.ts          sign-in through the central OAuth broker + signed session cookie
  agent-link.ts    Durable Object holding the speed agent's WebSocket (on-demand push)
public/            The status page — index.html · styles.css · app.js · theme.js
prober/            Docker prober — reachability checks (runs OUTSIDE home)
speedagent/        Docker speed agent — Ookla speed tests (runs AT home)
```

---

## 🚀 Part 1 — Deploy the page (Cloudflare)

Requires a Cloudflare account. For the custom domain, your zone should be on Cloudflare.

```bash
npm install

# 1. Create the D1 database, then paste the printed database_id into wrangler.jsonc
npx wrangler d1 create status-db

# 2. Create the tables (remote = the real database the Worker uses)
npx wrangler d1 execute status-db --file schema.sql --remote

# 3. Set the shared ingest secret — SAVE it, the prober needs the same value
#       openssl rand -hex 32
npx wrangler secret put INGEST_TOKEN

# 4. Deploy
npx wrangler deploy
```

**Custom domain** → in `wrangler.jsonc` the `routes` block maps `status.aswincloud.com`;
since the zone is on Cloudflare, DNS + TLS are provisioned automatically on deploy.
Before a domain is attached, the Worker is live at `home-status.<account>.workers.dev`.

---

## 🐳 Part 2 — Run the prober (external, always-on server)

Copy the `prober/` folder to that server, then:

```bash
cd prober
cp .env.example .env
nano .env                       # INGEST_TOKEN = the same value from step 3 above

# config.json already points at https://status.aswincloud.com/api/ingest
docker compose up -d
docker compose logs -f          # expect: "ok — home-internet:43ms  home-network:140ms"
```

`restart: unless-stopped` + Docker-on-boot keep it running across reboots and crashes.

> **Reachability** (the prober) and **speed** (the agent below) run on *different* boxes
> on purpose. The prober must be **outside** home to tell when home is down; the speed
> agent must be **inside** home to measure your real connection.

---

## 📶 Part 3 — Run the speed agent (at home)

Measures real home download/upload with the official Ookla CLI and pushes every 15 min.
Run it **on a machine at home** (the one whose internet you want to graph):

```bash
cd speedagent
cp .env.example .env
nano .env                       # INGEST_TOKEN = the same value as everything else
docker compose up -d
docker compose logs -f          # expect: "ok — ↓329.8 ↑333.4 Mbps · ping 6.8ms · BSNL"
```

Each test uses real bandwidth (~25 MB down + ~10 MB up). Change the cadence with
`INTERVAL_SECONDS` in `docker-compose.yml`. The image auto-detects x86_64 / arm64 (the `node:26-alpine` base has no 32-bit ARM build, so armv7 hosts aren't supported).

The agent also keeps a persistent **outbound WebSocket** to the Worker (authenticated
with the same token in an `Authorization` header, and held by a Durable Object) so an owner can trigger an **on-demand test** with no polling — see
the next section.

---

## ⚡ On-demand "Test now" (owner only)

An owner-only button in the speed panel triggers a test immediately: the Worker
pushes `{cmd:'run'}` down the agent's WebSocket → the agent runs a test → the result
appears in ~30s. A server-side **2-minute cooldown** prevents abuse. The page itself
stays fully public; only the *action* is gated — **by owner sign-in**:

| Method | How it works |
|---|---|
| **Sign in** (UI) | The **Sign in** button (top-right) sends you to the central OAuth broker, which signs you in with one of its providers (Google, GitHub, Microsoft — whichever are set up for this site) and relays the verified email back. Only an address allowed by the access policy is accepted; that sets a signed session cookie and the button then reads **Sign out**. |
| **Control token** | Server-side fallback for curl/cron only — send `Authorization: Bearer <CONTROL_TOKEN>` to `/api/request-test`. Not exposed in the UI. |

This Worker holds no OAuth client of its own. It needs the broker's address, the
per-site secret it shares with the broker, and a key for its own session cookie
(all Cloudflare Worker secrets, never in the repo):

```bash
npx wrangler secret put AUTH_BROKER_URL    # the broker's origin, e.g. https://auth.example.com
npx wrangler secret put RELAY_SECRET       # per-site secret shared with the broker (verifies its reply)
npx wrangler secret put SESSION_SECRET     # HMAC key for the session cookie
npx wrangler secret put OWNER_EMAIL        # comma-separated allow-list: a@x.com,b@gmail.com
npx wrangler secret put CONTROL_TOKEN      # optional — server-side curl/cron fallback
```

The site is registered with the broker as `status`, with
`https://status.aswincloud.com/api/auth/callback` as its return URL. Sign-in stays
switched off (`/api/auth/login` answers 503) until `AUTH_BROKER_URL`,
`RELAY_SECRET` and `SESSION_SECRET` are all set.

Who may sign in is set by `ACCESS_MODE`:

| `ACCESS_MODE` | Who is accepted |
|---|---|
| `owners` (default) | Only addresses in `OWNER_EMAIL`. An empty list means nobody. |
| `domain` | Any address at a domain listed in `ACCESS_DOMAINS` (comma-separated), plus the addresses in `OWNER_EMAIL`. |
| `public` | Any verified address. |

Everyone who is allowed to sign in gets the owner controls (Test now, the alert
threshold), so keep the default unless you mean to share them.

A failed callback (wrong account, expired state) redirects back to the page
with a dismissible banner + *Try another account* — never a dead-end error page.

---

## ✅ Verify end-to-end

1. Open the page — the monitor turns green within ~30s; sparkline + 90-day bar fill in.
2. `curl -s https://status.aswincloud.com/api/status | jq '.overall, .monitors[0].up'` → `"operational"`, `true`.
3. **Outage test:** `docker compose stop` the prober. Within ~2 min the card flips
   red, an incident opens, alerts fire. `docker compose start` → it recovers and the
   incident shows resolved with a duration.

---

## ➕ Add another monitor

Edit `prober/config.json`, then `docker compose restart`. The new card appears automatically.

```json
{
  "monitors": [
    { "id": "home-internet", "name": "Home Internet", "group": "internet", "type": "tcp",
      "target": "ssh.aswincloud.com:2222", "freshDns": true, "display": "BSNL fiber · direct reachability check" },
    { "id": "home-network",  "name": "Torrent",  "group": "service", "type": "http", "target": "https://torrent.aswincloud.com" },
    { "id": "jellyfin",      "name": "Jellyfin", "group": "service", "type": "http", "target": "https://jellyfin.example.com" }
  ]
}
```

> A monitor needs `id`, `name`, `type` and `target` (non-empty strings; `id`/`type` up to 64
> characters, the rest up to 255). The prober warns at startup about entries the Worker
> would ignore, and a monitor whose check errors is reported down without affecting the others.
> `ping`/`tcp` to LAN addresses require the prober to have a network route to them.
> `group` defaults to `service`; `display` (optional) replaces `type · target` on the page.
> **Removing a monitor:** delete it from `config.json` and restart. It shows as down (and
> alerts once) because the Worker can't tell "removed" from "broken" straight away; after
> 7 days of silence, while the prober keeps reporting the others, its incident is closed
> and it drops off the page. Its history stays in D1 and it returns if reported again.
> To delete a monitor and its history immediately:
> `npx wrangler d1 execute status-db --remote --command "DELETE FROM monitors WHERE id='jellyfin'; DELETE FROM checks WHERE monitor_id='jellyfin';"`

---

## 🔔 Alerts

`src/alerts.ts` fires on every down/recovery transition. **Each channel activates only
when its secrets are present** — run any combination, or none. Secrets live in
Cloudflare, never in this repo.

**📧 Email (Resend)**
```bash
npx wrangler secret put RESEND_API_KEY   # resend.com — sending domain must be verified
npx wrangler secret put ALERT_FROM       # "aswincloud status <status@aswincloud.com>"
npx wrangler secret put ALERT_TO         # aswin@aswincloud.com  (comma-separated for several)
```

**💬 Slack** — create an app with the `chat:write` scope, `/invite` the bot to a channel,
grab the channel ID (`C0…`):
```bash
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SLACK_CHANNEL
```

**✈ Telegram** — create a bot via **@BotFather**, read your chat id from
`https://api.telegram.org/bot<TOKEN>/getUpdates`:
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

After setting secrets, just push to `main` (or `npx wrangler deploy`) — no code change.

---

## 🔄 Continuous deployment

Connected to **Cloudflare Workers Builds**: every push to `main` runs
`npx wrangler deploy`; pushes to other branches run `npx wrangler versions upload`
(preview). Worker secrets persist across builds.

> The prober is **not** part of this pipeline — it's a container on an external box.
> Update it there with `git pull && docker compose up -d --build`.

---

## 🧪 Local development

```bash
npx wrangler dev                                            # local Worker + D1 at :8787
npx wrangler d1 execute status-db --file schema.sql --local # seed the local DB
cd prober && INGEST_TOKEN=devtoken INGEST_URL=http://localhost:8787/api/ingest node prober.js
# (give wrangler dev the matching token via a .dev.vars file: INGEST_TOKEN="devtoken")
```

Open `http://localhost:8787`.

Tests: `npm test` (Worker, in workerd with a local D1), `npm run test:prober` (the prober
against a local HTTP server) and `npm run test:e2e` (Playwright against `wrangler dev`).

---

## 📝 Notes & limits

- Fits comfortably in Cloudflare's **free tier** (Workers + D1 + cron).
- Raw checks are pruned after **90 days**; uptime % and the day-bar use indexed
  aggregates, and `/api/status` is **edge-cached for 2 minutes** so page loads never re-scan.
  (The signed-in owner, or the control token, can ask for an uncached snapshot with
  `/api/status?fresh=1`; the page does this once after a "Test now" so the new result
  shows straight away. For anyone else the parameter is ignored.)
- Tunables: `STALE_MS` (2 min) and `RETENTION_MS` (90 d) in `src/db.ts`; check
  interval in `prober/config.json` (`intervalSeconds`).
- Secrets (`INGEST_TOKEN`, alert credentials) are **Cloudflare Worker secrets** — never committed.
- Security headers (no framing, `nosniff`, referrer policy) are set in two places that must
  stay in sync: `public/_headers` for the static page and `SECURITY_HEADERS` in `src/index.ts` for `/api/*`.

---

<div align="center">
<sub>Built with Cloudflare Workers · D1 · Docker — and zero frontend dependencies.</sub>
</div>

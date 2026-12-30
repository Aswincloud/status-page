#!/usr/bin/env node
// aswincloud status prober.
// Runs on an external 24/7 server. Every `intervalSeconds` it checks each monitor
// (ping / http / tcp), measures latency, and POSTs a batch heartbeat to the Worker.
// The Worker's config.json is the single source of truth for which monitors exist.

import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import net from "node:net";
import dns from "node:dns";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

// CONFIG_PATH lets tests (or an alternative mount) point at another file.
const cfg = JSON.parse(readFileSync(process.env.CONFIG_PATH || join(__dirname, "config.json"), "utf8"));
const TOKEN = process.env.INGEST_TOKEN;
const INGEST_URL = process.env.INGEST_URL || cfg.ingestUrl;
const INTERVAL = (cfg.intervalSeconds || 30) * 1000;

// Flap damping: each cycle, sample the monitor several times across a short window
// and only report a flip when it's UNANIMOUS — an outage requires the whole window
// offline, a recovery requires the whole window available. A mixed window (a blip)
// holds the previous state, so one transient failure never opens/closes an incident.
const CONFIRM_SECONDS = cfg.confirmSeconds || 5; // window length
const CONFIRM_SAMPLES = cfg.confirmSamples || 5; // samples within the window
const SAMPLE_TIMEOUT = cfg.sampleTimeoutSec || 2; // per-sample timeout (kept short so the window stays ~CONFIRM_SECONDS)
const lastState = new Map(); // monitor id → last reported up(bool), for hysteresis
// The push to the Worker must never stall the loop: a hung request would stop
// every heartbeat and the watchdog would then report a false outage.
const PUSH_TIMEOUT_MS = (cfg.pushTimeoutSec || 15) * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!TOKEN) {
  console.error("FATAL: INGEST_TOKEN env var is required (see .env.example).");
  process.exit(1);
}
if (!INGEST_URL || INGEST_URL.includes("PLACEHOLDER")) {
  console.error("FATAL: set ingestUrl in config.json (or INGEST_URL env).");
  process.exit(1);
}

// The Worker skips any check whose id/name/type/target isn't a non-empty string,
// so say so here, at startup, instead of leaving a monitor silently missing.
if (!Array.isArray(cfg.monitors) || cfg.monitors.length === 0) {
  console.error("FATAL: config.json has no monitors[].");
  process.exit(1);
}
for (const mon of cfg.monitors) {
  const missing = ["id", "name", "type", "target"].filter((k) => typeof mon?.[k] !== "string" || mon[k] === "");
  if (missing.length) {
    console.warn(`config: monitor ${JSON.stringify(mon?.id ?? mon)} is missing ${missing.join(", ")}; the Worker will ignore it`);
  }
}

// ---- fresh DNS for dynamic-IP targets ----
// A home on a dynamic IP is reached via a DDNS name (e.g. ssh.aswincloud.com →
// aswincloud.tplinkdns.com, TTL 900). Cached answers can point at the OLD IP for
// up to 15 min after the ISP reassigns it — a false outage. For monitors with
// `"freshDns": true` we follow the CNAME and ask the name's authoritative servers
// directly, so a new IP is seen on the very next cycle. Falls back to the system
// resolver on any hiccup.
const nsCache = new Map(); // zone → { servers: [ip], at }
const NS_CACHE_MS = 60 * 60 * 1000;
// Every lookup here is bounded: an unresponsive resolver must cost a cycle a few
// seconds at most, never stall it (the default is 4 tries of 5s and more).
const DNS_OPTS = { timeout: 2000, tries: 2 };
const sysDns = new dns.promises.Resolver(DNS_OPTS); // the system's configured servers

async function authoritativeServers(name) {
  const labels = name.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const zone = labels.slice(i).join(".");
    const hit = nsCache.get(zone);
    if (hit && Date.now() - hit.at < NS_CACHE_MS) return hit.servers;
    let ns;
    try { ns = await sysDns.resolveNs(zone); } catch { continue; }
    const ips = (await Promise.all(ns.map((h) => sysDns.resolve4(h).catch(() => [])))).flat();
    if (ips.length) {
      nsCache.set(zone, { servers: ips, at: Date.now() });
      return ips;
    }
  }
  return null;
}

// Resolves to { addr, fresh }. `fresh: false` means the authoritative lookup did
// not work and `addr` is just the host name again, to be resolved by the system
// resolver at connect time, which may hand out the old address until its TTL ends.
async function freshResolve(host) {
  if (net.isIP(host)) return { addr: host, fresh: true }; // nothing to look up
  try {
    let name = host;
    for (let hops = 0; hops < 5; hops++) {
      const cname = await sysDns.resolveCname(name).catch(() => null);
      if (!cname || !cname.length) break;
      name = cname[0];
    }
    const servers = await authoritativeServers(name);
    if (!servers) return { addr: host, fresh: false, why: `no authoritative servers found for ${name}` };
    const r = new dns.promises.Resolver(DNS_OPTS);
    r.setServers(servers);
    const [ip] = await r.resolve4(name);
    return ip ? { addr: ip, fresh: true } : { addr: host, fresh: false, why: `no A record for ${name}` };
  } catch (err) {
    return { addr: host, fresh: false, why: err?.code || err?.message || String(err) };
  }
}

// freshDns used to fail silently: when the authoritative lookup did not work (a
// host that blocks direct DNS, say) the prober quietly went back to cached
// answers, and an address change showed up as an outage of up to the record's
// TTL with nothing in the logs to explain it. Say so, once per change of state,
// and note every address change so outages can be matched against them.
const dnsState = new Map(); // monitor id → { fresh, addr }
async function freshAddress(mon, host) {
  const res = await freshResolve(host);
  const prev = dnsState.get(mon.id);
  const stamp = new Date().toISOString();
  if (!res.fresh && (!prev || prev.fresh)) {
    console.warn(
      `[${stamp}] fresh DNS for ${mon.id} is not working (${res.why}); using the system resolver, ` +
      "which can keep returning an old address until the record's TTL runs out",
    );
  } else if (res.fresh && prev && !prev.fresh) {
    console.log(`[${stamp}] fresh DNS for ${mon.id} is working again`);
  }
  if (res.fresh && prev?.fresh && prev.addr !== res.addr) {
    console.log(`[${stamp}] ${mon.id}: address changed ${prev.addr} → ${res.addr}`);
  }
  dnsState.set(mon.id, { fresh: res.fresh, addr: res.addr });
  return res.addr;
}

// For the log line of a freshDns monitor that is DOWN: which address was tried,
// or that the lookup fell back to the system resolver. The warning above is
// printed once, possibly weeks before the outage being looked at; with this
// every failed check says on its own line whether a stale address could be why.
function dnsNote(mon) {
  const st = dnsState.get(mon.id);
  if (!st) return "";
  return st.fresh ? `[tried ${st.addr}]` : "[address from the system resolver, may be stale]";
}

// ---- check implementations ----

function checkPing(host, timeoutSec = 3) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // Linux iputils ping: -c1 one packet, -w deadline seconds.
    execFile("ping", ["-c", "1", "-w", String(timeoutSec), host], { timeout: timeoutSec * 1000 + 500 }, (err, stdout) => {
      if (err) return resolve({ up: false, latency_ms: null });
      // Prefer the real RTT from "time=12.3 ms"; fall back to wall time.
      const m = /time[=<]([\d.]+)\s*ms/i.exec(stdout);
      const latency = m ? Math.round(parseFloat(m[1])) : Date.now() - t0;
      resolve({ up: true, latency_ms: latency });
    });
  });
}

async function checkHttp(url, timeoutSec = 8) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutSec * 1000);
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: ctrl.signal });
    const latency_ms = Date.now() - t0;
    // Only the status matters. Release the body, or each check would keep its
    // connection (and buffered data) alive until garbage collection.
    res.body?.cancel().catch(() => {});
    // Up if the server answered with anything below 500.
    return { up: res.status < 500, latency_ms };
  } catch {
    return { up: false, latency_ms: null };
  } finally {
    clearTimeout(timer);
  }
}

function checkTcp(host, port, timeoutSec = 5) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = new net.Socket();
    let done = false;
    const finish = (up) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ up, latency_ms: up ? Date.now() - t0 : null });
    };
    sock.setTimeout(timeoutSec * 1000);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    try {
      sock.connect(port, host); // throws synchronously on an out-of-range port
    } catch {
      finish(false);
    }
  });
}

async function runCheck(mon, timeoutSec, addr) {
  if (mon.type === "ping") return checkPing(addr ?? mon.target, timeoutSec ?? 3);
  if (mon.type === "http") return checkHttp(mon.target, timeoutSec ?? 8);
  if (mon.type === "tcp") {
    const [host, port] = String(mon.target).split(":");
    return checkTcp(addr ?? host, Number(port || 80), timeoutSec ?? 5);
  }
  console.warn(`unknown monitor type '${mon.type}' for ${mon.id}; marking down`);
  return { up: false, latency_ms: null };
}

// Sample a monitor and return a debounced verdict.
//   first sample agrees with the reported state → report it (no flip possible)
//   first sample disagrees → sample across the confirm window; flip only if the
//     whole window agrees (~5s continuously offline / available), else hold.
// So a steady monitor costs one probe per cycle, and a flip is only ever
// reported on a unanimous window.
async function confirmedCheck(mon) {
  const prev = lastState.has(mon.id) ? lastState.get(mon.id) : true; // assume up before first data
  const gap = CONFIRM_SAMPLES > 1 ? (CONFIRM_SECONDS * 1000) / (CONFIRM_SAMPLES - 1) : 0;
  const host = String(mon.target).split(":")[0];
  const addr = mon.freshDns && mon.type !== "http" ? await freshAddress(mon, host) : undefined;

  const first = await runCheck(mon, SAMPLE_TIMEOUT, addr);
  if (first.up === prev) {
    lastState.set(mon.id, prev);
    return { up: prev, latency_ms: prev ? first.latency_ms : null, flapped: false };
  }
  let lastLatency = first.latency_ms;

  for (let i = 1; i < CONFIRM_SAMPLES; i++) {
    await sleep(gap);
    const r = await runCheck(mon, SAMPLE_TIMEOUT, addr);
    if (r.up !== first.up) {
      // Window disagrees → a blip. Hold previous state; don't flip.
      lastState.set(mon.id, prev);
      return { up: prev, latency_ms: prev ? (r.latency_ms ?? lastLatency) : null, flapped: true };
    }
    if (r.latency_ms != null) lastLatency = r.latency_ms;
  }

  // Unanimous window → trust it.
  lastState.set(mon.id, first.up);
  return { up: first.up, latency_ms: first.up ? lastLatency : null, flapped: false };
}

// ---- main loop ----

async function cycle() {
  // One broken monitor (bad target, unexpected error) is reported down on its
  // own; it must not take the whole cycle, and every other heartbeat, with it.
  const results = await Promise.all(
    cfg.monitors.map(async (mon) => {
      try {
        return { mon, r: await confirmedCheck(mon) };
      } catch (err) {
        console.error(`check for ${mon?.id} threw: ${err?.message ?? err}; reporting down`);
        return { mon, r: { up: false, latency_ms: null, flapped: false } };
      }
    }),
  );
  // What we send the Worker (its schema doesn't include `flapped` / `freshDns`).
  const checks = results.map(({ mon, r }) => ({
    id: mon.id,
    name: mon.name,
    type: mon.type,
    target: mon.target,
    group: mon.group === "internet" ? "internet" : "service",
    display: mon.display ?? null,
    up: r.up,
    latency_ms: r.latency_ms,
  }));

  const summary = results
    .map(({ mon, r }) => `${mon.id}:${r.up ? (r.latency_ms ?? "?") + "ms" : "DOWN" + dnsNote(mon)}${r.flapped ? "(flap→held)" : ""}`)
    .join("  ");
  try {
    const res = await fetch(INGEST_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ checks }),
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`[${new Date().toISOString()}] ingest ${res.status} — ${summary}`);
    } else {
      const { accepted } = await res.json().catch(() => ({}));
      const dropped = typeof accepted === "number" && accepted < checks.length
        ? ` (Worker accepted only ${accepted}/${checks.length}; check config.json)`
        : "";
      console.log(`[${new Date().toISOString()}] ok — ${summary}${dropped}`);
    }
  } catch (err) {
    // Network blip pushing to the Worker — the Worker's watchdog covers the gap.
    console.error(`[${new Date().toISOString()}] push failed: ${err.message} — ${summary}`);
  }
}

console.log(
  `prober up · ${cfg.monitors.length} monitor(s) · every ${INTERVAL / 1000}s · ` +
  `confirm ${CONFIRM_SAMPLES}×/${CONFIRM_SECONDS}s before flipping · → ${INGEST_URL}`,
);

// Self-scheduling loop: wait INTERVAL AFTER each cycle finishes, so a slow cycle
// (e.g. a down-confirm window) can never overlap the next one.
async function loop() {
  try {
    await cycle();
  } catch (err) {
    // Never let one bad cycle end the process' only loop.
    console.error(`[${new Date().toISOString()}] cycle failed: ${err?.message ?? err}`);
  }
  setTimeout(loop, INTERVAL);
}
loop();

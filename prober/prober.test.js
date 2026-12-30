// Black-box tests for the prober: run the real script against a local HTTP
// server that plays both the monitored service and the Worker's /api/ingest.
// No network beyond 127.0.0.1. Run with: node --test prober/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROBER = join(dirname(fileURLToPath(import.meta.url)), "prober.js");
const TOKEN = randomUUID(); // throwaway per run; nothing real is ever contacted

/** Start a server; `onIngest(body, res, n)` decides how the n-th ingest POST is answered. */
async function startServer(onIngest) {
  const posts = [];
  const server = createServer((req, res) => {
    if (req.url !== "/api/ingest") return res.writeHead(200).end("ok"); // the monitored "service"
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      posts.push({ auth: req.headers.authorization, body });
      onIngest(body, res, posts.length);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, posts, port: server.address().port };
}

function runProber(config) {
  const dir = mkdtempSync(join(tmpdir(), "prober-test-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify(config));
  const child = spawn(process.execPath, [PROBER], {
    env: { PATH: process.env.PATH, INGEST_TOKEN: TOKEN, CONFIG_PATH: configPath },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  return { child, output: () => output };
}

async function waitFor(cond, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const accept = (body, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, accepted: body.checks.length }));

test("a monitor whose check throws is reported down without stopping the others", async (t) => {
  const { server, posts, port } = await startServer(accept);
  const { child, output } = runProber({
    ingestUrl: `http://127.0.0.1:${port}/api/ingest`,
    intervalSeconds: 1,
    confirmSeconds: 1,
    confirmSamples: 2,
    monitors: [
      { id: "good", name: "Good", type: "http", target: `http://127.0.0.1:${port}/` },
      { id: "bad-port", name: "Bad port", type: "tcp", target: "127.0.0.1:99999" }, // connect() throws
    ],
  });
  t.after(() => { child.kill(); server.close(); });

  await waitFor(() => posts.length >= 2, "two heartbeats");
  assert.equal(child.exitCode, null, `prober exited:\n${output()}`);
  assert.equal(posts[0].auth, `Bearer ${TOKEN}`);
  const byId = Object.fromEntries(posts[1].body.checks.map((c) => [c.id, c]));
  assert.equal(byId.good.up, true);
  assert.equal(typeof byId.good.latency_ms, "number");
  assert.deepEqual({ up: byId["bad-port"].up, latency_ms: byId["bad-port"].latency_ms }, { up: false, latency_ms: null });
});

test("a hung ingest request times out and the next heartbeat still goes out", async (t) => {
  const hung = [];
  const { server, posts, port } = await startServer((body, res, n) => (n === 1 ? hung.push(res) : accept(body, res)));
  const { child, output } = runProber({
    ingestUrl: `http://127.0.0.1:${port}/api/ingest`,
    intervalSeconds: 1,
    pushTimeoutSec: 1,
    monitors: [{ id: "good", name: "Good", type: "http", target: `http://127.0.0.1:${port}/` }],
  });
  t.after(() => { child.kill(); hung.forEach((r) => r.destroy()); server.closeAllConnections(); server.close(); });

  await waitFor(() => posts.length >= 2, "a heartbeat after the hung one");
  assert.match(output(), /push failed/);
});

test("warns at startup about monitors the Worker would ignore, and when it drops one", async (t) => {
  const { server, posts, port } = await startServer((body, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, accepted: 1 })),
  );
  const { child, output } = runProber({
    ingestUrl: `http://127.0.0.1:${port}/api/ingest`,
    intervalSeconds: 1,
    monitors: [
      { id: "good", name: "Good", type: "http", target: `http://127.0.0.1:${port}/` },
      { id: "no-name", type: "http", target: `http://127.0.0.1:${port}/` },
    ],
  });
  t.after(() => { child.kill(); server.close(); });

  await waitFor(() => posts.length >= 1 && /accepted only/.test(output()), "the dropped-check note");
  assert.match(output(), /monitor "no-name" is missing name/);
  assert.match(output(), /Worker accepted only 1\/2/);
});

test("freshDns: says so (once) when the authoritative lookup fails, and skips DNS for an IP literal", async (t) => {
  const { server, posts, port } = await startServer(accept);
  const { child, output } = runProber({
    ingestUrl: `http://127.0.0.1:${port}/api/ingest`,
    intervalSeconds: 1,
    confirmSeconds: 1,
    confirmSamples: 2,
    monitors: [
      // .invalid never resolves (RFC 6761), with or without a network.
      { id: "line", name: "Line", type: "tcp", target: `prober-test.invalid:${port}`, freshDns: true },
      { id: "literal", name: "Literal", type: "tcp", target: `127.0.0.1:${port}`, freshDns: true },
    ],
  });
  t.after(() => { child.kill(); server.close(); });

  await waitFor(() => posts.length >= 3, "three heartbeats", 60_000);
  const byId = Object.fromEntries(posts[2].body.checks.map((c) => [c.id, c.up]));
  assert.deepEqual(byId, { line: false, literal: true });
  assert.equal(output().split("fresh DNS for line is not working").length - 1, 1, output());
  assert.doesNotMatch(output(), /fresh DNS for literal/);
  // Every failed check says on its own line that the address may be stale.
  assert.ok(output().split("line:DOWN[address from the system resolver, may be stale]").length - 1 >= 3, output());
  assert.match(output(), /literal:\d+ms/);
});

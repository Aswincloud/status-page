// Black-box tests for the home speed agent: run the real script with a fake
// `speedtest` binary against a local server that plays the Worker's
// /api/speedtest and /api/agent-ws. No network beyond 127.0.0.1.
// Run with: node --test speedagent/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = join(dirname(fileURLToPath(import.meta.url)), "agent.js");
const TOKEN = randomUUID(); // throwaway per run; nothing real is ever contacted

// What the Ookla CLI prints with `-f json` (only the fields the agent reads).
// bandwidth is bytes per second: 41_437_500 B/s = 331.5 Mbps.
const OOKLA_RESULT = {
  type: "result",
  ping: { latency: 9.9412 },
  download: { bandwidth: 41_437_500 },
  upload: { bandwidth: 12_500_000 },
  isp: "Example ISP",
  server: { name: "Example Net", location: "Springfield" },
};

/** A stand-in for the speedtest CLI. Each run is counted in `<dir>/runs`. */
function fakeSpeedtest(script) {
  const dir = mkdtempSync(join(tmpdir(), "speedagent-test-"));
  const bin = join(dir, "speedtest");
  writeFileSync(bin, `#!/bin/sh\necho run >> "${dir}/runs"\n${script}\n`);
  chmodSync(bin, 0o755);
  const runs = () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").split("\n").filter(Boolean).length : 0);
  return { bin, runs };
}
const prints = (obj) => `cat <<'JSON'\n${JSON.stringify(obj)}\nJSON`;

/**
 * The Worker, as far as the agent can tell: records sample POSTs and accepts
 * the control WebSocket (a minimal RFC 6455 server; small text frames only).
 */
async function startWorker({ status = 200 } = {}) {
  const posts = [];
  const links = []; // one per WebSocket the agent opened
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      posts.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ ok: status === 200 }));
    });
  });
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => {});
    links.push({
      url: req.url,
      auth: req.headers.authorization,
      send: (obj) => {
        const payload = Buffer.from(JSON.stringify(obj));
        socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
      },
      drop: () => socket.destroy(),
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, posts, links, port: server.address().port };
}

function runAgent(port, bin, extraEnv = {}) {
  const child = spawn(process.execPath, [AGENT], {
    env: {
      PATH: process.env.PATH,
      INGEST_TOKEN: TOKEN,
      INGEST_URL: `http://127.0.0.1:${port}/api/speedtest`,
      SPEEDTEST_BIN: bin,
      ...extraEnv,
    },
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

function cleanup(t, server, child) {
  t.after(() => {
    child.kill();
    server.closeAllConnections();
    server.close();
  });
}

test("tests on startup and posts the result in Mbps with the ingest token", async (t) => {
  const { server, posts, port } = await startWorker();
  const { bin } = fakeSpeedtest(prints(OOKLA_RESULT));
  const { child, output } = runAgent(port, bin);
  cleanup(t, server, child);

  await waitFor(() => posts.length >= 1, "the startup sample");
  assert.equal(posts[0].url, "/api/speedtest");
  assert.equal(posts[0].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(posts[0].body, {
    download_mbps: 331.5,
    upload_mbps: 100,
    ping_ms: 9.94,
    server: "Example Net, Springfield",
    isp: "Example ISP",
  });
  await waitFor(() => output().includes("ok (startup)"), "the success log line");
});

test("the control link authenticates by header, and a pushed command runs a test", async (t) => {
  const { server, posts, links, port } = await startWorker();
  const { bin, runs } = fakeSpeedtest(prints(OOKLA_RESULT));
  const { child, output } = runAgent(port, bin);
  cleanup(t, server, child);

  await waitFor(() => links.length >= 1, "the control link");
  // The token travels in the Authorization header, never in the URL.
  assert.equal(links[0].url, "/api/agent-ws");
  assert.equal(links[0].auth, `Bearer ${TOKEN}`);

  await waitFor(() => output().includes("ok (startup)"), "the startup test to finish");
  assert.equal(posts.length, 1);

  links[0].send({ cmd: "pong" }); // a heartbeat reply starts nothing
  links[0].send({ cmd: "run", at: Date.now() });
  await waitFor(() => posts.length >= 2, "the on-demand sample");
  assert.match(output(), /ok \(on-demand\)/);
  assert.equal(runs(), 2);
});

test("a dropped control link is re-established and still takes commands", async (t) => {
  const { server, posts, links, port } = await startWorker();
  const { bin } = fakeSpeedtest(prints(OOKLA_RESULT));
  const { child, output } = runAgent(port, bin);
  cleanup(t, server, child);

  await waitFor(() => links.length >= 1 && output().includes("ok (startup)"), "the first link and the startup test");
  links[0].drop();
  await waitFor(() => links.length >= 2, "the agent to reconnect");
  assert.match(output(), /control link down/);

  links[1].send({ cmd: "run" });
  await waitFor(() => posts.length >= 2, "a sample requested over the new link");
});

test("a failing speed test or a rejected upload is logged and the agent keeps running", async (t) => {
  // First run: the CLI fails. Later runs: it works, but the Worker answers 500.
  const { server, posts, links, port } = await startWorker({ status: 500 });
  const dir = mkdtempSync(join(tmpdir(), "speedagent-flag-"));
  const { bin } = fakeSpeedtest(`if [ ! -e "${dir}/second" ]; then touch "${dir}/second"; echo "no servers" >&2; exit 2; fi\n${prints(OOKLA_RESULT)}`);
  const { child, output } = runAgent(port, bin);
  cleanup(t, server, child);

  await waitFor(() => output().includes("failed (startup)"), "the failed startup test to be logged");
  assert.equal(posts.length, 0); // nothing made up and sent

  await waitFor(() => links.length >= 1, "the control link");
  links[0].send({ cmd: "run" });
  await waitFor(() => output().includes("failed (on-demand): ingest 500"), "the rejected upload to be logged");
  assert.equal(posts.length, 1);
  assert.equal(child.exitCode, null); // still alive
});

test("output that isn't a speed-test result is not sent as a sample", async (t) => {
  const { server, posts, port } = await startWorker();
  // What the CLI prints when it has no result (e.g. licence prompt text, or a JSON error object).
  const { bin } = fakeSpeedtest(prints({ type: "log", level: "error", message: "Cannot open socket" }));
  const { child, output } = runAgent(port, bin);
  cleanup(t, server, child);

  await waitFor(() => output().includes("failed (startup)"), "the unusable output to be logged");
  assert.equal(posts.length, 0);
  assert.equal(child.exitCode, null);
});

test("exits with a clear message when INGEST_TOKEN is missing", async () => {
  const child = spawn(process.execPath, [AGENT], { env: { PATH: process.env.PATH } });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 1);
  assert.match(err, /INGEST_TOKEN/);
});

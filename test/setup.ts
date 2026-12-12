import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import { net } from "./helpers";

const TABLES = ["monitors", "checks", "daily_stats", "incidents", "speedtests", "control", "subscribers"];

beforeAll(async () => {
  const e = env as unknown as { DB: D1Database; SCHEMA_STATEMENTS: string[] };
  await e.DB.batch(e.SCHEMA_STATEMENTS.map((s) => e.DB.prepare(s)));
});

beforeEach(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  // Start every test from empty tables (the seed monitor is re-tested on its own).
  await db.batch([...TABLES.map((t) => db.prepare(`DELETE FROM ${t}`)), db.prepare("DELETE FROM sqlite_sequence")]);
  net.reset();
  vi.spyOn(globalThis, "fetch").mockImplementation(net.handler);
  // Alert/broker failures are logged; keep test output readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

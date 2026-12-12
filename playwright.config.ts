import { readdirSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";
import { E2E_INGEST_TOKEN, E2E_PORT } from "./e2e/constants";

// E2E smoke against a LOCAL `wrangler dev`: workerd + a fresh local D1 with
// schema.sql applied. Nothing points at production. No alert channel, broker
// or session secret is configured, so the Worker makes no outbound calls, and
// the browser context aborts every request that isn't to 127.0.0.1.
const localSecrets = readdirSync(".").filter((f) => f === ".dev.vars" || f.startsWith(".dev.vars.") || f === ".env" || f.startsWith(".env."));
if (localSecrets.length) {
  throw new Error(`e2e: refusing to run with ${localSecrets.join(", ")} present — they could hold real credentials.`);
}

const STATE = ".wrangler/e2e-state";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: { baseURL: `http://127.0.0.1:${E2E_PORT}`, trace: "on-first-retry" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: [
      `rm -rf ${STATE}`,
      `npx wrangler d1 execute status-db --local --persist-to ${STATE} --file schema.sql`,
      [
        "npx wrangler dev --ip 127.0.0.1 --test-scheduled",
        `--port ${E2E_PORT}`,
        `--persist-to ${STATE}`,
        `--var INGEST_TOKEN:${E2E_INGEST_TOKEN}`,
        "--var PUBLIC_ORIGIN:http://127.0.0.1",
      ].join(" "),
    ].join(" && "),
    url: `http://127.0.0.1:${E2E_PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_API_TOKEN: "",
      CLOUDFLARE_ACCOUNT_ID: "",
      // Belt and braces with the check above: never load .env* as dev vars.
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    },
  },
});

import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// schema.sql is the source of truth for a fresh database (migrations/ only
// upgrade databases created before those columns existed). Split it into
// statements so test/setup.ts can apply it to the local, throwaway D1.
function schemaStatements(): string[] {
  return readFileSync("./schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Tests run inside workerd (Miniflare) with a local D1 and the AgentLink
// Durable Object. All secrets below are fake; test/setup.ts stubs fetch() so
// alert channels (Slack/Resend/Telegram) and the auth broker are never called.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          SCHEMA_STATEMENTS: schemaStatements(),
          INGEST_TOKEN: "test-ingest-token",
          CONTROL_TOKEN: "test-control-token",
          SESSION_SECRET: "test-session-secret-0123456789abcdef",
          OWNER_EMAIL: "owner@example.test",
          AUTH_BROKER_URL: "https://broker.example.test/",
          RELAY_SECRET: "test-relay-secret-0123456789abcdef",
          ACCESS_MODE: "owners",
          RESEND_API_KEY: "test-resend-key",
          ALERT_FROM: "status <status@example.test>",
          ALERT_TO: "owner@example.test, oncall@example.test",
          SLACK_BOT_TOKEN: "test-slack-token",
          SLACK_CHANNEL: "C0TEST",
          TELEGRAM_BOT_TOKEN: "test-telegram-token",
          TELEGRAM_CHAT_ID: "42",
          SPEED_ALERT_MBPS: "150",
          PUBLIC_ORIGIN: "https://status.example.test",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
  },
});

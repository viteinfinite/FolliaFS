import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Dev tokens for the tests (same format as .dev.vars.example). Namespaces:
// `demo` and `test` for most tests, `other` to check namespace scoping.
const TEST_TOKENS = {
  "test-agent-token": {
    identity: "test-agent",
    kind: "agent",
    admin: false,
    access: "write",
    namespaces: ["demo", "test"],
  },
  "test-human-token": {
    identity: "test-human",
    kind: "human",
    admin: false,
    access: "write",
    namespaces: ["demo", "test"],
  },
  "test-reader-token": {
    identity: "test-reader",
    kind: "human",
    admin: false,
    access: "read",
    namespaces: ["demo", "test"],
  },
  "test-other-token": {
    identity: "other-agent",
    kind: "agent",
    admin: false,
    access: "write",
    namespaces: ["other"],
  },
};

// Tests run inside workerd with the real Durable Object and SQLite storage,
// configured from wrangler.jsonc's `dev` environment.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
      miniflare: {
        bindings: { FOLLIA_DEV_TOKENS: JSON.stringify(TEST_TOKENS) },
      },
    }),
  ],
});

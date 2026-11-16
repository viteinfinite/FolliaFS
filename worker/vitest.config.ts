import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Namespaces whose epoch the tests bump: each epoch test uses its own, so a
// bump never closes another test's sockets.
const EPOCH_NAMESPACES = Array.from({ length: 12 }, (_, index) => `epoch-${index + 1}`);

// Namespaces served as sites by test/site.test.ts: each site test gets its own,
// so root files (`index.html`, `404.html`) never collide.
const SITE_NAMESPACES = Array.from({ length: 20 }, (_, index) => `site-${index + 1}`);

// Namespaces of test/audit.test.ts: `log` lists whole namespaces, so each
// audit test that depends on the full commit list gets its own.
const AUDIT_NAMESPACES = Array.from({ length: 12 }, (_, index) => `audit-${index + 1}`);

// Namespaces of the CP8 tests (tokens, path scopes, validation, creation):
// each test gets its own, created by the test itself.
const CP8_NAMESPACES = Array.from({ length: 32 }, (_, index) => `cp8-${index + 1}`);

// Namespaces of test/subscribe.test.ts (the change stream): each test gets
// its own, so commits in one never produce frames in another.
const SUB_NAMESPACES = Array.from({ length: 24 }, (_, index) => `sub-${index + 1}`);

// Namespaces of the CP10 tests (leases, rebase, history pruning): each test
// gets its own, since pruning and leases are namespace-wide.
const CP10_NAMESPACES = Array.from({ length: 48 }, (_, index) => `cp10-${index + 1}`);

// Namespaces of test/editor.test.ts (the editing UI and `_whoami`): each test
// that creates files or tokens gets its own.
const UI_NAMESPACES = Array.from({ length: 6 }, (_, index) => `ui-${index + 1}`);

// Namespaces of test/live.test.ts (live-1..32, CP14) and
// test/live-outside.test.ts (live-41.., CP15): each test gets
// its own, since sessions, the save alarm and epoch changes are
// namespace-wide.
const LIVE_NAMESPACES = Array.from({ length: 64 }, (_, index) => `live-${index + 1}`);

// Dev tokens for the tests (same format as .dev.vars.example). Namespaces:
// `demo` and `test` for most tests, `other` to check namespace scoping,
// `epoch-*` for epoch changes, `site-*` for web serving, `audit-*` for the
// audit ops, `cp8-*` for tokens, path scopes, validation and creation,
// `sub-*` for the change stream, `cp10-*` for leases, rebase and pruning,
// `ui-*` for the editing UI, `live-*` for live co-editing.
const TEST_TOKENS = {
  "test-agent-token": {
    identity: "test-agent",
    kind: "agent",
    admin: false,
    access: "write",
    namespaces: [
      "demo",
      "test",
      ...EPOCH_NAMESPACES,
      ...SITE_NAMESPACES,
      ...AUDIT_NAMESPACES,
      ...CP8_NAMESPACES,
      ...SUB_NAMESPACES,
      ...CP10_NAMESPACES,
      ...LIVE_NAMESPACES,
    ],
  },
  "test-human-token": {
    identity: "test-human",
    kind: "human",
    admin: false,
    access: "write",
    namespaces: [
      "demo",
      "test",
      ...EPOCH_NAMESPACES,
      ...AUDIT_NAMESPACES,
      ...CP8_NAMESPACES,
      ...SUB_NAMESPACES,
      ...CP10_NAMESPACES,
      ...UI_NAMESPACES,
      ...LIVE_NAMESPACES,
    ],
  },
  "test-reader-token": {
    identity: "test-reader",
    kind: "human",
    admin: false,
    access: "read",
    namespaces: ["demo", "test", ...SUB_NAMESPACES, ...CP10_NAMESPACES, ...LIVE_NAMESPACES],
  },
  "test-admin-token": {
    identity: "test-admin",
    kind: "human",
    admin: true,
    access: "write",
    namespaces: [
      "demo",
      "test",
      ...EPOCH_NAMESPACES,
      ...SITE_NAMESPACES,
      ...CP8_NAMESPACES,
      ...SUB_NAMESPACES,
      ...CP10_NAMESPACES,
      ...UI_NAMESPACES,
      ...LIVE_NAMESPACES,
    ],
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

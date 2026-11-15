// Bindings not described in wrangler.jsonc, merged into the generated `Env`.

interface Env {
  /**
   * Phase 0 dev tokens, a JSON object `{ "<token>": grant }` (see src/auth.ts).
   * Set in `.dev.vars` locally and in vitest.config.ts for tests; a secret
   * once deployed.
   */
  FOLLIA_DEV_TOKENS: string;
}

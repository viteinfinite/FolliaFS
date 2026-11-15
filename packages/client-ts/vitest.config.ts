import { defineConfig } from "vitest/config";

// Unit tests run in Node against a small fake server (test/fake-server.ts).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});

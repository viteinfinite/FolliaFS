import { defineConfig } from "vitest/config";

// Unit tests of the UI's pure logic (src/logic/), in Node: no DOM needed.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});

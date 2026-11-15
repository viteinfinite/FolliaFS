// Guards for the UI's security rules: content is rendered as text only,
// and nothing is logged to the console (no tokens, no file contents).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { describeError } from "../src/logic/errors";
import { ForbiddenError, InvalidError, TransportError } from "../src/follia";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
  );
}

describe("UI sources", () => {
  const files = sources(join(import.meta.dirname, "..", "src"));

  it("never parse strings as HTML", () => {
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment/);
    }
  });

  it("never log to the console", () => {
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/console\./);
    }
  });

  it("keep the token out of localStorage", () => {
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/localStorage\s*[.[]/);
    }
  });
});

describe("describeError", () => {
  it("lists JSON Schema errors one per line", () => {
    const error = new InvalidError({
      status: "invalid",
      message: "data/prices.json does not match its schema",
      details: [],
      errors: [{ path: "data/prices.json", schema: ".follia/prices.schema.json", instance_path: "/0/price", message: '"x" is not of type "number"' }],
    });
    expect(describeError(error)).toEqual({
      title: "Rejected as invalid",
      lines: [
        "data/prices.json does not match its schema",
        'data/prices.json /0/price: "x" is not of type "number" (schema .follia/prices.schema.json)',
      ],
      transient: false,
    });
  });

  it("explains forbidden and lost connections", () => {
    expect(describeError(new ForbiddenError({ status: "forbidden", message: "outside this token's paths" })).title).toBe("Not allowed");
    expect(describeError(new TransportError("lost")).transient).toBe(true);
  });
});

import { describe, expect, it } from "vitest";

import type { ErrorBody } from "../src/protocol";
import type { SchemaError } from "../src/types";
import { ADMIN_TOKEN, AGENT_TOKEN, connect, put } from "./helpers";

// JSON Schema rules under .follia/ (contract point 9).

const PRICES_SCHEMA = JSON.stringify({
  type: "object",
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        required: ["sku", "price"],
        properties: { sku: { type: "string" }, price: { type: "number", minimum: 0 } },
      },
    },
  },
});

const RULES = JSON.stringify({
  rules: [{ paths: ["data/prices.json", "data/*.prices.json"], schema: ".follia/schemas/prices.schema.json" }],
});

const CONFIG = { ".follia/rules.json": RULES, ".follia/schemas/prices.schema.json": PRICES_SCHEMA };

function schemaErrors(error: ErrorBody): SchemaError[] {
  if (error.status !== "invalid" || !("errors" in error) || error.errors === undefined) {
    throw new Error(`expected schema errors, got ${JSON.stringify(error)}`);
  }
  return error.errors;
}

describe("JSON Schema rules", () => {
  it("accept valid files and reject invalid ones with instance paths", async () => {
    const namespace = "cp8-27";
    await put(namespace, CONFIG);
    const agent = await connect(namespace, AGENT_TOKEN);
    const good = JSON.stringify({ items: [{ sku: "A-1", price: 3 }] });
    await agent.commit({ ops: [{ op: "write", path: "data/prices.json", content: good, expect: "absent" }] });

    const bad = JSON.stringify({ items: [{ sku: "A-1", price: "free" }, { price: -1 }] });
    const error = await agent.fails("commit", {
      ops: [
        { op: "write", path: "data/prices.json", content: bad, expect: 1 },
        { op: "write", path: "talks/a.md", content: "unrelated", expect: "absent" },
      ],
    });
    const errors = schemaErrors(error);
    expect(errors.map((e) => e.instance_path).sort()).toEqual(["/items/0/price", "/items/1", "/items/1/price"]);
    expect(errors.every((e) => e.path === "data/prices.json" && e.schema === ".follia/schemas/prices.schema.json")).toBe(
      true,
    );
    // Nothing of the commit landed.
    expect((await agent.read("talks/a.md")).files[0]).toMatchObject({ status: "not_found" });

    const notJson = await agent.fails("commit", {
      ops: [{ op: "write", path: "data/eu.prices.json", content: "{oops", expect: "absent" }],
    });
    expect(schemaErrors(notJson)[0]).toMatchObject({ path: "data/eu.prices.json", instance_path: "" });

    // Edits and moves are validated on the result.
    const patched = await agent.fails("commit", {
      ops: [{ op: "patch", path: "data/prices.json", ops: [{ op: "replace", path: "/items/0/price", value: "x" }], expect: 1 }],
    });
    expect(schemaErrors(patched)[0].instance_path).toBe("/items/0/price");
    await agent.commit({ ops: [{ op: "write", path: "drafts/p.json", content: "[]", expect: "absent" }] });
    const moved = await agent.fails("commit", {
      ops: [{ op: "move", from: "drafts/p.json", to: "data/us.prices.json", expect_from: 1, expect_to: "absent" }],
    });
    expect(schemaErrors(moved)[0].path).toBe("data/us.prices.json");
    agent.close();
  });

  it("do not revalidate files a commit leaves alone (grandfathering)", async () => {
    const namespace = "cp8-28";
    await put(namespace, { "data/prices.json": '{"legacy": true}', "data/other.json": "x" });
    await put(namespace, CONFIG);
    const agent = await connect(namespace, AGENT_TOKEN);
    // An unrelated file commits fine although data/prices.json is now invalid.
    await agent.commit({ ops: [{ op: "write", path: "data/other.json", content: "y", expect: 1 }] });
    // Touching the grandfathered file needs it to become valid.
    const error = await agent.fails("commit", {
      ops: [{ op: "write", path: "data/prices.json", content: '{"legacy": false}', expect: 1 }],
    });
    expect(schemaErrors(error)[0].path).toBe("data/prices.json");
    await agent.commit({ ops: [{ op: "write", path: "data/prices.json", content: '{"items": []}', expect: 1 }] });
    // Deleting is always allowed.
    await agent.commit({ ops: [{ op: "delete", path: "data/prices.json", expect: 2 }] });
    agent.close();
  });

  it("must stay usable when the configuration changes", async () => {
    const namespace = "cp8-29";
    const admin = await connect(namespace, ADMIN_TOKEN);
    const refused: unknown[][] = [
      // Rules naming a schema that does not exist.
      [{ op: "write", path: ".follia/rules.json", content: RULES, expect: "absent" }],
      // Rules that do not parse.
      [{ op: "write", path: ".follia/rules.json", content: "{rules", expect: "absent" }],
      // A schema that does not compile.
      [
        { op: "write", path: ".follia/rules.json", content: RULES, expect: "absent" },
        { op: "write", path: ".follia/schemas/prices.schema.json", content: '{"type": 12}', expect: "absent" },
      ],
      // A schema pointing at the network.
      [
        { op: "write", path: ".follia/rules.json", content: RULES, expect: "absent" },
        {
          op: "write",
          path: ".follia/schemas/prices.schema.json",
          content: '{"$ref": "https://example.com/s.json"}',
          expect: "absent",
        },
      ],
    ];
    for (const ops of refused) {
      const error = await admin.fails("commit", { ops });
      expect(error, JSON.stringify(ops)).toMatchObject({ status: "invalid" });
      expect((error as { message: string }).message).toContain(".follia/rules.json");
    }

    await admin.commit({
      ops: Object.entries(CONFIG).map(([path, content]) => ({ op: "write", path, content, expect: "absent" })),
    });
    const deleteSchema = await admin.fails("commit", {
      ops: [{ op: "delete", path: ".follia/schemas/prices.schema.json", expect: 1 }],
    });
    expect(deleteSchema).toMatchObject({ status: "invalid" });
    // Removing the rule together with its schema is fine.
    await admin.commit({
      ops: [
        { op: "delete", path: ".follia/rules.json", expect: 1 },
        { op: "delete", path: ".follia/schemas/prices.schema.json", expect: 1 },
      ],
    });
    await admin.commit({ ops: [{ op: "write", path: "data/prices.json", content: "anything", expect: "absent" }] });
    admin.close();
  });

  it("apply to the files of the commit that adds them", async () => {
    const namespace = "cp8-30";
    const admin = await connect(namespace, ADMIN_TOKEN);
    const error = await admin.fails("commit", {
      ops: [
        ...Object.entries(CONFIG).map(([path, content]) => ({ op: "write", path, content, expect: "absent" })),
        { op: "write", path: "data/prices.json", content: '{"items": 3}', expect: "absent" },
      ],
    });
    expect(schemaErrors(error)[0].instance_path).toBe("/items");
    admin.close();
  });
});

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { migrate, SCHEMA_VERSION } from "../src/schema";

function stubFor(namespace: string) {
  return env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
}

describe("schema", () => {
  it("creates exactly the expected tables", async () => {
    const tables = await runInDurableObject(stubFor("schema-tables"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
        )
        .toArray()
        .map((row) => row.name),
    );
    expect(tables).toEqual(["blobs", "commits", "connections", "file_versions", "files", "idempotency", "meta"]);
  });

  it("seeds meta", async () => {
    const meta = await runInDurableObject(stubFor("schema-meta"), (_instance, state) =>
      state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta ORDER BY key").toArray(),
    );
    expect(meta).toEqual([
      { key: "epoch", value: "1" },
      { key: "history_budget_bytes", value: "2147483648" },
      { key: "history_floor_seq", value: "0" },
      { key: "schema_version", value: "3" },
    ]);
    expect(SCHEMA_VERSION).toBe(3);
  });

  it("gives files a created_seq column", async () => {
    const columns = await runInDurableObject(stubFor("schema-files"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('files') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual(["path", "content_hash", "version", "deleted", "commit_seq", "created_seq"]);
  });

  it("gives commits a reverts_seq column", async () => {
    const columns = await runInDurableObject(stubFor("schema-commits"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('commits') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual(["seq", "epoch", "author", "kind", "message", "created_at", "reverts_seq"]);
  });

  it("gives connections only a connection id and the caller", async () => {
    const columns = await runInDurableObject(stubFor("schema-connections"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('connections') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual(["conn_id", "identity", "kind", "admin", "access", "opened_at"]);
  });

  it("indexes file_versions by commit seq", async () => {
    const indexes = await runInDurableObject(stubFor("schema-indexes"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'file_versions' AND sql IS NOT NULL")
        .toArray()
        .map((row) => row.name),
    );
    expect(indexes).toEqual(["file_versions_by_commit"]);
  });

  it("is idempotent when run again", async () => {
    const version = await runInDurableObject(stubFor("schema-again"), (_instance, state) => {
      migrate(state.storage);
      migrate(state.storage);
      return state.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
        .one().value;
    });
    expect(version).toBe("3");
  });
});

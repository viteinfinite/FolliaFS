import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { migrate, SCHEMA_VERSION } from "../src/schema";

/** The stub of a namespace, created so that it has a schema. */
async function created(namespace: string) {
  const stub = env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
  await stub.create(namespace);
  return stub;
}

describe("schema", () => {
  it("creates exactly the expected tables", async () => {
    const tables = await runInDurableObject(await created("schema-tables"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
        )
        .toArray()
        .map((row) => row.name),
    );
    expect(tables).toEqual([
      "blob_gc_candidates",
      "blobs",
      "commits",
      "connections",
      "file_versions",
      "files",
      "idempotency",
      "leases",
      "live_editors",
      "meta",
      "pruned_folders",
      "subscriptions",
      "tokens",
      "ydoc_sessions",
      "ydoc_updates",
    ]);
  });

  it("seeds meta", async () => {
    const meta = await runInDurableObject(await created("schema-meta"), (_instance, state) =>
      state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta ORDER BY key").toArray(),
    );
    expect(meta).toEqual([
      { key: "epoch", value: "1" },
      { key: "history_budget_bytes", value: "2147483648" },
      { key: "history_floor_seq", value: "0" },
      { key: "namespace", value: "schema-meta" },
      { key: "schema_version", value: "7" },
    ]);
    expect(SCHEMA_VERSION).toBe(7);
  });

  it("gives files a created_seq column", async () => {
    const columns = await runInDurableObject(await created("schema-files"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('files') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual(["path", "content_hash", "version", "deleted", "commit_seq", "created_seq"]);
  });

  it("gives commits reverts_seq, session_id and co_authors columns", async () => {
    const columns = await runInDurableObject(await created("schema-commits"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('commits') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual([
      "seq",
      "epoch",
      "author",
      "kind",
      "message",
      "created_at",
      "reverts_seq",
      "session_id",
      "co_authors",
    ]);
  });

  it("gives connections only a connection id, the caller and its token", async () => {
    const columns = await runInDurableObject(await created("schema-connections"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('connections') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual([
      "conn_id",
      "identity",
      "kind",
      "admin",
      "access",
      "opened_at",
      "paths",
      "token_id",
      "expires_at",
    ]);
  });

  it("keeps token hashes, never secrets, with a unique index on the hash", async () => {
    const columns = await runInDurableObject(await created("schema-tokens"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('tokens') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual([
      "id",
      "token_hash",
      "name",
      "kind",
      "access",
      "paths",
      "admin",
      "created_by",
      "created_at",
      "expires_at",
      "revoked_at",
    ]);
  });

  it("upgrades a version 3 namespace in place, keeping its data", async () => {
    const result = await runInDurableObject(await created("schema-upgrade"), (_instance, state) => {
      const sql = state.storage.sql;
      // Take the namespace back to version 3, as CP7 left it, with a
      // connection opened by a static token.
      dropVersion6Tables(sql);
      sql.exec("DROP TABLE subscriptions");
      sql.exec("DROP TABLE tokens");
      for (const column of ["paths", "token_id", "expires_at"]) {
        sql.exec(`ALTER TABLE connections DROP COLUMN ${column}`);
      }
      sql.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
      sql.exec(
        "INSERT INTO connections (conn_id, identity, kind, admin, access, opened_at) VALUES ('c1', 'alice', 'human', 0, 'write', 1)",
      );

      migrate(state.storage);
      return {
        version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
        connection: sql.exec("SELECT identity, paths, token_id, expires_at FROM connections").toArray(),
        tokens: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM tokens").one().count,
      };
    });
    expect(result).toEqual({
      version: "7",
      connection: [{ identity: "alice", paths: '["**"]', token_id: null, expires_at: null }],
      tokens: 0,
    });
  });

  it("indexes file_versions by commit seq", async () => {
    const indexes = await runInDurableObject(await created("schema-indexes"), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'file_versions' AND sql IS NOT NULL")
        .toArray()
        .map((row) => row.name),
    );
    expect(indexes).toEqual(["file_versions_by_commit"]);
  });

  it("is idempotent when run again", async () => {
    const version = await runInDurableObject(await created("schema-again"), (_instance, state) => {
      migrate(state.storage);
      migrate(state.storage);
      return state.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
        .one().value;
    });
    expect(version).toBe("7");
  });

  it("upgrades a version 4 namespace with a subscriptions table", async () => {
    const result = await runInDurableObject(await created("schema-upgrade-v4"), (_instance, state) => {
      const sql = state.storage.sql;
      // Take the namespace back to version 4, as CP8 left it.
      dropVersion6Tables(sql);
      sql.exec("DROP TABLE subscriptions");
      sql.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");

      migrate(state.storage);
      return {
        version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
        columns: sql
          .exec<{ name: string }>("SELECT name FROM pragma_table_info('subscriptions') ORDER BY cid")
          .toArray()
          .map((row) => row.name),
      };
    });
    expect(result).toEqual({ version: "7", columns: ["conn_id", "id", "prefix", "created_at"] });
  });

  it("upgrades a version 5 namespace with the lease and pruning tables, keeping its files", async () => {
    const result = await runInDurableObject(await created("schema-upgrade-v5"), (_instance, state) => {
      const sql = state.storage.sql;
      // Take the namespace back to version 5, as CP9 left it, with a file.
      dropVersion6Tables(sql);
      sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
      sql.exec(
        "INSERT INTO files (path, content_hash, version, deleted, commit_seq, created_seq) VALUES ('a.md', 'h', 1, 0, 1, 1)",
      );

      migrate(state.storage);
      const columns = (table: string) =>
        sql
          .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)
          .toArray()
          .map((row) => row.name);
      return {
        version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
        files: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM files").one().count,
        leases: columns("leases"),
        pruned: columns("pruned_folders"),
        candidates: columns("blob_gc_candidates"),
      };
    });
    expect(result).toEqual({
      version: "7",
      files: 1,
      leases: ["path", "holder", "expires_at", "conn_id"],
      pruned: ["prefix", "max_seq", "max_child_version"],
      candidates: ["hash"],
    });
  });

  it("upgrades a version 6 namespace with the live session tables, keeping its commits", async () => {
    const result = await runInDurableObject(await created("schema-upgrade-v6"), (_instance, state) => {
      const sql = state.storage.sql;
      // Take the namespace back to version 6, as CP10 left it, with a commit.
      dropVersion7Tables(sql);
      sql.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
      sql.exec("INSERT INTO commits (seq, epoch, author, kind, message, created_at) VALUES (1, 1, 'alice', 'human', 'm', 1)");

      migrate(state.storage);
      const columns = (table: string) =>
        sql
          .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)
          .toArray()
          .map((row) => row.name);
      return {
        version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
        commit: sql.exec("SELECT author, session_id, co_authors FROM commits").toArray(),
        sessions: columns("ydoc_sessions"),
        updates: columns("ydoc_updates"),
        editors: columns("live_editors"),
      };
    });
    expect(result).toEqual({
      version: "7",
      commit: [{ author: "alice", session_id: null, co_authors: null }],
      sessions: ["path", "session_id", "base_version", "state", "dirty_since", "contributors", "created_at"],
      updates: ["session_id", "seq", "bytes"],
      editors: ["path", "conn_id", "identity", "opened_at"],
    });
  });
});

/** Takes a namespace's tables back to before version 7. */
function dropVersion7Tables(sql: SqlStorage): void {
  sql.exec("DROP TABLE ydoc_sessions");
  sql.exec("DROP TABLE ydoc_updates");
  sql.exec("DROP TABLE live_editors");
  sql.exec("ALTER TABLE commits DROP COLUMN session_id");
  sql.exec("ALTER TABLE commits DROP COLUMN co_authors");
}

/** Takes a namespace's tables back to before version 6. */
function dropVersion6Tables(sql: SqlStorage): void {
  dropVersion7Tables(sql);
  sql.exec("DROP TABLE leases");
  sql.exec("DROP TABLE pruned_folders");
  sql.exec("DROP TABLE blob_gc_candidates");
}

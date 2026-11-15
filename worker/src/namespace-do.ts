// The namespace Durable Object: the single writer and source of truth for one
// namespace (spec "Architecture"). Its SQLite schema is created or upgraded
// before any request is handled.

import { DurableObject } from "cloudflare:workers";

import { coreVersion } from "./core";
import { migrate } from "./schema";

/** What `GET /v1/ns/:ns/_info` reports about a namespace. */
export interface NamespaceInfo {
  namespace: string;
  schema_version: number;
  epoch: number;
  head_seq: number;
  core_version: string;
  /** Live files only; tombstones are not counted. */
  file_count: number;
}

export class NamespaceDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage);
    });
  }

  /**
   * Describes the namespace. `namespace` is the name the Worker derived this
   * object's id from; it is recorded on the first call.
   */
  info(namespace: string): NamespaceInfo {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('namespace', ?)", namespace);

    const { head_seq } = sql
      .exec<{ head_seq: number }>("SELECT COALESCE(MAX(seq), 0) AS head_seq FROM commits")
      .one();
    const { file_count } = sql
      .exec<{ file_count: number }>("SELECT COUNT(*) AS file_count FROM files WHERE deleted = 0")
      .one();

    return {
      namespace: this.readMeta("namespace"),
      schema_version: Number(this.readMeta("schema_version")),
      epoch: Number(this.readMeta("epoch")),
      head_seq,
      core_version: coreVersion(),
      file_count,
    };
  }

  private readMeta(key: string): string {
    return this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .one().value;
  }
}

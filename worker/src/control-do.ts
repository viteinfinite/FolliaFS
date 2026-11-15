// The control plane: one Durable Object (named CONTROL_OBJECT_NAME) holding
// the authoritative epoch of every namespace (contract point 11). It lives
// outside the namespaces, so restoring a namespace's storage does not
// restore its epoch: a namespace whose local epoch differs knows it was
// restored and adopts the epoch held here.

import { DurableObject } from "cloudflare:workers";

/** The name the single control object's id is derived from. */
export const CONTROL_OBJECT_NAME = "control";

/** The epoch a namespace starts at, matching the `meta.epoch` its schema seeds. */
const FIRST_EPOCH = 1;

export class ControlDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS epochs (
        namespace TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID
    `);
  }

  /** The namespace's authoritative epoch, recording the first epoch for a new namespace. */
  epochOf(namespace: string): number {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ epoch: number }>("SELECT epoch FROM epochs WHERE namespace = ?", namespace)
      .toArray();
    if (rows.length > 0) {
      return rows[0].epoch;
    }
    sql.exec("INSERT INTO epochs (namespace, epoch, updated_at) VALUES (?, ?, ?)", namespace, FIRST_EPOCH, Date.now());
    return FIRST_EPOCH;
  }

  /** Moves the namespace to a new epoch (after a restore) and returns it. */
  bumpEpoch(namespace: string): number {
    const next = this.epochOf(namespace) + 1;
    this.ctx.storage.sql.exec(
      "UPDATE epochs SET epoch = ?, updated_at = ? WHERE namespace = ?",
      next,
      Date.now(),
      namespace,
    );
    return next;
  }
}

/** The control object's stub. */
export function controlPlane(env: Env): DurableObjectStub<ControlDO> {
  return env.CONTROL.get(env.CONTROL.idFromName(CONTROL_OBJECT_NAME));
}

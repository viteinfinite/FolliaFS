// What an operation (or the alarm, or a closing socket) leaves for the
// namespace to send once its own transaction is done: change frames for
// new commits and frames for live co-editors, in the order they must
// arrive (src/namespace-do.ts delivers them). An outside write that ends a
// live session, for instance, sends: the session's save, `live_end`, the
// outside commit, then `live_start` for the next session.

export type Outgoing =
  /** Tell subscribers about commit `seq` (src/subscriptions/publish.ts). */
  | { type: "change"; seq: number }
  /** Send `frame` to the sockets of these connections. */
  | { type: "frame"; connIds: string[]; frame: unknown };

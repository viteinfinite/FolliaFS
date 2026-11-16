// Epochs on the namespace side (contract point 11). The authoritative epoch
// lives in the control plane (src/control-do.ts); NamespaceDO compares it
// with its own `meta.epoch` and adopts it when they differ. This module holds
// what adopting an epoch clears, and the per-request epoch check.

import { clearIdempotency } from "./idempotency";
import { clearLeases } from "./leases/store";
import { clearLive } from "./live/store";
import { invalid, OpError } from "./protocol";
import type { NamespaceStore } from "./storage";
import { clearSubscriptions } from "./subscriptions/registry";

/**
 * Clears the state that belonged to the previous epoch. Runs inside the
 * transaction that sets the new `meta.epoch`, which also closes every
 * socket. Idempotency keys, subscriptions, leases and live sessions (with
 * their editors and unsaved updates: the restore rewound the files they
 * were based on) go. No lease or live frames are sent: every socket is
 * closed with `epoch_changed` anyway, and a client presenting an old
 * session id gets `stale_session`.
 */
export function onEpochChanged(sql: SqlStorage): void {
  clearIdempotency(sql);
  clearSubscriptions(sql);
  clearLeases(sql);
  clearLive(sql);
}

/**
 * A request may carry the `epoch` it was made in. When it does and the
 * namespace has moved on, it fails before doing anything: with
 * `snapshot_expired` for a snapshot read (that history is gone, contract
 * point 8), with `epoch_changed` otherwise.
 */
export function checkRequestEpoch(request: Record<string, unknown>, store: NamespaceStore): void {
  // `subscribe` answers an old epoch with a `resync` frame instead, and
  // stays subscribed (src/subscriptions/ops.ts).
  if (request.op === "subscribe") {
    return;
  }
  const epoch = parseEpochArg(request.epoch);
  if (epoch === undefined) {
    return;
  }
  const current = store.epoch();
  if (epoch === current) {
    return;
  }
  if (request.op === "read" && request.at_seq !== undefined) {
    throw snapshotExpired(store, `at_seq was taken in epoch ${epoch}; the namespace is now at epoch ${current}`);
  }
  throw new OpError({ status: "epoch_changed", epoch: current });
}

/** A request's `epoch`: undefined when absent, `invalid` unless an integer. */
export function parseEpochArg(epoch: unknown): number | undefined {
  if (epoch === undefined) {
    return undefined;
  }
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch)) {
    throw invalid("`epoch` must be an integer");
  }
  return epoch;
}

/** The error for a snapshot read that can no longer be served. */
export function snapshotExpired(store: NamespaceStore, message: string): OpError {
  return new OpError({
    status: "snapshot_expired",
    message,
    epoch: store.epoch(),
    history_floor_seq: store.historyFloorSeq(),
  });
}

// Epochs on the namespace side (contract point 11). The authoritative epoch
// lives in the control plane (src/control-do.ts); NamespaceDO compares it
// with its own `meta.epoch` and adopts it when they differ. This module holds
// what adopting an epoch clears, and the per-request epoch check.

import { clearIdempotency } from "./idempotency";
import { invalid, OpError } from "./protocol";
import type { NamespaceStore } from "./storage";

/**
 * Clears the state that belonged to the previous epoch. Runs inside the
 * transaction that sets the new `meta.epoch`. Idempotency keys go now;
 * live sessions (CP14) and leases (CP10) will be cleared here too.
 */
export function onEpochChanged(sql: SqlStorage): void {
  clearIdempotency(sql);
}

/**
 * A request may carry the `epoch` it was made in. When it does and the
 * namespace has moved on, it fails before doing anything: with
 * `snapshot_expired` for a snapshot read (that history is gone, contract
 * point 8), with `epoch_changed` otherwise.
 */
export function checkRequestEpoch(request: Record<string, unknown>, store: NamespaceStore): void {
  const { epoch } = request;
  if (epoch === undefined) {
    return;
  }
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch)) {
    throw invalid("`epoch` must be an integer");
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

/** The error for a snapshot read that can no longer be served. */
export function snapshotExpired(store: NamespaceStore, message: string): OpError {
  return new OpError({
    status: "snapshot_expired",
    message,
    epoch: store.epoch(),
    history_floor_seq: store.historyFloorSeq(),
  });
}

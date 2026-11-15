// `commit { ops, reads?, folders?, message?, idempotency_key? }`: the core
// primitive (spec "Concurrency and correctness").
//
// Everything after the access check runs inside one `transactionSync`
// callback, synchronously: load the StateView, evaluate it with follia-core,
// then either enrich the error or write the plan. No `await` and no Promise
// anywhere on this path, so no other request can interleave.

import { evaluateCommit } from "../core";
import { type AuthenticatedCaller, forbidden, invalid, isObject, OpError, tooLarge } from "../protocol";
import { loadCommitState } from "../state-loader";
import type { NamespaceStore } from "../storage";
import type { Caller, CommitPlan, FileChange, StateView, UncheckedCommitInput } from "../types";
import { enrichError } from "./conflict";

/** follia-core's default `Limits.max_ops`, checked early so huge commits load nothing. */
export const MAX_COMMIT_OPS = 500;

export interface CommittedFile {
  path: string;
  version: number;
  deleted: boolean;
  /** Null for a tombstone. */
  content_hash: string | null;
}

export interface CommitResult {
  seq: number;
  files: CommittedFile[];
}

export function commit(
  storage: DurableObjectStorage,
  store: NamespaceStore,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
): CommitResult {
  if (caller.access !== "write") {
    throw forbidden(`${caller.identity} has read-only access to this namespace`);
  }
  const input = parseCommitArgs(args);
  const coreCaller: Caller = { identity: caller.identity, kind: caller.kind, admin: caller.admin };

  return storage.transactionSync((): CommitResult => {
    const state = loadCommitState(store, input);
    const evaluated = evaluateCommit(input, state, coreCaller);
    if ("err" in evaluated) {
      // Throwing also rolls the transaction back, though nothing was written.
      throw new OpError(enrichError(store, evaluated.err));
    }
    return applyPlan(store, caller, input.message, state, evaluated.ok);
  });
}

/**
 * Checks the outer shape of a commit. The ops and preconditions themselves
 * are validated by the core. `idempotency_key` is accepted and ignored until
 * idempotency lands (PLAN CP5).
 */
function parseCommitArgs(args: Record<string, unknown>): UncheckedCommitInput {
  const { ops, reads = [], folders = [], message = "" } = args;
  if (!Array.isArray(ops)) {
    throw invalid("commit needs `ops`: an array of operations");
  }
  if (ops.length > MAX_COMMIT_OPS) {
    throw tooLarge(`commit has ${ops.length} operations; the limit is ${MAX_COMMIT_OPS}`);
  }
  if (!ops.every(isObject)) {
    throw invalid("every operation must be a JSON object");
  }
  if (!Array.isArray(reads) || !Array.isArray(folders)) {
    throw invalid("`reads` and `folders` must be arrays");
  }
  if (typeof message !== "string") {
    throw invalid("`message` must be a string");
  }
  return { ops, reads, folders, message };
}

/**
 * Writes a validated plan, row-minimal (spec "Performance"): one `commits`
 * row, then per change one blob insert when the content is new, one `files`
 * upsert and one `file_versions` row.
 */
function applyPlan(
  store: NamespaceStore,
  caller: AuthenticatedCaller,
  message: string,
  state: StateView,
  plan: CommitPlan,
): CommitResult {
  const seq = store.headSeq() + 1;
  store.insertCommit({
    seq,
    epoch: store.epoch(),
    author: caller.identity,
    kind: caller.kind,
    message,
    created_at: Date.now(),
  });
  const files = plan.changes.map((change) => applyChange(store, state, seq, change));
  return { seq, files };
}

function applyChange(store: NamespaceStore, state: StateView, seq: number, change: FileChange): CommittedFile {
  const { path, new_version: version } = change;

  if (change.kind.type === "tombstone") {
    store.tombstoneFile(path, version, seq);
    store.insertFileVersion(path, version, seq, null);
    return { path, version, deleted: true, content_hash: null };
  }

  const { content, content_hash, created } = change.kind;
  store.saveBlob(content_hash, content);
  store.upsertFile({
    path,
    content_hash,
    version,
    deleted: false,
    commit_seq: seq,
    created_seq: created ? seq : existingCreatedSeq(state, path),
  });
  store.insertFileVersion(path, version, seq, content_hash);
  return { path, version, deleted: false, content_hash };
}

/** An update of a live file keeps the seq at which it became live. */
function existingCreatedSeq(state: StateView, path: string): number {
  if (!Object.hasOwn(state.files, path)) {
    throw new Error("commit plan updates a path missing from the state view");
  }
  return state.files[path].created_seq;
}

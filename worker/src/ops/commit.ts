// `commit { ops, reads?, folders?, message?, idempotency_key }`: the core
// primitive (spec "Concurrency and correctness"). `revert` (ops/revert.ts)
// goes through the same `runCommit`.
//
// Everything after the access check and the payload hash runs inside one
// `transactionSync` callback, synchronously: look up the idempotency key,
// load the StateView, evaluate it with follia-core, then either enrich the
// error, or check the history budget (src/history/budget.ts), write the
// plan and store the result under the key. No `await`
// and no Promise anywhere on this path, so no other request can interleave.
//
// A commit touching a file with a live co-editing session carries hooks
// (src/live/outside-writes.ts) that run inside the same transaction: before
// evaluation, an agent's `edit` may merge into the session; after the plan
// is written, the session gets the new text as a Yjs update, or ends.

import { commitPayloadHash, evaluateCommit } from "../core";
import { checkHistoryBudget } from "../history/budget";
import {
  findStoredCommit,
  type IdempotencyScope,
  keyReused,
  parseIdempotencyKey,
  storeCommit,
} from "../idempotency";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, forbidden, invalid, isObject, OpError, tooLarge } from "../protocol";
import { loadCommitState } from "../state-loader";
import type { NamespaceStore } from "../storage";
import type { Caller, CommitPlan, FileChange, Rebased, StateView, UncheckedCommitInput } from "../types";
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
  epoch: number;
  files: CommittedFile[];
  /** Present on a revert commit: the seq it undid. */
  reverts_seq?: number;
  /**
   * Present when edits were applied with an explicit rebase (contract
   * point 7): each lists the commits it was rebased over. Clients mark
   * those files as not seen by the model.
   */
  rebased?: Rebased[];
  /**
   * Present when edits were merged into a live co-editing session over the
   * humans' saves since the version their author expected (spec "Live
   * co-editing" point 6). Same shape and consequence as `rebased`: the
   * author has not seen those files' new content.
   */
  live_merged?: Rebased[];
  /** Present on a retry: this is the stored result of the original commit. */
  replayed?: true;
}

/**
 * What live co-editing does inside the transaction of a commit that
 * touches files with a live session (src/live/outside-writes.ts).
 */
export interface LiveCommitHooks {
  /** Before evaluation: returns the input to evaluate (an `edit` may merge into a session). */
  prepare(input: UncheckedCommitInput): UncheckedCommitInput;
  /** After the plan is written, before the result is stored: updates or ends the sessions. */
  apply(input: UncheckedCommitInput, result: CommitResult): void;
}

export function commit(
  storage: DurableObjectStorage,
  store: NamespaceStore,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
  live?: LiveCommitHooks,
): CommitResult {
  requireWriteAccess(caller);
  const input = parseCommitArgs(args);
  const key = parseIdempotencyKey(args.idempotency_key);
  const payloadHash = commitPayloadHash(input);
  if ("err" in payloadHash) {
    throw new OpError(payloadHash.err);
  }
  return runCommit(storage, store, caller, {
    key,
    payloadHash: payloadHash.ok,
    revertsSeq: null,
    build: () => input,
    live,
  });
}

/** Refuses callers with read-only access. */
export function requireWriteAccess(caller: AuthenticatedCaller): void {
  if (caller.access !== "write") {
    throw forbidden(`${caller.identity} has read-only access to this namespace`);
  }
}

/**
 * A commit ready to run. `revert` builds its ops from history, so the input
 * is built inside the transaction, after the idempotency lookup: a retry
 * replays the stored result even though the history it was built from has
 * moved on.
 */
export interface CommitJob {
  /**
   * The idempotency key; null for a live session save, which no client
   * retries (the alarm retries a failed save, evaluated afresh), so nothing
   * is looked up or stored for it.
   */
  key: string | null;
  /** Hash of the request, compared with the stored one on a retry. */
  payloadHash: string;
  /** Recorded in `commits.reverts_seq`: the seq a revert undoes, null for a plain commit. */
  revertsSeq: number | null;
  /** Builds the commit; may throw an OpError, which aborts the transaction. */
  build: () => UncheckedCommitInput;
  /** Set for the save of a live co-editing session (src/live/sessions.ts). */
  liveSave?: LiveSave;
  /** Set when the commit touches files with a live session. */
  live?: LiveCommitHooks;
}

/** What a session save records on its commit row. */
export interface LiveSave {
  sessionId: string;
  /** The contributors after the author; null when the author was alone. */
  coAuthors: string[] | null;
}

/**
 * The one commit path, shared by `commit` and `revert`: idempotency lookup,
 * state load, evaluation by follia-core (preconditions, permissions, limits,
 * path collisions), then the write and the stored result.
 */
export function runCommit(
  storage: DurableObjectStorage,
  store: NamespaceStore,
  caller: AuthenticatedCaller,
  job: CommitJob,
): CommitResult {
  // The core enforces the caller's globs and the `.follia/` admin rule on
  // every path the commit touches or reads (crates/follia-core/src/commit.rs).
  const coreCaller: Caller = { identity: caller.identity, kind: caller.kind, admin: caller.admin, paths: caller.paths };
  const pathScope = PathScope.of(caller);

  return storage.transactionSync((): CommitResult => {
    const now = Date.now();
    const scope: IdempotencyScope | null =
      job.key === null ? null : { epoch: store.epoch(), identity: caller.identity, key: job.key };

    // A retry: replay the stored result, or refuse a different payload.
    const stored = scope === null ? undefined : findStoredCommit(storage.sql, scope, now);
    if (stored !== undefined) {
      if (stored.payload_hash !== job.payloadHash) {
        throw keyReused();
      }
      const original: CommitResult = JSON.parse(stored.result);
      return { ...original, replayed: true };
    }

    const built = job.build();
    const input = job.live === undefined ? built : job.live.prepare(built);
    const state = loadCommitState(store, input);
    const evaluated = evaluateCommit(input, state, coreCaller);
    if ("err" in evaluated) {
      // Throwing also rolls the transaction back, though nothing was written.
      // Failed commits are not stored: a retry is evaluated again.
      throw new OpError(enrichError(store, pathScope, evaluated.err));
    }
    checkHistoryBudget(storage.sql, evaluated.ok);
    const result = applyPlan(store, caller, job, input.message, state, evaluated.ok);
    job.live?.apply(input, result);
    if (scope !== null) {
      storeCommit(storage.sql, scope, job.payloadHash, result, now);
    }
    return result;
  });
}

/**
 * Checks the outer shape of a commit. The ops and preconditions themselves
 * are validated by the core; `idempotency_key` is checked by the caller.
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
  job: CommitJob,
  message: string,
  state: StateView,
  plan: CommitPlan,
): CommitResult {
  const seq = store.headSeq() + 1;
  const epoch = store.epoch();
  const revertsSeq = job.revertsSeq;
  store.insertCommit({
    seq,
    epoch,
    author: caller.identity,
    kind: caller.kind,
    message,
    // Never earlier than the previous commit, even if the clock stepped
    // back: history pruning finds "older than" by seq (src/history/floor.ts).
    created_at: Math.max(Date.now(), store.headCreatedAt()),
    reverts_seq: revertsSeq,
    session_id: job.liveSave?.sessionId ?? null,
    co_authors: job.liveSave?.coAuthors ?? null,
  });
  const files = plan.changes.map((change) => applyChange(store, state, seq, change));
  const result: CommitResult = { seq, epoch, files };
  if (revertsSeq !== null) {
    result.reverts_seq = revertsSeq;
  }
  if (plan.rebased !== undefined && plan.rebased.length > 0) {
    result.rebased = plan.rebased;
  }
  return result;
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

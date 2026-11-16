// `revert { seq, paths?, message?, idempotency_key }`: undo one commit with
// a new commit (contract point 13; spec "Operations and protocol").
//
// For each path commit `seq` changed (or only those in `paths`), the new
// commit restores the content the path had just before `seq`, or deletes it
// when it did not exist then (or was a tombstone). Moves and directory
// moves need nothing special: they are per-path changes in `file_versions`.
//
// Every path must still be at the version commit `seq` produced, so a
// revert over a newer change fails with a normal conflict, diff and
// intervening commits included. Live versions are checked by the core
// through each op's `expect`. A tombstone cannot be expected by version
// (`absent` also matches a newer tombstone), so for paths `seq` deleted the
// version is checked here first (see `checkStillDeletedBy`).
//
// The ops then run through `runCommit`, exactly like a `commit`: same
// transaction, idempotency, permissions, limits and path-collision rule.
// The new commit keeps the caller's `kind` and records `reverts_seq`.

import { revertPayloadHash } from "../core";
import { snapshotExpired } from "../epoch";
import { parseIdempotencyKey } from "../idempotency";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, invalid, OpError, tooLarge } from "../protocol";
import type { CommitFile, NamespaceStore } from "../storage";
import type { Op, RevertPayload, UncheckedCommitInput } from "../types";
import { normalizedPath } from "./args";
import { type CommitResult, type LiveCommitHooks, MAX_COMMIT_OPS, requireWriteAccess, runCommit } from "./commit";
import { enrichError } from "./conflict";

export function revert(
  storage: DurableObjectStorage,
  store: NamespaceStore,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
  live?: LiveCommitHooks,
): CommitResult {
  requireWriteAccess(caller);
  const request = parseRevertArgs(args);
  const key = parseIdempotencyKey(args.idempotency_key);
  const payloadHash = revertPayloadHash(request);
  if ("err" in payloadHash) {
    throw new OpError(payloadHash.err);
  }
  return runCommit(storage, store, caller, {
    key,
    payloadHash: payloadHash.ok,
    revertsSeq: request.seq,
    build: () => buildRevertCommit(store, PathScope.of(caller), request),
    live,
  });
}

function parseRevertArgs(args: Record<string, unknown>): RevertPayload {
  const { seq, paths, message } = args;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    throw invalid("revert needs `seq`: the seq of the commit to revert (a positive integer)");
  }
  if (message !== undefined && typeof message !== "string") {
    throw invalid("`message` must be a string");
  }
  return {
    seq,
    paths: paths === undefined ? null : parsePaths(paths),
    message: message === undefined || message === "" ? `Revert #${seq}` : message,
  };
}

function parsePaths(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid("`paths` must be a non-empty array of paths");
  }
  if (raw.length > MAX_COMMIT_OPS) {
    throw invalid(`\`paths\` accepts at most ${MAX_COMMIT_OPS} paths`);
  }
  return raw.map((path) => {
    if (typeof path !== "string") {
      throw invalid("each item of `paths` must be a string");
    }
    return normalizedPath(path);
  });
}

/**
 * The commit that undoes commit `request.seq`. Runs inside the commit's
 * transaction, so history cannot move between building and evaluating it.
 */
function buildRevertCommit(store: NamespaceStore, scope: PathScope, request: RevertPayload): UncheckedCommitInput {
  const { seq } = request;
  if (seq > store.headSeq() || store.getCommit(seq) === undefined) {
    throw new OpError({ status: "not_found", message: `there is no commit #${seq}`, seq });
  }
  // Reverting needs the state just before `seq`, which is only kept from the
  // history floor on.
  if (seq - 1 < store.historyFloorSeq()) {
    throw snapshotExpired(store, `the state before commit #${seq} is below the history floor`);
  }

  // Every path is checked before anything about it is reported (the core
  // checks the ops again): a revert reaching outside the caller's globs is
  // refused as a whole.
  for (const path of request.paths ?? []) {
    scope.require(path);
  }
  const changed = request.paths === null ? allFilesOf(store, seq) : namedFilesOf(store, seq, request.paths);
  for (const file of changed) {
    scope.require(file.path);
  }
  const ops: Op[] = [];
  for (const file of changed) {
    if (file.deleted) {
      checkStillDeletedBy(store, scope, file);
    }
    const op = undoOp(store, file, seq);
    if (op !== undefined) {
      ops.push(op);
    }
  }
  if (ops.length === 0) {
    throw invalid(`commit #${seq} has nothing to revert`);
  }
  return { ops, reads: [], folders: [], message: request.message };
}

/** Every file commit `seq` changed; too large to revert at once beyond MAX_COMMIT_OPS. */
function allFilesOf(store: NamespaceStore, seq: number): CommitFile[] {
  const changed = store.filesOfCommit(seq, { type: "all" }, MAX_COMMIT_OPS + 1);
  if (changed.length > MAX_COMMIT_OPS) {
    throw tooLarge(`commit #${seq} changed more than ${MAX_COMMIT_OPS} paths; revert it in parts with \`paths\``);
  }
  return changed;
}

/** The files named in `paths`, each of which commit `seq` must have changed. */
function namedFilesOf(store: NamespaceStore, seq: number, paths: string[]): CommitFile[] {
  const changed: CommitFile[] = [];
  const untouched: string[] = [];
  for (const path of new Set(paths)) {
    const [file] = store.filesOfCommit(seq, { type: "path", path }, 1);
    if (file === undefined) {
      untouched.push(path);
    } else {
      changed.push(file);
    }
  }
  if (untouched.length > 0) {
    throw new OpError({
      status: "invalid",
      message: `commit #${seq} did not change ${untouched.join(", ")}`,
      details: untouched,
    });
  }
  return changed;
}

/**
 * Fails with a file conflict unless a path that commit `seq` deleted is
 * still at the tombstone `seq` produced: if it was recreated (and maybe
 * deleted again) since, restoring it would silently undo that history.
 *
 * The conflict has the core's shape with `expected` = the tombstone's
 * version, and goes through the same enrichment as any commit conflict: the
 * commits since that version are listed. The expected version has no
 * content, so `diff` is null and `content` is the current content (null
 * while the path is a tombstone).
 */
function checkStillDeletedBy(store: NamespaceStore, scope: PathScope, file: CommitFile): void {
  const current = store.getFile(file.path);
  if (current !== undefined && current.version === file.version) {
    return;
  }
  throw new OpError(
    enrichError(store, scope, {
      status: "conflict",
      scope: "file",
      path: file.path,
      expected: file.version,
      current: {
        version: current?.version ?? null,
        deleted: current?.deleted ?? false,
        content_hash: current === undefined || current.deleted ? null : current.content_hash,
      },
    }),
  );
}

/**
 * The op that puts one path back as it was just before commit `seq`, with
 * the version `seq` produced as its precondition. Undefined when the path
 * was absent both before and after `seq` (nothing to undo).
 */
function undoOp(store: NamespaceStore, file: CommitFile, seq: number): Op | undefined {
  const { path } = file;
  // A tombstone cannot be expected by version: `absent` is the precondition
  // the core offers, and checkStillDeletedBy has checked the exact version.
  const expect = file.deleted ? "absent" : file.version;
  const before = store.versionAtSeq(path, seq - 1);

  if (before !== undefined && before.content_hash !== null) {
    return { op: "write", path, content: store.content(before.content_hash), expect };
  }
  if (file.deleted) {
    return undefined;
  }
  return { op: "delete", path, expect };
}

// Outside writes to a file with a live session (CP14 interim; spec "Live
// co-editing" points 5 and 9). An agent's or the CLI's commit, a revert, a
// delete or a move of such a file must neither overwrite the session's
// text nor be overwritten by it. Before the write runs, in the same
// synchronous turn (so nothing else runs in between), the session is saved
// as a new version and ended: its editors get `live_end` and return to
// plain mode. The write then runs its normal version check: a writer that
// had not seen the session's text gets a conflict with its diff. After the
// write, a new session starts from the new version if two editors still
// have the file open.
//
// The session ends in its own transaction just before the write's, not in
// the same one: a refused write would otherwise roll the save back.
//
// Nothing is ended for a write that cannot run anyway: a read-only token,
// a path outside the caller's globs, or a retry the idempotency table
// answers. CP15 replaces this with saved-then-checked Yjs updates.

import { findStoredCommit, parseIdempotencyKey } from "../idempotency";
import { normalizePath, normalizePrefix } from "../core";
import { PathScope } from "../path-scope";
import type { AuthenticatedCaller } from "../protocol";
import type { NamespaceStore } from "../storage";
import { endBeforeOutsideWrite, type LiveContext, sessionsTouched, settle, type Touched } from "./sessions";

/** Most files of a reverted commit looked at for live sessions (a revert is capped at 500). */
const MAX_REVERT_FILES = 501;

/**
 * Runs an outside write (`write`, a commit or revert, which must also
 * queue its own change announcement) after saving and ending the live
 * sessions it touches, then restarts them.
 */
export function guardOutsideWrite<T>(
  ctx: LiveContext,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
  touched: Touched,
  write: () => T,
): T {
  const sessions = sessionsTouched(ctx, touched);
  if (sessions.length === 0 || !mayRun(ctx, caller, args)) {
    return write();
  }
  const scope = PathScope.of(caller);
  const { ended, refusal } = endBeforeOutsideWrite(
    ctx,
    sessions.filter((session) => scope.allows(session.path)),
  );
  try {
    if (refusal !== null) {
      throw refusal;
    }
    return write();
  } finally {
    for (const path of ended) {
      settle(ctx, path);
    }
  }
}

/** False when the write will be refused or replayed without running. */
function mayRun(ctx: LiveContext, caller: AuthenticatedCaller, args: Record<string, unknown>): boolean {
  if (caller.access !== "write") {
    return false;
  }
  let key: string;
  try {
    key = parseIdempotencyKey(args.idempotency_key);
  } catch {
    return false;
  }
  const scope = { epoch: ctx.store.epoch(), identity: caller.identity, key };
  return findStoredCommit(ctx.storage.sql, scope, ctx.now) === undefined;
}

/** The files a `commit` request's ops name (malformed ops are skipped: the commit refuses them). */
export function touchedByCommit(args: Record<string, unknown>): Touched {
  const touched: Touched = { paths: new Set(), prefixes: [] };
  const ops = Array.isArray(args.ops) ? args.ops : [];
  for (const op of ops) {
    if (typeof op !== "object" || op === null) {
      continue;
    }
    const fields = op as Record<string, unknown>;
    for (const name of ["path", "from", "to"]) {
      addPath(touched, fields[name]);
    }
    for (const name of ["from_prefix", "to_prefix"]) {
      addPrefix(touched, fields[name]);
    }
  }
  return touched;
}

/** The files a `revert` request would change: those its commit changed, or the named ones. */
export function touchedByRevert(store: NamespaceStore, args: Record<string, unknown>): Touched {
  const touched: Touched = { paths: new Set(), prefixes: [] };
  if (typeof args.seq !== "number" || !Number.isSafeInteger(args.seq)) {
    return touched;
  }
  for (const file of store.filesOfCommit(args.seq, { type: "all" }, MAX_REVERT_FILES)) {
    touched.paths.add(file.path);
  }
  if (Array.isArray(args.paths)) {
    const named = new Set<string>();
    for (const path of args.paths) {
      const normalized = typeof path === "string" ? normalizePath(path) : undefined;
      if (normalized !== undefined && "ok" in normalized) {
        named.add(normalized.ok);
      }
    }
    touched.paths = new Set([...touched.paths].filter((path) => named.has(path)));
  }
  return touched;
}

function addPath(touched: Touched, raw: unknown): void {
  if (typeof raw === "string") {
    const normalized = normalizePath(raw);
    if ("ok" in normalized) {
      touched.paths.add(normalized.ok);
    }
  }
}

function addPrefix(touched: Touched, raw: unknown): void {
  if (typeof raw === "string") {
    const normalized = normalizePrefix(raw);
    if ("ok" in normalized) {
      touched.prefixes.push(normalized.ok);
    }
  }
}

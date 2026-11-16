// Outside writes to files with a live session (spec "Live co-editing"
// points 5 to 7 and 9, contract point 12): an agent's or the CLI's commit,
// a revert, a delete or a move. They must never silently overwrite the
// humans' typing (UC1.3), and editors must see what landed without losing
// their cursor or their unsent typing.
//
// 1. Save first. In the same synchronous turn as the write, before it,
//    every touched session with unsaved updates is saved as a new version,
//    each in its own transaction. The write then runs its normal version
//    check: a writer based on an older version gets a conflict with the
//    diff of the humans' text. The save is a real version on its own, so
//    nothing is lost if the write is then refused.
// 2. Inside the write's own transaction (src/ops/commit.ts hooks):
//    - before evaluation, an `edit` expecting a version older than the
//      save may merge into the session (src/live/merge.ts);
//    - after the plan is written, each touched session either takes the
//      new text as a Yjs update, computed by the server from a minimal
//      UTF-16 diff between the session's text and the committed text, and
//      the commit becomes the session's saved version; or ends, for a
//      delete, a move (of the file or onto it) or a revert: its rows are
//      deleted in that same transaction. A refused write rolls all of it
//      back, so the session is untouched; only the save of step 1 stays.
// 3. After the transaction, the editors hear about it in order: the
//    update and `live_saved`, or `live_end`; then the commit's change
//    frame; then, after a revert, a new session if two editors are still
//    there (`live_start`).
//
// Nothing is saved for a write that cannot run anyway: a read-only token,
// a path outside the caller's globs, or a retry the idempotency table
// answers (its stored result is replayed, nothing is applied twice).

import { normalizePath, normalizePrefix, ydocApply, ydocDiffUpdate, ydocText } from "../core";
import { findStoredCommit, parseIdempotencyKey } from "../idempotency";
import { type CommitResult, type CommittedFile, type LiveCommitHooks } from "../ops/commit";
import { PathScope } from "../path-scope";
import type { AuthenticatedCaller } from "../protocol";
import type { NamespaceStore } from "../storage";
import type { Rebased, UncheckedCommitInput } from "../types";
import { type LiveEndReason, type LiveFrame, toBase64 } from "./frames";
import { mergeOverSessionSaves } from "./merge";
import { type LiveContext, saveBeforeOutsideWrite, sessionsTouched, settle, type Touched } from "./sessions";
import { MAX_STATE_BYTES } from "./settings";
import { compact, deleteSession, editorsOf, markSaved, type SessionRow, sessionOf } from "./store";

/** Most files of a reverted commit looked at for live sessions (a revert is capped at 500). */
const MAX_REVERT_FILES = 501;

export type OutsideWriteKind = "commit" | "revert";

/** One outside write: what it touches, and how to run and announce it. */
export interface OutsideWrite {
  kind: OutsideWriteKind;
  touched: Touched;
  /** Runs the commit or revert, with the hooks when it touches a live session. */
  run: (live: LiveCommitHooks | undefined) => CommitResult;
  /** Queues the commit's change frame (not for a replayed retry). */
  announce: (result: CommitResult) => void;
}

/** Runs an outside write, saving the live sessions it touches first, then updating or ending them. */
export function runOutsideWrite(
  ctx: LiveContext,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
  write: OutsideWrite,
): CommitResult {
  const scope = PathScope.of(caller);
  const sessions = sessionsTouched(ctx, write.touched).filter((session) => scope.allows(session.path));
  if (sessions.length === 0 || !mayRun(ctx, caller, args)) {
    const result = write.run(undefined);
    write.announce(result);
    return result;
  }
  saveBeforeOutsideWrite(ctx, sessions);
  const hooks = new SessionHooks(ctx, caller, write.kind, sessions.map((session) => session.path));
  const result = write.run(hooks);
  if (result.replayed !== true) {
    hooks.deliver();
  }
  write.announce(result);
  // A revert ended its sessions; editors still there get a new one on the restored text.
  for (const path of hooks.endedPaths()) {
    settle(ctx, path);
  }
  return result;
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

/** What the editors are told once the write's transaction is done. */
type Effect =
  | { type: "updated"; sessionId: string; state: Uint8Array; connIds: string[]; frames: LiveFrame[] }
  | { type: "ended"; sessionId: string; path: string; connIds: string[]; frame: LiveFrame };

/**
 * The hooks run inside the write's transaction. Rows are written there;
 * the in-memory documents and the frames wait for `deliver`, so a refused
 * write leaves no trace.
 */
class SessionHooks implements LiveCommitHooks {
  private readonly merged: Rebased[] = [];
  private readonly effects: Effect[] = [];
  /** The file as the session last saved it, before the write: what an ended session's editors fall back to. */
  private readonly savedHashes = new Map<string, string | null>();

  constructor(
    private readonly ctx: LiveContext,
    private readonly caller: AuthenticatedCaller,
    private readonly kind: OutsideWriteKind,
    private readonly paths: string[],
  ) {}

  prepare(input: UncheckedCommitInput): UncheckedCommitInput {
    // A failed attempt is rolled back and never retried in this object, but
    // keep the hooks consistent if `prepare` ever ran twice.
    this.merged.length = 0;
    this.effects.length = 0;
    for (const path of this.paths) {
      const file = this.ctx.store.getFile(path);
      this.savedHashes.set(path, file === undefined || file.deleted ? null : file.content_hash);
    }
    const ops = input.ops.map((op) => this.mergeIfLive(op));
    return { ...input, ops };
  }

  /** An `edit` on a live file that may merge gets the current version as its `expect`. */
  private mergeIfLive(op: unknown): unknown {
    if (typeof op !== "object" || op === null) {
      return op;
    }
    const fields = op as Record<string, unknown>;
    for (const path of this.paths) {
      const merged = mergeOverSessionSaves(this.ctx.store, path, fields);
      if (merged !== undefined) {
        this.merged.push(merged);
        return { ...fields, expect: merged.to_version };
      }
    }
    return op;
  }

  apply(input: UncheckedCommitInput, result: CommitResult): void {
    const ending = this.kind === "revert" ? undefined : endingOps(input);
    for (const path of this.paths) {
      const session = sessionOf(this.ctx.storage.sql, path);
      const file = result.files.find((entry) => entry.path === path);
      if (session === undefined || file === undefined) {
        continue;
      }
      const reason = ending === undefined ? "reverted" : endReason(ending, path, file);
      if (reason !== undefined) {
        this.end(session, reason);
      } else {
        this.update(session, file, result.seq);
      }
    }
    if (this.merged.length > 0) {
      result.live_merged = [...this.merged];
    }
  }

  /** The session takes the committed text as a Yjs update; the commit is its new saved version. */
  private update(session: SessionRow, file: CommittedFile, seq: number): void {
    const { storage, store, docs } = this.ctx;
    const state = docs.get(session.session_id);
    const content = store.content(file.content_hash ?? "");
    const frames: LiveFrame[] = [];
    let next = state;
    if (ydocText(state) !== content) {
      const update = ydocDiffUpdate(state, content);
      next = ydocApply(state, [update]).state;
      if (next.length > MAX_STATE_BYTES) {
        this.end(session, "outside_write");
        return;
      }
      frames.push({ op: "live_update", path: session.path, session_id: session.session_id, update: toBase64(update) });
    }
    compact(storage.sql, session.session_id, next);
    markSaved(storage.sql, session.session_id, file.version);
    frames.push({
      op: "live_saved",
      path: session.path,
      session_id: session.session_id,
      seq,
      version: file.version,
      content_hash: file.content_hash ?? "",
      author: this.caller.identity,
      co_authors: [],
    });
    const connIds = editorsOf(storage.sql, session.path);
    this.effects.push({ type: "updated", sessionId: session.session_id, state: next, connIds, frames });
  }

  /** The session's rows go with the write; editors fall back to its last saved version. */
  private end(session: SessionRow, reason: LiveEndReason): void {
    const sql = this.ctx.storage.sql;
    deleteSession(sql, session.session_id);
    const frame: LiveFrame = {
      op: "live_end",
      path: session.path,
      session_id: session.session_id,
      reason,
      version: session.base_version,
      content_hash: this.savedHashes.get(session.path) ?? null,
    };
    const connIds = editorsOf(sql, session.path);
    this.effects.push({ type: "ended", sessionId: session.session_id, path: session.path, connIds, frame });
  }

  /** After the write's transaction: the documents in memory, then the frames, in order. */
  deliver(): void {
    const { docs, outbox } = this.ctx;
    for (const effect of this.effects) {
      if (effect.type === "updated") {
        docs.set(effect.sessionId, effect.state);
        for (const frame of effect.frames) {
          send(outbox, effect.connIds, frame);
        }
      } else {
        docs.forget(effect.sessionId);
        send(outbox, effect.connIds, effect.frame);
      }
    }
  }

  /** The files whose session this write ended. */
  endedPaths(): string[] {
    return this.effects.flatMap((effect) => (effect.type === "ended" ? [effect.path] : []));
  }
}

function send(outbox: LiveContext["outbox"], connIds: string[], frame: LiveFrame): void {
  if (connIds.length > 0) {
    outbox.push({ type: "frame", connIds, frame });
  }
}

/** The paths and folders a commit deletes or moves (from or onto), with why. */
interface EndingOps {
  paths: Map<string, LiveEndReason>;
  /** `move_dir` source and destination folders. */
  prefixes: string[];
}

function endingOps(input: UncheckedCommitInput): EndingOps {
  const ending: EndingOps = { paths: new Map(), prefixes: [] };
  for (const op of input.ops) {
    if (typeof op !== "object" || op === null) {
      continue;
    }
    const fields = op as Record<string, unknown>;
    if (fields.op === "delete") {
      addEndingPath(ending, fields.path, "deleted");
    } else if (fields.op === "move") {
      addEndingPath(ending, fields.from, "moved");
      addEndingPath(ending, fields.to, "moved");
    } else if (fields.op === "move_dir") {
      addEndingPrefix(ending, fields.from_prefix);
      addEndingPrefix(ending, fields.to_prefix);
    }
  }
  return ending;
}

/** Why the write ends `path`'s session; undefined when the session takes the new text. */
function endReason(ending: EndingOps, path: string, file: CommittedFile): LiveEndReason | undefined {
  const reason = ending.paths.get(path);
  if (reason !== undefined) {
    return reason;
  }
  if (ending.prefixes.some((prefix) => path.startsWith(prefix))) {
    return "moved";
  }
  return file.deleted ? "deleted" : undefined;
}

function addEndingPath(ending: EndingOps, raw: unknown, reason: LiveEndReason): void {
  if (typeof raw === "string") {
    const normalized = normalizePath(raw);
    if ("ok" in normalized) {
      ending.paths.set(normalized.ok, reason);
    }
  }
}

function addEndingPrefix(ending: EndingOps, raw: unknown): void {
  if (typeof raw === "string") {
    const normalized = normalizePrefix(raw);
    if ("ok" in normalized) {
      ending.prefixes.push(normalized.ok);
    }
  }
}

// -- what a request touches ---------------------------------------------------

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

// The session lifecycle (spec "Live co-editing (Yjs)"):
//
// - A file gets a session when a second editor opens it (`settle`): the
//   server seeds the document from the file's current version (only the
//   server ever seeds) and sends `live_start` to the editors.
// - Updates are stored on receipt (src/live/ops.ts). The save alarm
//   (src/live/task.ts) saves the merged text as a new file version through
//   the normal commit path, compacts the stored updates into one state row
//   and attributes the commit to the tokens that sent updates since the
//   last save: the first one is the commit's author, the others are
//   recorded in `co_authors`. The commit's kind is always `human`.
// - When fewer than two editors are left, the session saves and ends; the
//   remaining editor gets `live_end` and returns to plain mode.
// - An outside write to a file with a session (commit, revert, delete,
//   move) first saves and ends the session, then runs its own version
//   check (src/live/guard.ts): the CP14 interim before CP15 turns outside
//   writes into Yjs updates.
//
// A save that fails (schema rules added since, the history budget full)
// keeps the session and its text, tells the editors, and is retried by the
// alarm; a session that cannot be saved is never dropped.

import { contentHash, rulesCoverPath, ydocSeed, ydocText } from "../core";
import type { Outgoing } from "../outbox";
import { type CommitResult, runCommit } from "../ops/commit";
import { ALL_PATHS, type AuthenticatedCaller, type ErrorBody, OpError } from "../protocol";
import type { NamespaceStore } from "../storage";
import type { LiveDocs } from "./docs";
import { type LiveEndReason, type LiveFrame, type SessionView, toBase64 } from "./frames";
import {
  allSessions,
  compact,
  deleteSession,
  editorsOf,
  insertSession,
  markSaved,
  removeEditorsExcept,
  type SessionRow,
  sessionOf,
} from "./store";

/** Everything the lifecycle needs; frames and commits to announce go to `outbox`, in order. */
export interface LiveContext {
  storage: DurableObjectStorage;
  store: NamespaceStore;
  docs: LiveDocs;
  outbox: Outgoing[];
  now: number;
}

export const SAVE_MESSAGE = "Live co-editing";

const RULES_PATH = ".follia/rules.json";

/**
 * True when `path` may get a live session: not under `.follia/`, and no
 * JSON Schema rule covers it (v1 limits live co-editing to files without a
 * schema; their editors stay in plain mode).
 */
export function liveAllowed(store: NamespaceStore, path: string): boolean {
  if (path === ".follia" || path.startsWith(".follia/")) {
    return false;
  }
  const rules = store.getFile(RULES_PATH);
  if (rules === undefined || rules.deleted) {
    return true;
  }
  return !rulesCoverPath(store.content(rules.content_hash), path);
}

/**
 * Starts or ends the session of `path` to match its editors: a session
 * while two or more are open, none otherwise. `opener` (the editor that
 * just joined) gets the session in its reply rather than as a frame.
 */
export function settle(ctx: LiveContext, path: string, opener?: string): void {
  const editors = editorsOf(ctx.storage.sql, path);
  const session = sessionOf(ctx.storage.sql, path);
  if (session !== undefined) {
    if (editors.length < 2 && saveSession(ctx, session)) {
      endSession(ctx, session, "alone");
    }
    return;
  }
  if (editors.length >= 2) {
    startSession(ctx, path, opener);
  }
}

/** Seeds a session from the file's current version and tells its editors. */
function startSession(ctx: LiveContext, path: string, opener?: string): void {
  const file = ctx.store.getFile(path);
  if (file === undefined || file.deleted || !liveAllowed(ctx.store, path)) {
    return;
  }
  const state = ydocSeed(ctx.store.content(file.content_hash));
  const session: SessionRow = {
    path,
    session_id: crypto.randomUUID(),
    base_version: file.version,
    dirty_since: null,
    contributors: [],
    created_at: ctx.now,
  };
  insertSession(ctx.storage.sql, session, state);
  ctx.docs.set(session.session_id, state);
  const recipients = editorsOf(ctx.storage.sql, path).filter((connId) => connId !== opener);
  send(ctx, recipients, { op: "live_start", path, ...viewOf(session, state) });
}

/** The session as an editor joins it: its id, base version and current document. */
export function sessionView(ctx: LiveContext, session: SessionRow): SessionView {
  return viewOf(session, ctx.docs.get(session.session_id));
}

function viewOf(session: SessionRow, state: Uint8Array): SessionView {
  return { session_id: session.session_id, base_version: session.base_version, state: toBase64(state) };
}

/**
 * Saves the session's text as a new file version when it has unsaved
 * updates, and compacts its stored updates into one state row. Returns
 * false when the save was refused: the session stays unsaved (its editors
 * are told) and the alarm tries again.
 */
export function saveSession(ctx: LiveContext, session: SessionRow): boolean {
  if (session.dirty_since === null) {
    return true;
  }
  const sql = ctx.storage.sql;
  const state = ctx.docs.get(session.session_id);
  const text = ydocText(state);
  const outcome = ctx.storage.transactionSync((): SaveOutcome => {
    compact(sql, session.session_id, state);
    const file = ctx.store.getFile(session.path);
    if (file !== undefined && !file.deleted && file.content_hash === contentHash(text)) {
      // Typed and undone: nothing to commit.
      markSaved(sql, session.session_id, file.version);
      return { type: "unchanged" };
    }
    try {
      const result = commitSave(ctx, session, text);
      markSaved(sql, session.session_id, savedVersion(result, session.path));
      return { type: "saved", result };
    } catch (error) {
      if (error instanceof OpError) {
        return { type: "refused", error: error.error };
      }
      throw error;
    }
  });
  if (outcome.type === "refused") {
    send(ctx, editorsOf(sql, session.path), {
      op: "live_save_failed",
      path: session.path,
      session_id: session.session_id,
      error: outcome.error,
    });
    return false;
  }
  if (outcome.type === "saved") {
    announceSave(ctx, session, outcome.result);
  }
  return true;
}

type SaveOutcome =
  | { type: "unchanged" }
  | { type: "saved"; result: CommitResult }
  /** The commit was refused; its transaction was rolled back, the compaction kept. */
  | { type: "refused"; error: ErrorBody };

/** The save commit: a whole-file write expecting the version the session last saved. */
function commitSave(ctx: LiveContext, session: SessionRow, text: string): CommitResult {
  const [author = "live-session", ...others] = session.contributors;
  const caller: AuthenticatedCaller = {
    identity: author,
    kind: "human",
    admin: false,
    access: "write",
    paths: ALL_PATHS,
    tokenId: null,
    expiresAt: null,
  };
  const input = {
    ops: [{ op: "write", path: session.path, content: text, expect: session.base_version }],
    reads: [],
    folders: [],
    message: SAVE_MESSAGE,
  };
  return runCommit(ctx.storage, ctx.store, caller, {
    key: null,
    payloadHash: "",
    revertsSeq: null,
    build: () => input,
    liveSave: { sessionId: session.session_id, coAuthors: others.length > 0 ? others : null },
  });
}

function savedVersion(result: CommitResult, path: string): number {
  const file = result.files.find((entry) => entry.path === path);
  if (file === undefined) {
    throw new Error("a session save did not change its file");
  }
  return file.version;
}

/** Subscribers hear about the save's commit; editors get `live_saved`. */
function announceSave(ctx: LiveContext, session: SessionRow, result: CommitResult): void {
  ctx.outbox.push({ type: "change", seq: result.seq });
  const file = result.files.find((entry) => entry.path === session.path);
  const [author = "live-session", ...others] = session.contributors;
  send(ctx, editorsOf(ctx.storage.sql, session.path), {
    op: "live_saved",
    path: session.path,
    session_id: session.session_id,
    seq: result.seq,
    version: file?.version ?? session.base_version,
    content_hash: file?.content_hash ?? "",
    author,
    co_authors: others,
  });
}

/** Drops a saved session and tells its editors to go back to plain mode. */
function endSession(ctx: LiveContext, session: SessionRow, reason: LiveEndReason): void {
  deleteSession(ctx.storage.sql, session.session_id);
  ctx.docs.forget(session.session_id);
  const file = ctx.store.getFile(session.path);
  send(ctx, editorsOf(ctx.storage.sql, session.path), {
    op: "live_end",
    path: session.path,
    session_id: session.session_id,
    reason,
    version: file?.version ?? session.base_version,
    content_hash: file === undefined || file.deleted ? null : file.content_hash,
  });
}

/** The files an outside write touches: paths, and folders for a directory move. */
export interface Touched {
  paths: Set<string>;
  prefixes: string[];
}

/** The sessions on files that `touched` covers. */
export function sessionsTouched(ctx: LiveContext, touched: Touched): SessionRow[] {
  return allSessions(ctx.storage.sql).filter(
    (session) => touched.paths.has(session.path) || touched.prefixes.some((prefix) => session.path.startsWith(prefix)),
  );
}

/**
 * Saves and ends `sessions` before an outside write. Returns the files
 * whose session ended (to start a new one after the write), and the error
 * to refuse the write with when a session could not be saved: the write
 * must neither overwrite the session's text nor be overwritten by it.
 */
export function endBeforeOutsideWrite(ctx: LiveContext, sessions: SessionRow[]): { ended: string[]; refusal: OpError | null } {
  const ended: string[] = [];
  for (const session of sessions) {
    if (!saveSession(ctx, session)) {
      const refusal = new OpError({
        status: "conflict",
        scope: "live_session",
        path: session.path,
        message: `${session.path} is being co-edited live and its latest text cannot be saved yet; try again later`,
      });
      return { ended, refusal };
    }
    endSession(ctx, session, "outside_write");
    ended.push(session.path);
  }
  return { ended, refusal: null };
}

/**
 * After a restart: editors whose socket is gone are dropped, and every
 * session left with fewer than two editors is saved (its acknowledged
 * updates are all stored) and ended. Sessions whose editors are still
 * connected (the object woke from hibernation) go on, their document
 * rebuilt from storage on first use.
 */
export function recoverSessions(ctx: LiveContext, liveConnIds: Set<string>): void {
  removeEditorsExcept(ctx.storage.sql, liveConnIds);
  for (const session of allSessions(ctx.storage.sql)) {
    settle(ctx, session.path);
  }
}

function send(ctx: LiveContext, connIds: string[], frame: LiveFrame): void {
  if (connIds.length > 0) {
    ctx.outbox.push({ type: "frame", connIds, frame });
  }
}

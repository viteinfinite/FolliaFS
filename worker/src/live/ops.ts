// The live co-editing operations on the socket (spec "Live co-editing
// (Yjs)"):
//
// - `live_open { path }`: this socket is editing `path`. The reply says
//   whether the file can ever go live (`live: false` for `.follia/` and
//   files with a JSON Schema: their editors stay in plain mode) and, while
//   two or more editors have it open, the session to join. Opening it as
//   the second editor starts the session (the server seeds it); the first
//   editor gets `live_start`.
// - `live_close { path }`: this socket stopped editing `path`. With one
//   editor left, the session saves and ends (`live_end`).
// - `live_update { path, session_id, update }`: one Yjs update (base64),
//   checked, merged and stored before the reply, then sent to the other
//   editors. A session id that is not the file's current session is
//   `stale_session`: the editor reloads, its old updates are never applied
//   to another session.
//
// Only tokens with write access to the path edit live: a read-only token
// is refused (`forbidden`) and keeps reading the saved versions in plain
// mode. Every frame is validated; sizes are capped (src/live/settings.ts).

import { ydocApply } from "../core";
import { budgetFullError, budgetIsFull } from "../history/budget";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, forbidden, invalid, OpError, tooLarge } from "../protocol";
import { normalizedPath } from "../ops/args";
import { requireWriteAccess } from "../ops/commit";
import { fromBase64, type SessionView } from "./frames";
import { type LiveContext, liveAllowed, sessionView, settle } from "./sessions";
import {
  MAX_EDITORS_PER_PATH,
  MAX_OPEN_PER_CONNECTION,
  MAX_PENDING_UPDATES,
  MAX_STATE_BYTES,
  MAX_TEXT_BYTES,
  MAX_UPDATE_BYTES,
} from "./settings";
import { addEditor, appendUpdate, compact, editorsOf, isEditor, openCount, removeEditor, sessionOf } from "./store";

/** The socket making the request. */
export interface Editor {
  caller: AuthenticatedCaller;
  connId: string;
}

export interface LiveOpenResult {
  path: string;
  /** False when the file never gets a live session (`.follia/`, or a JSON Schema covers it). */
  live: boolean;
  /** Sockets editing the file, this one included (0 when `live` is false). */
  editors: number;
  /** The session to join; null while this is the only editor. */
  session: SessionView | null;
}

export interface LiveCloseResult {
  path: string;
  closed: boolean;
}

export interface LiveUpdateResult {
  path: string;
  session_id: string;
}

/** Longest session id accepted (ours are UUIDs). */
const MAX_SESSION_ID_LENGTH = 64;

export function liveOpen(ctx: LiveContext, editor: Editor, args: Record<string, unknown>): LiveOpenResult {
  const path = requireEditablePath(editor.caller, args.path);
  const file = ctx.store.getFile(path);
  if (file === undefined || file.deleted) {
    throw new OpError({ status: "not_found", path });
  }
  if (!liveAllowed(ctx.store, path)) {
    return { path, live: false, editors: 0, session: null };
  }
  const sql = ctx.storage.sql;
  if (!isEditor(sql, path, editor.connId)) {
    if (openCount(sql, editor.connId) >= MAX_OPEN_PER_CONNECTION) {
      throw tooLarge(`a connection can edit at most ${MAX_OPEN_PER_CONNECTION} files at once`);
    }
    if (editorsOf(sql, path).length >= MAX_EDITORS_PER_PATH) {
      throw tooLarge(`${path} already has ${MAX_EDITORS_PER_PATH} editors`);
    }
    addEditor(sql, path, editor.connId, editor.caller.identity, ctx.now);
  }
  settle(ctx, path, editor.connId);
  const session = sessionOf(sql, path);
  return {
    path,
    live: true,
    editors: editorsOf(sql, path).length,
    session: session === undefined ? null : sessionView(ctx, session),
  };
}

export function liveClose(ctx: LiveContext, editor: Editor, args: Record<string, unknown>): LiveCloseResult {
  const path = parsePath(args.path);
  const closed = removeEditor(ctx.storage.sql, path, editor.connId);
  if (closed) {
    settle(ctx, path);
  }
  return { path, closed };
}

/** Forgets a closed socket's files; their sessions settle (src/namespace-do.ts). */
export function closeEditorConnection(ctx: LiveContext, paths: string[]): void {
  for (const path of paths) {
    settle(ctx, path);
  }
}

export function liveUpdate(ctx: LiveContext, editor: Editor, args: Record<string, unknown>): LiveUpdateResult {
  const path = requireEditablePath(editor.caller, args.path);
  const sessionId = parseSessionId(args.session_id);
  const update = parseUpdate(args.update);
  const sql = ctx.storage.sql;

  const session = sessionOf(sql, path);
  if (session === undefined || session.session_id !== sessionId || !isEditor(sql, path, editor.connId)) {
    throw new OpError({
      status: "stale_session",
      message: `session ${sessionId} is not ${path}'s current session for this socket: reload the file and open it again`,
      path,
      session_id: session?.session_id ?? null,
    });
  }
  if (budgetIsFull(sql)) {
    throw budgetFullError(sql);
  }

  const applied = applyUpdate(ctx.docs.get(sessionId), update);
  if (applied.textBytes > MAX_TEXT_BYTES) {
    throw tooLarge(`this update would make ${path} ${applied.textBytes} bytes; files are limited to ${MAX_TEXT_BYTES}`);
  }
  if (applied.state.length > MAX_STATE_BYTES) {
    throw tooLarge(`this session's document would grow beyond ${MAX_STATE_BYTES} bytes; reopen the file`);
  }
  ctx.storage.transactionSync(() => {
    const stored = appendUpdate(sql, session, update, editor.caller.identity, ctx.now);
    if (stored > MAX_PENDING_UPDATES) {
      compact(sql, sessionId, applied.state);
    }
  });
  ctx.docs.set(sessionId, applied.state);

  const others = editorsOf(sql, path).filter((connId) => connId !== editor.connId);
  if (others.length > 0) {
    const frame = { op: "live_update", path, session_id: sessionId, update: args.update };
    ctx.outbox.push({ type: "frame", connIds: others, frame });
  }
  return { path, session_id: sessionId };
}

/** The merged document with `update` applied; `invalid` when the update is not a Yjs update. */
function applyUpdate(state: Uint8Array, update: Uint8Array): { state: Uint8Array; textBytes: number } {
  try {
    return ydocApply(state, [update]);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      throw error;
    }
    throw invalid("`update` is not a valid Yjs update (format v1)");
  }
}

/** A path the caller may edit: write access, inside its globs, `.follia/` for admins only. */
function requireEditablePath(caller: AuthenticatedCaller, raw: unknown): string {
  requireWriteAccess(caller);
  const path = parsePath(raw);
  PathScope.of(caller).require(path);
  if ((path === ".follia" || path.startsWith(".follia/")) && !caller.admin) {
    throw forbidden(`${path} is under .follia/, which only admins can change`);
  }
  return path;
}

function parsePath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw invalid("needs `path`: the file being edited");
  }
  return normalizedPath(raw);
}

function parseSessionId(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_SESSION_ID_LENGTH) {
    throw invalid("needs `session_id`: the session the update was made in");
  }
  return raw;
}

function parseUpdate(raw: unknown): Uint8Array {
  if (typeof raw !== "string" || raw.length === 0) {
    throw invalid("needs `update`: a Yjs update (format v1), base64");
  }
  // Base64 takes 4 characters per 3 bytes.
  if (raw.length > Math.ceil(MAX_UPDATE_BYTES / 3) * 4) {
    throw tooLarge(`updates are limited to ${MAX_UPDATE_BYTES} bytes`);
  }
  try {
    return fromBase64(raw);
  } catch {
    throw invalid("`update` is not base64");
  }
}

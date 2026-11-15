// Version-checked autosave in plain mode (spec "Live co-editing", point 1),
// as a pure state machine: the editor feeds it edits, save outcomes and
// remote versions; it says when to save and what to send. Times are ms
// from any clock (Date.now() in the app, plain numbers in tests).
//
// Rules:
// - A save sends the whole text with `expect` = the base version: the
//   version the text was based on. Never `"any"`.
// - Save after IDLE_MS without typing, and at least every MAX_INTERVAL_MS
//   while typing goes on.
// - One save at a time. A save whose reply was lost (the connection
//   dropped) is sent again with the same idempotency key and the same
//   payload before anything newer, so the server either applies it once
//   or returns its first result: a lost reply never turns into a conflict
//   with ourselves.
// - A save refused as written (schema errors, too large, forbidden) is not
//   retried until the text changes.
// - After a conflict, or another writer's commit while there are unsaved
//   changes, saving halts until the user resolves it (`rebased`).

/** What the editor's text is based on: the file as last read or saved. */
export interface Base {
  /** The file's version (for a deleted file, its tombstone's version). */
  version: number;
  /** False when the file is deleted: a save then recreates it (`expect: "absent"`). */
  exists: boolean;
  content: string;
  /** The server's content hash; null for a deleted file. */
  hash: string | null;
  /** The epoch the version belongs to. */
  epoch: number;
}

/** One save as sent: resent unchanged (same key) after a lost reply. */
export interface SaveAttempt {
  key: string;
  expect: number | "absent";
  epoch: number;
  content: string;
}

export interface AutosaveState {
  base: Base;
  /** The editor's current text. */
  text: string;
  /** When the user last typed; null when nothing was typed since the base. */
  lastEditAt: number | null;
  /** When the text first differed from the base since the last save. */
  dirtySince: number | null;
  /** The save waiting for its reply. */
  inFlight: SaveAttempt | null;
  /** A save whose reply was lost: resent at `retryAt`. */
  unanswered: SaveAttempt | null;
  retryAt: number | null;
  /** Lost replies in a row, for the retry delay. */
  retries: number;
  /** Content the server refused as written: not sent again. */
  refused: string | null;
  /** True while another writer's change must be resolved first: no saves. */
  halted: boolean;
}

/** Save after this long without typing. */
export const IDLE_MS = 1500;
/** While typing goes on, save at least this often. */
export const MAX_INTERVAL_MS = 5000;
/** Retry delays after a lost reply: 1 s, doubling, at most 15 s. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 15_000;

export function initialState(base: Base): AutosaveState {
  return {
    base,
    text: base.content,
    lastEditAt: null,
    dirtySince: null,
    inFlight: null,
    unanswered: null,
    retryAt: null,
    retries: 0,
    refused: null,
    halted: false,
  };
}

/** True when the editor holds changes the server does not have (as far as we know). */
export function isDirty(state: AutosaveState): boolean {
  return state.text !== state.base.content || !state.base.exists;
}

/** The user changed the text. */
export function edited(state: AutosaveState, text: string, now: number): AutosaveState {
  const next = { ...state, text, lastEditAt: now };
  next.dirtySince = isDirty(next) ? (state.dirtySince ?? now) : null;
  return next;
}

/** When the next save should start (may be in the past: now); null when none is due. */
export function nextSaveAt(state: AutosaveState): number | null {
  if (state.halted || state.inFlight !== null) {
    return null;
  }
  if (state.unanswered !== null) {
    return state.retryAt;
  }
  if (!isDirty(state) || state.text === state.refused) {
    return null;
  }
  const idle = (state.lastEditAt ?? 0) + IDLE_MS;
  const interval = (state.dirtySince ?? 0) + MAX_INTERVAL_MS;
  return Math.min(idle, interval);
}

/**
 * Starts a save: the unanswered one if any (same key, same payload),
 * otherwise the current text on the current base with a new key.
 */
export function beginSave(state: AutosaveState, newKey: () => string): { state: AutosaveState; attempt: SaveAttempt } {
  const attempt = state.unanswered ?? {
    key: newKey(),
    expect: state.base.exists ? state.base.version : "absent",
    epoch: state.base.epoch,
    content: state.text,
  };
  return { state: { ...state, inFlight: attempt, unanswered: null, retryAt: null }, attempt };
}

/** The save landed: its content at `version` is the new base. */
export function saveSucceeded(
  state: AutosaveState,
  attempt: SaveAttempt,
  version: number,
  hash: string,
  now: number,
): AutosaveState {
  const base: Base = { version, exists: true, content: attempt.content, hash, epoch: attempt.epoch };
  const next: AutosaveState = { ...state, base, inFlight: null, retries: 0, refused: null };
  // Typing during the save: the next save is due within the usual interval.
  next.dirtySince = isDirty(next) ? now : null;
  return next;
}

/** The reply was lost with the connection: resend the same attempt later. */
export function saveLost(state: AutosaveState, attempt: SaveAttempt, now: number): AutosaveState {
  const retries = state.retries + 1;
  const delay = Math.min(RETRY_FIRST_MS * 2 ** (retries - 1), RETRY_MAX_MS);
  return { ...state, inFlight: null, unanswered: attempt, retryAt: now + delay, retries };
}

/** The server refused this content as written: wait for the text to change. */
export function saveRefused(state: AutosaveState, attempt: SaveAttempt): AutosaveState {
  // The interval restarts at the next keystroke: the user is fixing it.
  return { ...state, inFlight: null, refused: attempt.content, retries: 0, dirtySince: null };
}

/** The save conflicted (or the epoch changed): stop until the user resolves it. */
export function saveConflicted(state: AutosaveState): AutosaveState {
  return { ...state, inFlight: null, unanswered: null, retryAt: null, retries: 0, halted: true };
}

/** Stops saving until `rebased` (another writer's change while dirty, a resync). */
export function halt(state: AutosaveState): AutosaveState {
  return { ...state, halted: true };
}

/** What to do about a commit by someone else that left the file at `version`. */
export type RemoteDecision =
  /** Not newer than the base: our own save, or already loaded. */
  | "ignore"
  /** A save is unresolved; it may be this very commit. Decide once it is. */
  | "wait"
  /** No unsaved changes: load the new content in place. */
  | "reload"
  /** Unsaved changes on an older base: show the conflict view. */
  | "conflict";

export function remoteVersion(state: AutosaveState, version: number): RemoteDecision {
  if (version <= state.base.version) {
    return "ignore";
  }
  if (state.inFlight !== null || state.unanswered !== null) {
    return "wait";
  }
  return isDirty(state) ? "conflict" : "reload";
}

/**
 * The state on a new base: a reload, or the outcome of a conflict. With
 * `saveNow`, the text (kept or merged) is saved right away against the new
 * base. Saving resumes. Call it only with no save unresolved (`remoteVersion`
 * answers "wait" until then), so no save is ever resent on another base.
 */
export function rebased(base: Base, text: string, now: number, saveNow = false): AutosaveState {
  const next: AutosaveState = { ...initialState(base), text };
  if (isDirty(next)) {
    next.dirtySince = now;
    next.lastEditAt = saveNow ? now - IDLE_MS : now;
  }
  return next;
}

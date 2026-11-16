// The handoff between plain mode and a live session (spec "Live
// co-editing", points 2 and 8), as pure decisions the editor applies.
//
// Joining (a session is offered: `live_start`, or a `live_open` reply):
// - a plain save is still unresolved: wait for it (it may end this very
//   session, as an outside write; a new one is then offered);
// - nothing unsaved: join, the text becomes the session's;
// - unsaved text based on exactly the session's document: join and send
//   the difference as an update;
// - otherwise (unsaved text on an older version, or a conflict already on
//   screen): show the conflict view against the session's text first; the
//   resolution joins the session from that same document, so other
//   editors' typing meanwhile is merged, not overwritten.
//
// Leaving (`live_end`, or a session found stale): plain mode continues on
// the version the session saved, with the text the server confirmed as
// its base; anything typed beyond it is unsaved, saved (or conflicted)
// by plain autosave like any edit.

import { type AutosaveState, type Base, isDirty } from "./autosave";

export type JoinDecision = "wait" | "join" | "join_with_changes" | "conflict";

/** A session on offer, its text decoded. */
export interface OfferedSession {
  base_version: number;
  text: string;
}

export function joinDecision(state: AutosaveState, conflictOpen: boolean, session: OfferedSession): JoinDecision {
  if (state.inFlight !== null || state.unanswered !== null) {
    return "wait";
  }
  if (conflictOpen) {
    return "conflict";
  }
  if (!isDirty(state)) {
    return "join";
  }
  const sameDocument = state.base.exists && state.base.version === session.base_version && state.base.content === session.text;
  return sameDocument ? "join_with_changes" : "conflict";
}

/**
 * The plain-mode base after a session: its last saved version, holding the
 * text the server confirmed. `deleted` when the file is gone (an outside
 * delete ended the session); `hash` may be unknown (null) for a live file.
 */
export function baseAfterSession(version: number, confirmedText: string, deleted: boolean, hash: string | null, epoch: number): Base {
  return { version, exists: !deleted, content: deleted ? "" : confirmedText, hash: deleted ? null : hash, epoch };
}

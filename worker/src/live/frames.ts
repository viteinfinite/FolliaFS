// The frames live co-editors receive (spec "Live co-editing (Yjs)"), and
// the base64 encoding of Yjs bytes in JSON frames.
//
// - `live_start`: a session began on a file this socket edits (the second
//   editor arrived, or the previous session ended for an outside write).
//   `state` is the whole document; `base_version` the file version it was
//   seeded from.
// - `live_update`: another editor's update, as it was received.
// - `live_saved`: the session was saved as a new file version.
// - `live_save_failed`: a save was refused (schema rules added since, the
//   history budget is full); the session keeps the text and retries.
// - `live_end`: the session ended; editors go back to plain mode on
//   `version` (the session's final save). `reason` is "alone" (one editor
//   left), "deleted", "moved" or "reverted" (a commit, announced right
//   after this frame, deleted, moved or reverted the file), or
//   "outside_write" (an outside write left a document too large to keep).
// - Outside writes that keep the session reach editors as a `live_update`
//   (a minimal diff, made by the server), then `live_saved` naming the
//   writer: the write itself is the session's new saved version.

import type { ErrorBody } from "../protocol";

/** What an editor needs to join a session. */
export interface SessionView {
  session_id: string;
  base_version: number;
  /** The session's document (a Yjs v1 update), base64. */
  state: string;
}

export type LiveEndReason = "alone" | "deleted" | "moved" | "reverted" | "outside_write";

export type LiveFrame =
  | ({ op: "live_start"; path: string } & SessionView)
  | { op: "live_update"; path: string; session_id: string; update: string }
  | {
      op: "live_saved";
      path: string;
      session_id: string;
      seq: number;
      version: number;
      content_hash: string;
      author: string;
      co_authors: string[];
    }
  | { op: "live_save_failed"; path: string; session_id: string; error: ErrorBody }
  | {
      op: "live_end";
      path: string;
      session_id: string;
      reason: LiveEndReason;
      /** The file's version once the session's text was saved. */
      version: number;
      /** Null when the file is no longer live. */
      content_hash: string | null;
    };

/** Base64 of bytes, built in chunks so large documents do not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** The bytes of a base64 string; throws on anything that is not base64. */
export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

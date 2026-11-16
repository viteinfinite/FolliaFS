// One live session's document in the browser (spec "Live co-editing"):
// a Yjs document bound to the editor's text, the updates waiting to be
// sent, and a copy of what the server is known to hold.
//
// - Local edits (`setLocalText`) become Yjs updates, merged and sent at
//   most every ~250 ms by the editor: one in flight at a time
//   (`takeOutgoing`, then `acknowledged` or `unacknowledged`).
// - `confirmed` is a second document holding only what the server has
//   stored: the session's state when joined, every relayed update, and our
//   own updates once acknowledged. When the session ends, its text is
//   exactly the version the server saved, so the editor knows whether it
//   holds anything more (unacknowledged typing) without asking.
// - Rejoining the same session after a reconnect merges the server's
//   document and sends what it lacks (`resync`). Another session is never
//   merged into: the editor reloads instead (src/file-editor.ts).

import * as Y from "yjs";

import { type Delta, textDiff } from "./text-binding";

/** The text type's name, the same on the server (crates/follia-ydoc). */
export const TEXT_NAME = "content";

/** Marks transactions made from the textarea, so their updates are sent. */
const LOCAL_ORIGIN = "follia-local";

export interface SessionStart {
  session_id: string;
  base_version: number;
  /** The session's document as a Yjs v1 update. */
  state: Uint8Array;
}

export class LiveDoc {
  readonly sessionId: string;
  /** The file version the session last saved (or was seeded from). */
  savedVersion: number;
  private readonly doc = new Y.Doc();
  private confirmed = new Y.Doc();
  private pending: Uint8Array[] = [];
  private inFlight: Uint8Array | null = null;

  constructor(session: SessionStart) {
    this.sessionId = session.session_id;
    this.savedVersion = session.base_version;
    Y.applyUpdate(this.doc, session.state);
    Y.applyUpdate(this.confirmed, session.state);
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === LOCAL_ORIGIN) {
        this.pending.push(update);
      }
    });
  }

  text(): string {
    return this.doc.getText(TEXT_NAME).toString();
  }

  /** The text the server has stored: the session's last save plus every acknowledged update. */
  confirmedText(): string {
    return this.confirmed.getText(TEXT_NAME).toString();
  }

  /** True while some local edit is not stored on the server yet. */
  hasUnconfirmed(): boolean {
    return this.pending.length > 0 || this.inFlight !== null;
  }

  /** The textarea now holds `text`: record the difference as a local edit. */
  setLocalText(text: string): void {
    const change = textDiff(this.text(), text);
    if (change === null) {
      return;
    }
    const content = this.doc.getText(TEXT_NAME);
    this.doc.transact(() => {
      if (change.remove > 0) {
        content.delete(change.index, change.remove);
      }
      if (change.insert !== "") {
        content.insert(change.index, change.insert);
      }
    }, LOCAL_ORIGIN);
  }

  /** Another editor's update; returns how it changed the text, for the cursor. */
  applyRemote(update: Uint8Array): Delta {
    Y.applyUpdate(this.confirmed, update);
    return this.applyObserved(update);
  }

  /** The local edits to send now, merged into one update; null when none or one is in flight. */
  takeOutgoing(): Uint8Array | null {
    if (this.inFlight !== null || this.pending.length === 0) {
      return null;
    }
    this.inFlight = this.pending.length === 1 ? this.pending[0] : Y.mergeUpdates(this.pending);
    this.pending = [];
    return this.inFlight;
  }

  /** The server stored the update in flight. */
  acknowledged(): void {
    if (this.inFlight !== null) {
      Y.applyUpdate(this.confirmed, this.inFlight);
      this.inFlight = null;
    }
  }

  /** The update in flight got no answer (connection lost): send it again first. */
  unacknowledged(): void {
    if (this.inFlight !== null) {
      this.pending.unshift(this.inFlight);
      this.inFlight = null;
    }
  }

  /**
   * Back in the same session after a reconnect: the server's document is
   * merged in (it may hold other editors' updates we missed), and what the
   * server lacks becomes the next update to send. Returns how the text changed.
   */
  resync(serverState: Uint8Array): Delta {
    this.confirmed = new Y.Doc();
    Y.applyUpdate(this.confirmed, serverState);
    const delta = this.applyObserved(serverState);
    const missing = Y.encodeStateAsUpdate(this.doc, Y.encodeStateVectorFromUpdate(serverState));
    this.inFlight = null;
    this.pending = [missing];
    return delta;
  }

  /** Applies a remote update to the document and reports the text's delta. */
  private applyObserved(update: Uint8Array): Delta {
    let delta: Delta = [];
    const content = this.doc.getText(TEXT_NAME);
    const observer = (event: Y.YTextEvent) => {
      delta = [...delta, ...(event.delta as Delta)];
    };
    content.observe(observer);
    try {
      Y.applyUpdate(this.doc, update);
    } finally {
      content.unobserve(observer);
    }
    return delta;
  }
}

/** The text of a session document (a Yjs v1 update). */
export function textOfState(state: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc.getText(TEXT_NAME).toString();
}

/** Base64 of bytes, as Yjs updates travel in JSON frames. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

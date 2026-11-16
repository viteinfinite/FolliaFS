// The merged document of each live session, kept in memory while the
// object is awake: applying an update needs the whole document, and
// rebuilding it from SQLite for every update would cost a decode of every
// stored update. After a restart or hibernation the cache is empty and a
// session's document is rebuilt once from its stored state and updates.
//
// Callers set a session's document only after the rows holding it were
// written, so the cache never runs ahead of storage.

import { ydocApply } from "../core";
import { storedDocument } from "./store";

export class LiveDocs {
  private readonly merged = new Map<string, Uint8Array>();

  constructor(private readonly sql: SqlStorage) {}

  /** The session's current document: its stored state with every stored update applied. */
  get(sessionId: string): Uint8Array {
    const cached = this.merged.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const stored = storedDocument(this.sql, sessionId);
    const state = stored.updates.length === 0 ? stored.state : ydocApply(stored.state, stored.updates).state;
    this.merged.set(sessionId, state);
    return state;
  }

  set(sessionId: string, state: Uint8Array): void {
    this.merged.set(sessionId, state);
  }

  forget(sessionId: string): void {
    this.merged.delete(sessionId);
  }

  /** Forgets every document (an epoch change cleared the tables). */
  clear(): void {
    this.merged.clear();
  }
}

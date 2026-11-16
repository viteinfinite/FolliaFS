// One open file in plain mode (spec "Live co-editing", point 1): a text
// editor with version-checked autosave (src/logic/autosave.ts), live
// updates from the namespace subscription, the conflict view and the
// file's history.
//
// Another writer's commit to this file:
// - with no unsaved changes, the new content and version are loaded in
//   place, keeping the cursor where it was (src/logic/cursor.ts);
// - with unsaved changes, the conflict view opens at once and saving stops
//   until the user resolves it. At once rather than at the next save: the
//   user learns before typing more over a version that is already gone,
//   and a save could only fail anyway.
// - while a save is waiting for its reply (or must be resent after a lost
//   reply), the decision waits for it: that commit may be our own.
//
// Live mode (spec "Live co-editing", points 2-8): a writable editor
// registers with `live_open`. When a second editor opens the file, the
// server starts a session and this editor joins it (src/logic/handoff.ts
// decides how); the textarea is then bound to a Yjs document
// (src/logic/live-doc.ts), edits go out as updates every ~250 ms and the
// server saves every 15 s. An agent's write that lands meanwhile arrives
// as a server-made update (`live_update`, then `live_saved` naming the
// writer), merged like another editor's typing: the cursor and unsent
// typing are kept. When the session ends (`live_end`: one editor left, or
// the file was deleted, moved or reverted), or turns out to be stale, the
// editor returns to plain mode on the version the session saved, keeping
// anything not yet stored as unsaved text; the commit that ended it then
// arrives as a normal change.

import { button, el, replaceChildren } from "./dom";
import {
  type AutosaveState,
  type Base,
  beginSave,
  edited,
  halt,
  initialState,
  isDirty,
  nextSaveAt,
  rebased,
  remoteVersion,
  type SaveAttempt,
  saveConflicted,
  saveLost,
  saveRefused,
  saveSucceeded,
} from "./logic/autosave";
import { baseOf, type ChangeAuthor, mergeAuthors, resolve, type Resolution, type Theirs } from "./logic/conflict";
import { mapOffset } from "./logic/cursor";
import { describeError, type ShownError } from "./logic/errors";
import { baseAfterSession, joinDecision } from "./logic/handoff";
import { fromBase64, LiveDoc, textOfState, toBase64 } from "./logic/live-doc";
import { type Delta, mapThroughDelta } from "./logic/text-binding";
import { canWrite, type Whoami } from "./logic/scopes";
import {
  type Change,
  ClientClosedError,
  ConflictError,
  EpochChangedError,
  type FolliaClient,
  FolliaError,
  type LeaseEvent,
  type LiveFrame,
  type LiveSession,
  StaleSessionError,
  TransportError,
} from "./follia";
import { ConflictPanel } from "./views/conflict-panel";
import { HistoryPanel } from "./views/history-panel";

export interface FileEditorContext {
  client: FolliaClient;
  whoami: Whoami;
  /** The file is gone from the editor (deleted, or the user took a deletion). */
  onClosed(path: string, message: string): void;
  /** A file was created or deleted here: the tree should be listed again. */
  onTreeChanged(): void;
}

/** The current file on the server, with its lease. */
interface ServerFile extends Theirs {
  lease: { holder: string; expires_at: number } | null;
}

/** A live session on offer, not joined yet (a save is unresolved, or the conflict view is open). */
interface Offer {
  session: LiveSession;
  state: Uint8Array;
  text: string;
  /** Other editors' updates relayed meanwhile, applied once joined. */
  updates: Uint8Array[];
}

/** How often local edits are sent while co-editing (spec: ~250 ms). */
const LIVE_SEND_MS = 250;

export class FileEditor {
  readonly element: HTMLElement;
  private state: AutosaveState;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private online = true;
  private readonly writable: boolean;

  /** A newer version seen on the change stream; handled once no save is unresolved. */
  private remotePending: { version: number } | null = null;
  /** Who changed the file since the base, from change frames and conflicts. */
  private authors: ChangeAuthor[] = [];
  /** Non-null while the conflict view is open. */
  private theirs: Theirs | null = null;
  private lease: { holder: string; expires_at: number } | null;
  private error: ShownError | null = null;

  /** The live session this editor is in; null in plain mode. */
  private live: LiveDoc | null = null;
  /** A session offered but not joined yet. */
  private offer: Offer | null = null;
  /** Who made the session's last saved version (a typist, or an agent whose write merged in). */
  private liveSavedBy: string | null = null;
  /** True once `live_open` registered this editor (a file with a schema never is). */
  private liveRegistered = false;
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private sending = false;

  private readonly textarea: HTMLTextAreaElement;
  private readonly statusLine = el("span", { className: "status", attrs: { role: "status" } });
  private readonly versionLabel = el("span", { className: "version" });
  private readonly banners = el("div", { className: "banners" });
  private readonly conflictPanel: ConflictPanel;
  private readonly history: HistoryPanel;
  private readonly editorArea: HTMLElement;

  private constructor(
    readonly path: string,
    file: ServerFile & { content: string },
    private readonly context: FileEditorContext,
  ) {
    this.state = initialState(baseOf(file));
    this.lease = file.lease;
    this.writable = canWrite(context.whoami, path);

    this.textarea = el("textarea", {
      className: "editor",
      attrs: { spellcheck: "false", "aria-label": `Content of ${path}` },
      on: { input: () => this.onInput() },
    });
    this.textarea.value = file.content;
    this.textarea.readOnly = !this.writable;

    this.conflictPanel = new ConflictPanel({ resolve: (resolution, theirs) => this.resolveConflict(resolution, theirs) });
    this.history = new HistoryPanel({
      client: context.client,
      path,
      revertBlocked: () => this.revertBlocked(),
      epoch: () => this.state.base.epoch,
    });

    this.editorArea = el("div", { className: "editor-area" }, [this.textarea]);
    this.element = el("div", { className: "file-editor" }, [
      el("header", { className: "file-header" }, [
        el("h2", { className: "path", text: path }),
        this.versionLabel,
        this.statusLine,
        el("span", { className: "spacer" }),
        this.writable ? button("Delete", () => void this.deleteFile(), "danger") : null,
      ]),
      this.banners,
      this.editorArea,
      this.history.element,
    ]);
    this.render();
    void this.history.reload();
  }

  /** Reads the file and opens it; null with the reason when it cannot be read. */
  static async open(path: string, context: FileEditorContext): Promise<FileEditor | { error: ShownError }> {
    try {
      const file = await readServerFile(context.client, path);
      if (file.content === null) {
        return { error: { title: "Not found", lines: [`${path} does not exist (deleted?).`], transient: false } };
      }
      const editor = new FileEditor(path, { ...file, content: file.content }, context);
      void editor.openLive();
      return editor;
    } catch (error) {
      return { error: describeError(error) };
    }
  }

  // -- state for the rest of the app -------------------------------------------

  /** True when leaving would lose text the server does not have. */
  get hasUnsavedChanges(): boolean {
    if (this.live !== null) {
      // Updates the server stored are durable: it saves them.
      return this.live.hasUnconfirmed();
    }
    return isDirty(this.state) || this.state.inFlight !== null || this.state.unanswered !== null;
  }

  /** Saves what is pending now instead of waiting for the pause; true when nothing is left unsaved. */
  async flush(): Promise<boolean> {
    if (this.live !== null) {
      await this.sendLive();
    } else if (this.state.inFlight === null && this.state.unanswered === null && isDirty(this.state) && !this.state.halted) {
      await this.save();
    }
    return !this.hasUnsavedChanges;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.sendTimer);
    if (this.liveRegistered) {
      this.liveRegistered = false;
      this.context.client.liveClose(this.path).catch(() => {
        // Gone with the connection already: the server forgot this editor.
      });
    }
  }

  // -- events from the app ---------------------------------------------------------

  /** A commit on the namespace subscription. */
  onChange(change: Change): void {
    const file = change.files.find((entry) => entry.path === this.path);
    if (file === undefined) {
      // A huge commit lists only part of its files: check this one directly.
      if (change.files_truncated === true) {
        void this.checkServer();
      }
      return;
    }
    void this.history.reload();
    if (this.live !== null) {
      // The session's saves and outside writes that merged into it arrive
      // as live frames; a delete, move or revert ends the session first
      // (`live_end`), so its change is handled in plain mode.
      return;
    }
    if (file.version > this.state.base.version) {
      this.authors = mergeAuthors(this.authors, [{ seq: change.seq, author: change.author, kind: change.kind }]);
    }
    this.remoteSeen(file.version);
  }

  onLease(event: LeaseEvent): void {
    if (event.path !== this.path) {
      return;
    }
    this.lease = event.op === "lease" ? { holder: event.holder, expires_at: event.expires_at } : null;
    this.render();
  }

  /**
   * The subscription could not replay what it missed (history pruned, the
   * namespace restored): compare with the server again.
   */
  onResync(): void {
    void this.checkServer();
    void this.history.reload();
  }

  onConnectionChange(online: boolean): void {
    this.online = online;
    this.render();
    if (online && this.liveRegistered) {
      // The server forgot this editor with the old connection.
      void this.reopenLive();
    }
  }

  // -- typing and saving -------------------------------------------------------------

  private onInput(): void {
    if (this.live !== null) {
      this.live.setLocalText(this.textarea.value);
      this.scheduleSend();
      this.render();
      return;
    }
    this.state = edited(this.state, this.textarea.value, Date.now());
    if (this.error !== null && this.state.text !== this.state.refused) {
      this.error = null;
    }
    this.render();
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    // While live, the server saves: a plain save would be an outside write.
    if (this.closed || !this.writable || this.live !== null) {
      return;
    }
    const at = nextSaveAt(this.state);
    if (at !== null) {
      this.timer = setTimeout(() => void this.save(), Math.max(0, at - Date.now()));
    }
  }

  private async save(): Promise<void> {
    if (this.closed || this.live !== null || this.state.inFlight !== null || this.state.halted) {
      return;
    }
    const started = beginSave(this.state, () => crypto.randomUUID());
    this.state = started.state;
    const attempt = started.attempt;
    this.render();
    try {
      const result = await this.context.client.commit({
        ops: [{ op: "write", path: this.path, content: attempt.content, expect: attempt.expect }],
        message: "Edit in the UI",
        idempotency_key: attempt.key,
        epoch: attempt.epoch,
      });
      const file = result.files.find((entry) => entry.path === this.path);
      if (file === undefined || file.content_hash === null) {
        throw new Error("the commit result does not list the saved file");
      }
      this.state = saveSucceeded(this.state, attempt, file.version, file.content_hash, Date.now());
      this.authors = this.authors.filter((author) => author.seq > result.seq);
      this.error = null;
    } catch (error) {
      await this.saveFailed(attempt, error);
    }
    if (this.closed) {
      return;
    }
    await this.handlePendingRemote();
    this.considerOffer();
    this.render();
    this.schedule();
  }

  private async saveFailed(attempt: SaveAttempt, error: unknown): Promise<void> {
    if (error instanceof TransportError) {
      this.state = saveLost(this.state, attempt, Date.now());
      this.error = describeError(error);
    } else if (error instanceof ConflictError) {
      this.state = saveConflicted(this.state);
      this.authors = mergeAuthors(this.authors, conflictAuthors(error.body.commits));
      this.error = null;
      await this.checkServer();
    } else if (error instanceof EpochChangedError) {
      this.state = saveConflicted(this.state);
      this.error = describeError(error);
      await this.checkServer();
    } else if (error instanceof ClientClosedError) {
      this.closed = true;
    } else {
      // invalid (schema errors), too_large, forbidden: shown, not retried as is.
      this.state = saveRefused(this.state, attempt);
      this.error = describeError(error);
    }
  }

  // -- other writers ---------------------------------------------------------------

  /** The change stream says the file is now at `version`. */
  private remoteSeen(version: number): void {
    const decision = remoteVersion(this.state, version);
    if (decision === "ignore") {
      return;
    }
    if (decision === "wait") {
      this.remotePending = { version: Math.max(version, this.remotePending?.version ?? 0) };
      return;
    }
    if (decision === "conflict") {
      // Stop saving before reading theirs: nothing may go out on the old base.
      this.state = halt(this.state);
      clearTimeout(this.timer);
    }
    void this.checkServer();
  }

  /** After a save settled: the version seen meanwhile may be ours, or someone else's. */
  private async handlePendingRemote(): Promise<void> {
    const pending = this.remotePending;
    if (pending === null || this.state.inFlight !== null || this.state.unanswered !== null) {
      return;
    }
    this.remotePending = null;
    this.remoteSeen(pending.version);
  }

  /**
   * Reads the file and reconciles: reload in place when there are no
   * unsaved changes, the conflict view otherwise. After an epoch change a
   * base is kept only if the server's content is the same (by hash).
   */
  private async checkServer(): Promise<void> {
    let file: ServerFile;
    try {
      file = await readServerFile(this.context.client, this.path);
    } catch (error) {
      this.error = describeError(error);
      this.render();
      return;
    }
    if (this.closed || this.live !== null) {
      return;
    }
    this.lease = file.lease;
    const base = this.state.base;
    const sameEpoch = file.epoch === base.epoch;
    if (sameEpoch && file.version <= base.version && this.theirs === null && !this.state.halted) {
      this.render();
      return; // Nothing newer (our own save, or already loaded).
    }
    if (!sameEpoch && file.content !== null && file.hash === base.hash && this.state.inFlight === null) {
      // Restored to the same content: keep editing on the new epoch's version.
      this.state = rebased(baseOf(file), this.state.text, Date.now());
      this.error = null;
      this.render();
      this.schedule();
      return;
    }
    if (this.state.inFlight !== null || this.state.unanswered !== null) {
      this.remotePending = { version: file.version };
      return;
    }
    if (isDirty(this.state) || this.theirs !== null) {
      this.openConflict(file);
    } else {
      this.reload(file);
    }
  }

  /** No unsaved changes: show the server's version in place. */
  private reload(file: ServerFile): void {
    if (file.content === null) {
      this.closeBecauseDeleted();
      return;
    }
    const before = this.textarea.value;
    const selectionStart = this.textarea.selectionStart;
    const selectionEnd = this.textarea.selectionEnd;
    const focused = document.activeElement === this.textarea;
    this.textarea.value = file.content;
    if (focused) {
      this.textarea.setSelectionRange(
        mapOffset(before, file.content, selectionStart),
        mapOffset(before, file.content, selectionEnd),
      );
    }
    this.state = rebased(baseOf(file), file.content, Date.now());
    this.authors = [];
    this.error = null;
    this.render();
  }

  private openConflict(file: ServerFile): void {
    this.state = halt(this.state);
    clearTimeout(this.timer);
    this.theirs = file;
    this.conflictPanel.show(file, this.state.text, this.authors);
    this.render();
  }

  private resolveConflict(resolution: Resolution, theirs: Theirs): void {
    const outcome = resolve(resolution, this.state.text, theirs);
    if (outcome.type === "error") {
      this.conflictPanel.showError(outcome.message);
      return;
    }
    if (this.offer !== null && outcome.type === "continue" && theirs.content === this.offer.text) {
      // The conflict was shown against the session's text: join it with the result.
      this.theirs = null;
      this.authors = [];
      this.error = null;
      this.joinOffer(outcome.text);
      return;
    }
    this.theirs = null;
    this.authors = [];
    this.error = null;
    if (outcome.type === "close") {
      this.closeBecauseDeleted();
      return;
    }
    this.textarea.value = outcome.text;
    this.state = rebased(outcome.base, outcome.text, Date.now(), outcome.saveNow);
    this.render();
    this.schedule();
    this.textarea.focus();
  }

  private closeBecauseDeleted(): void {
    const by = this.authors.length > 0 ? ` by ${this.authors[this.authors.length - 1].author}` : "";
    this.close();
    this.context.onClosed(this.path, `${this.path} was deleted${by}.`);
    this.context.onTreeChanged();
  }

  // -- delete and revert ---------------------------------------------------------------

  private async deleteFile(): Promise<void> {
    const unsaved = this.hasUnsavedChanges ? "\nYour unsaved changes will be lost." : "";
    if (this.theirs !== null || !window.confirm(`Delete ${this.path}?${unsaved}`)) {
      return;
    }
    clearTimeout(this.timer);
    const base = this.state.base;
    // While live, the server saves the session first: unsaved typing makes this conflict.
    const expect = this.live?.savedVersion ?? base.version;
    try {
      await this.context.client.commit({
        ops: [{ op: "delete", path: this.path, expect }],
        message: "Delete in the UI",
        epoch: base.epoch,
      });
      this.close();
      this.context.onClosed(this.path, `Deleted ${this.path}.`);
      this.context.onTreeChanged();
    } catch (error) {
      this.error = describeError(error);
      this.render();
      this.schedule();
    }
  }

  private revertBlocked(): string | null {
    if (!this.writable) {
      return "This token cannot write this file.";
    }
    if (this.theirs !== null) {
      return "Resolve the conflict first.";
    }
    if (this.hasUnsavedChanges) {
      return "Wait until your changes are saved, then revert.";
    }
    return null;
  }

  // -- live mode ---------------------------------------------------------------------

  /** Registers this editor for live co-editing; joins the session if one is running. */
  private async openLive(): Promise<void> {
    if (!this.writable || this.closed) {
      return;
    }
    try {
      const reply = await this.context.client.liveOpen(this.path);
      if (this.closed) {
        return;
      }
      this.liveRegistered = reply.live;
      if (reply.session !== null) {
        this.offerSession(reply.session);
      }
    } catch {
      // Not registered (the file is gone, or the connection dropped: a
      // reconnect opens it again). Plain mode goes on.
    }
  }

  /** A frame about a live session; only this file's matter. */
  onLiveFrame(frame: LiveFrame): void {
    if (frame.path !== this.path || this.closed) {
      return;
    }
    const live = this.live;
    switch (frame.op) {
      case "live_start":
        this.offerSession(frame);
        return;
      case "live_update":
        if (live?.sessionId === frame.session_id) {
          this.showRemote(live.applyRemote(fromBase64(frame.update)));
        } else if (this.offer?.session.session_id === frame.session_id) {
          this.offer.updates.push(fromBase64(frame.update));
        }
        return;
      case "live_saved":
        if (live?.sessionId === frame.session_id) {
          live.savedVersion = frame.version;
          this.liveSavedBy = frame.author;
          this.error = null;
          this.render();
        }
        return;
      case "live_save_failed":
        if (live?.sessionId === frame.session_id) {
          const shown = describeError(new FolliaError(frame.error));
          this.error = { ...shown, title: `Not saved yet: ${shown.title}`, transient: true };
          this.render();
        }
        return;
      case "live_end":
        if (live?.sessionId === frame.session_id) {
          this.leaveLive(baseAfterSession(frame.version, live.confirmedText(), frame.content_hash === null, frame.content_hash, this.state.base.epoch));
        } else if (this.offer?.session.session_id === frame.session_id) {
          // Never joined; a conflict view against it resolves in plain mode.
          this.offer = null;
        }
        return;
    }
  }

  /** A session is offered: join now, after the unresolved save, or after the conflict view. */
  private offerSession(session: LiveSession): void {
    if (this.live?.sessionId === session.session_id || this.offer?.session.session_id === session.session_id) {
      return;
    }
    const state = fromBase64(session.state);
    this.offer = { session, state, text: textOfState(state), updates: [] };
    this.considerOffer();
  }

  private considerOffer(): void {
    const offer = this.offer;
    if (offer === null || this.live !== null) {
      return;
    }
    const decision = joinDecision(this.state, this.theirs !== null, { base_version: offer.session.base_version, text: offer.text });
    switch (decision) {
      case "wait":
        return;
      case "join":
        this.joinOffer(null);
        return;
      case "join_with_changes":
        this.joinOffer(this.state.text);
        return;
      case "conflict":
        this.openConflict({
          version: offer.session.base_version,
          content: offer.text,
          hash: null,
          epoch: this.state.base.epoch,
          lease: this.lease,
        });
        return;
    }
  }

  /**
   * Joins the offered session from the document it was offered with. With
   * `text`, the difference to it is sent as the first update; other
   * editors' updates relayed meanwhile are merged after it.
   */
  private joinOffer(text: string | null): void {
    const offer = this.offer;
    if (offer === null) {
      return;
    }
    this.offer = null;
    clearTimeout(this.timer);
    const live = new LiveDoc({ session_id: offer.session.session_id, base_version: offer.session.base_version, state: offer.state });
    if (text !== null) {
      live.setLocalText(text);
    }
    for (const update of offer.updates) {
      live.applyRemote(update);
    }
    this.live = live;
    this.theirs = null;
    this.showText(live.text());
    this.scheduleSend();
    this.render();
  }

  /** Back to plain mode on `base`, keeping the text: anything beyond the base is unsaved. */
  private leaveLive(base: Base): void {
    this.live = null;
    this.liveSavedBy = null;
    clearTimeout(this.sendTimer);
    this.state = rebased(base, this.textarea.value, Date.now());
    this.render();
    this.schedule();
  }

  private scheduleSend(): void {
    if (this.sendTimer === undefined && this.live !== null) {
      this.sendTimer = setTimeout(() => {
        this.sendTimer = undefined;
        void this.sendLive();
      }, LIVE_SEND_MS);
    }
  }

  /** Sends the local edits made since the last update, one update at a time. */
  private async sendLive(): Promise<void> {
    const live = this.live;
    if (live === null || this.sending || this.closed) {
      return;
    }
    const update = live.takeOutgoing();
    if (update === null) {
      return;
    }
    this.sending = true;
    this.render();
    try {
      await this.context.client.liveUpdate(this.path, live.sessionId, toBase64(update));
      live.acknowledged();
    } catch (error) {
      await this.liveUpdateFailed(live, error);
    } finally {
      this.sending = false;
    }
    if (this.live === live && live.hasUnconfirmed()) {
      this.scheduleSend();
    }
    this.render();
  }

  private async liveUpdateFailed(live: LiveDoc, error: unknown): Promise<void> {
    if (this.live !== live) {
      return; // The session ended meanwhile; `live_end` already moved to plain mode.
    }
    if (error instanceof TransportError) {
      live.unacknowledged(); // Sent again once reconnected (`reopenLive`).
    } else if (error instanceof StaleSessionError) {
      await this.sessionLost(live);
      await this.openLive();
    } else if (!(error instanceof ClientClosedError)) {
      // Too large, forbidden: stop co-editing; the text stays, unsaved.
      this.error = describeError(error);
      this.liveRegistered = false;
      this.context.client.liveClose(this.path).catch(() => {});
      this.leaveLive(baseAfterSession(live.savedVersion, live.confirmedText(), false, null, this.state.base.epoch));
    }
  }

  /**
   * The session ended without telling us (the server restarted, the
   * namespace was restored, or the end was lost with the connection). Its
   * updates are never replayed elsewhere: plain mode continues on what
   * the server confirmed, then the server's current version is compared.
   */
  private async sessionLost(live: LiveDoc): Promise<void> {
    this.leaveLive(baseAfterSession(live.savedVersion, live.confirmedText(), false, null, this.state.base.epoch));
    await this.checkServer();
  }

  /** After a reconnect: register again; the same session resyncs, another one is never merged into. */
  private async reopenLive(): Promise<void> {
    let session: LiveSession | null;
    try {
      session = (await this.context.client.liveOpen(this.path)).session;
    } catch {
      return; // The next reconnect tries again.
    }
    const live = this.live;
    if (live !== null && session?.session_id === live.sessionId) {
      this.showRemote(live.resync(fromBase64(session.state)));
      this.scheduleSend();
      return;
    }
    if (live !== null) {
      await this.sessionLost(live);
    }
    if (session !== null && !this.closed) {
      this.offerSession(session);
    }
  }

  /** Puts the session's text in the textarea, moving the selection through `delta`. */
  private showRemote(delta: Delta): void {
    if (this.live === null) {
      return;
    }
    const textarea = this.textarea;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    textarea.value = this.live.text();
    if (document.activeElement === textarea) {
      textarea.setSelectionRange(mapThroughDelta(start, delta), mapThroughDelta(end, delta));
    }
  }

  /** Replaces the textarea's text, keeping the cursor around the changed region. */
  private showText(text: string): void {
    const textarea = this.textarea;
    const before = textarea.value;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    textarea.value = text;
    if (document.activeElement === textarea) {
      textarea.setSelectionRange(mapOffset(before, text, start), mapOffset(before, text, end));
    }
  }

  // -- rendering ---------------------------------------------------------------------

  private render(): void {
    if (this.closed) {
      return;
    }
    const savedBy = this.live !== null && this.liveSavedBy !== null ? ` by ${this.liveSavedBy}` : "";
    this.versionLabel.textContent = `v${this.live?.savedVersion ?? this.state.base.version}${savedBy}`;
    this.statusLine.textContent = this.statusText();
    this.statusLine.className = `status ${this.statusTone()}`;

    const banners: HTMLElement[] = [];
    if (this.lease !== null && this.lease.holder !== this.context.whoami.identity) {
      const until = new Date(this.lease.expires_at).toLocaleTimeString();
      banners.push(
        el("div", {
          className: "banner warning",
          text: `${this.lease.holder} has a lease on this file until ${until}: they say they are editing it. You can still edit; conflicts are caught on save.`,
        }),
      );
    }
    if (!this.writable) {
      banners.push(el("div", { className: "banner info", text: "Read only: this token cannot write this file." }));
    }
    if (this.error !== null) {
      banners.push(
        el("div", { className: `banner ${this.error.transient ? "warning" : "error"}`, attrs: { role: "alert" } }, [
          el("strong", { text: this.error.title }),
          ...this.error.lines.map((line) => el("div", { text: line })),
        ]),
      );
    }
    replaceChildren(this.banners, banners);

    const inConflict = this.theirs !== null;
    if (inConflict && !this.editorArea.contains(this.conflictPanel.element)) {
      replaceChildren(this.editorArea, [this.conflictPanel.element]);
    } else if (!inConflict && !this.editorArea.contains(this.textarea)) {
      replaceChildren(this.editorArea, [this.textarea]);
    }
  }

  private statusText(): string {
    if (this.theirs !== null) {
      return "Conflict: not saved";
    }
    if (!this.writable) {
      return "Read only";
    }
    if (!this.online) {
      return this.hasUnsavedChanges ? "Offline: unsaved changes" : "Offline";
    }
    if (this.live !== null) {
      return this.live.hasUnconfirmed() ? "Live: sending…" : "Live: co-editing, saved every 15 s";
    }
    if (this.state.inFlight !== null) {
      return "Saving…";
    }
    if (this.state.unanswered !== null) {
      return "Unsaved: retrying…";
    }
    if (this.state.halted) {
      return "Checking the server…";
    }
    if (isDirty(this.state)) {
      return this.state.text === this.state.refused ? "Not saved: see the error" : "Unsaved changes";
    }
    return "Saved";
  }

  private statusTone(): string {
    if (this.live !== null) {
      return this.live.hasUnconfirmed() ? "pending live" : "ok live";
    }
    if (this.theirs !== null || (isDirty(this.state) && this.state.text === this.state.refused)) {
      return "error";
    }
    if (this.hasUnsavedChanges || !this.online) {
      return "pending";
    }
    return "ok";
  }
}

/** Reads the current file: content null when it is deleted or missing. */
async function readServerFile(client: FolliaClient, path: string): Promise<ServerFile> {
  const result = await client.read([path]);
  const file = result.files[0];
  const lease = file.lease ?? null;
  if ("content" in file) {
    return { version: file.version, content: file.content, hash: file.content_hash, epoch: result.epoch, lease };
  }
  if ("status" in file && file.status === "not_found") {
    return { version: file.version ?? 0, content: null, hash: null, epoch: result.epoch, lease };
  }
  throw new Error(`unexpected read result for ${path}`);
}

/** The authors listed in a conflict error (`commits`: seq, author, kind). */
function conflictAuthors(commits: unknown): ChangeAuthor[] {
  if (!Array.isArray(commits)) {
    return [];
  }
  return commits
    .filter((commit): commit is Record<string, unknown> => typeof commit === "object" && commit !== null)
    .map((commit) => ({ seq: Number(commit.seq), author: String(commit.author), kind: String(commit.kind) }));
}

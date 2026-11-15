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

import { button, el, replaceChildren } from "./dom";
import {
  type AutosaveState,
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
import { canWrite, type Whoami } from "./logic/scopes";
import {
  type Change,
  ClientClosedError,
  ConflictError,
  EpochChangedError,
  type FolliaClient,
  type LeaseEvent,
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
      return new FileEditor(path, { ...file, content: file.content }, context);
    } catch (error) {
      return { error: describeError(error) };
    }
  }

  // -- state for the rest of the app -------------------------------------------

  /** True when leaving would lose text the server does not have. */
  get hasUnsavedChanges(): boolean {
    return isDirty(this.state) || this.state.inFlight !== null || this.state.unanswered !== null;
  }

  /** Saves what is pending now instead of waiting for the pause; true when nothing is left unsaved. */
  async flush(): Promise<boolean> {
    if (this.state.inFlight === null && this.state.unanswered === null && isDirty(this.state) && !this.state.halted) {
      await this.save();
    }
    return !this.hasUnsavedChanges;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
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
    if (file.version > this.state.base.version) {
      this.authors = mergeAuthors(this.authors, [{ seq: change.seq, author: change.author, kind: change.kind }]);
    }
    this.remoteSeen(file.version);
    void this.history.reload();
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
  }

  // -- typing and saving -------------------------------------------------------------

  private onInput(): void {
    this.state = edited(this.state, this.textarea.value, Date.now());
    if (this.error !== null && this.state.text !== this.state.refused) {
      this.error = null;
    }
    this.render();
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.closed || !this.writable) {
      return;
    }
    const at = nextSaveAt(this.state);
    if (at !== null) {
      this.timer = setTimeout(() => void this.save(), Math.max(0, at - Date.now()));
    }
  }

  private async save(): Promise<void> {
    if (this.closed || this.state.inFlight !== null || this.state.halted) {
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
    if (this.closed) {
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
    try {
      await this.context.client.commit({
        ops: [{ op: "delete", path: this.path, expect: base.version }],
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

  // -- rendering ---------------------------------------------------------------------

  private render(): void {
    if (this.closed) {
      return;
    }
    this.versionLabel.textContent = `v${this.state.base.version}`;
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

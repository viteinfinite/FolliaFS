// The signed-in editor: header (identity, scopes, connection), file tree,
// and the open file. One WebSocket (the TS client) and one subscription to
// the whole namespace: its change frames keep the tree current and reach
// the open file (a subscription prefix is a folder, so a single file
// cannot be subscribed to on its own).

import { button, el, replaceChildren } from "./dom";
import { FileEditor } from "./file-editor";
import { describeError } from "./logic/errors";
import { canWrite, describeScopes, type Whoami } from "./logic/scopes";
import { type Change, ConflictError, connect, type FolliaClient, type LeaseEvent, type SubscriptionHandle } from "./follia";
import { TreeView } from "./views/tree-view";

export interface AppOptions {
  token: string;
  whoami: Whoami;
  /** The session ended: signed out, or the token was refused. */
  onSignedOut(message: string): void;
}

export class App {
  readonly element: HTMLElement;
  private client: FolliaClient | null = null;
  private subscription: SubscriptionHandle | null = null;
  private editor: FileEditor | null = null;
  private readonly tree: TreeView;
  private readonly main = el("main", { className: "main" });
  private readonly connection = el("span", { className: "connection", attrs: { role: "status" } });
  private treeReload: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  /** The file being opened; a click on another one meanwhile wins. */
  private opening: string | null = null;

  constructor(private readonly options: AppOptions) {
    const { whoami } = options;
    this.tree = new TreeView(
      { open: (path) => void this.openFile(path), create: (path) => this.createFile(path) },
      whoami.access === "write",
    );
    this.element = el("div", { className: "app" }, [
      el("header", { className: "app-header" }, [
        el("h1", { text: "Follia" }),
        el("span", { className: "namespace", text: whoami.namespace, title: "Namespace" }),
        el("span", { className: "identity" }, [el("strong", { text: whoami.identity }), ` · ${describeScopes(whoami)}`]),
        el("span", { className: "spacer" }),
        this.connection,
        button("Sign out", () => this.signOut()),
      ]),
      el("div", { className: "workspace" }, [this.tree.element, this.main]),
    ]);
    this.showPlaceholder("Pick a file on the left, or create one.");
    window.addEventListener("beforeunload", this.warnBeforeUnload);
  }

  /** Connects, lists the namespace and subscribes to it. */
  async start(): Promise<void> {
    this.setConnection("Connecting…", "pending");
    try {
      this.client = await connect({
        url: location.origin,
        namespace: this.options.whoami.namespace,
        token: this.options.token,
        onClose: (error) => this.end(`Disconnected: ${error.message}`),
        onConnectionChange: (connected) => this.connectionChanged(connected),
      });
      this.client.onLive((frame) => this.editor?.onLiveFrame(frame));
      const listing = await this.client.list("");
      this.tree.show(listing.entries);
      this.subscription = await this.client.subscribe("", {
        sinceSeq: listing.head_seq,
        onChange: (change) => this.onChange(change),
        onResync: () => this.onResync(),
        onLease: (event) => this.onLease(event),
      });
      this.setConnection("Live", "ok");
    } catch (error) {
      const shown = describeError(error);
      this.end(`Could not open the namespace: ${shown.title}. ${shown.lines.join(" ")}`);
    }
  }

  // -- files -----------------------------------------------------------------------

  private async openFile(path: string): Promise<void> {
    if (this.client === null || this.editor?.path === path) {
      return;
    }
    if (this.editor !== null && !(await this.editor.flush())) {
      if (!window.confirm(`${this.editor.path} has changes that are not saved. Leave it anyway?`)) {
        return;
      }
    }
    this.closeEditor();
    this.opening = path;
    this.tree.setActive(path);
    this.showPlaceholder(`Opening ${path}…`);
    const opened = await FileEditor.open(path, {
      client: this.client,
      whoami: this.options.whoami,
      onClosed: (closedPath, message) => this.editorClosed(closedPath, message),
      onTreeChanged: () => this.scheduleTreeReload(),
    });
    if (this.opening !== path || this.ended) {
      if (opened instanceof FileEditor) {
        opened.close();
      }
      return;
    }
    this.opening = null;
    if (!(opened instanceof FileEditor)) {
      this.tree.setActive(null);
      this.showPlaceholder(`${opened.error.title}: ${opened.error.lines.join(" ")}`);
      return;
    }
    this.editor = opened;
    replaceChildren(this.main, [opened.element]);
  }

  /** Creates an empty file (`expect: "absent"`) and opens it; returns an error message or null. */
  private async createFile(path: string): Promise<string | null> {
    if (this.client === null) {
      return "Not connected.";
    }
    if (!canWrite(this.options.whoami, path)) {
      return `This token cannot write ${path}.`;
    }
    try {
      const result = await this.client.commit({
        ops: [{ op: "write", path, content: "", expect: "absent" }],
        message: `Create ${path} in the UI`,
      });
      const created = result.files[0]?.path ?? path;
      this.scheduleTreeReload();
      await this.openFile(created);
      return null;
    } catch (error) {
      if (error instanceof ConflictError) {
        return `${path} already exists.`;
      }
      const shown = describeError(error);
      return `${shown.title}: ${shown.lines.join(" ")}`;
    }
  }

  private editorClosed(path: string, message: string): void {
    if (this.editor?.path === path) {
      this.editor = null;
      this.tree.setActive(null);
      this.showPlaceholder(message);
    }
  }

  private closeEditor(): void {
    this.editor?.close();
    this.editor = null;
  }

  // -- the change stream -----------------------------------------------------------

  private onChange(change: Change): void {
    // A file added or deleted (or one the tree does not know yet): list again.
    if (change.files_truncated === true || change.files.some((file) => file.deleted || !this.tree.has(file.path))) {
      this.scheduleTreeReload();
    }
    this.editor?.onChange(change);
  }

  private onResync(): void {
    this.scheduleTreeReload();
    this.editor?.onResync();
  }

  private onLease(event: LeaseEvent): void {
    this.editor?.onLease(event);
  }

  /** Lists the namespace again, at most once per 300 ms. */
  private scheduleTreeReload(): void {
    clearTimeout(this.treeReload);
    this.treeReload = setTimeout(() => void this.reloadTree(), 300);
  }

  private async reloadTree(): Promise<void> {
    if (this.client === null || this.ended) {
      return;
    }
    try {
      this.client.onLive((frame) => this.editor?.onLiveFrame(frame));
      const listing = await this.client.list("");
      this.tree.show(listing.entries);
    } catch {
      // The next change or reconnect lists it again.
    }
  }

  // -- connection and session ---------------------------------------------------------

  private connectionChanged(connected: boolean): void {
    this.setConnection(connected ? "Live" : "Offline: reconnecting…", connected ? "ok" : "pending");
    this.editor?.onConnectionChange(connected);
    if (connected) {
      this.scheduleTreeReload();
    }
  }

  private setConnection(text: string, tone: string): void {
    this.connection.textContent = text;
    this.connection.className = `connection ${tone}`;
  }

  private showPlaceholder(text: string): void {
    replaceChildren(this.main, [el("p", { className: "placeholder", text })]);
  }

  private signOut(): void {
    if (this.editor?.hasUnsavedChanges === true && !window.confirm("Some changes are not saved yet. Sign out anyway?")) {
      return;
    }
    this.end("Signed out.");
  }

  private end(message: string): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    clearTimeout(this.treeReload);
    this.closeEditor();
    window.removeEventListener("beforeunload", this.warnBeforeUnload);
    void this.subscription?.unsubscribe();
    this.client?.close();
    this.options.onSignedOut(message);
  }

  private readonly warnBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (this.editor?.hasUnsavedChanges === true) {
      event.preventDefault();
    }
  };
}

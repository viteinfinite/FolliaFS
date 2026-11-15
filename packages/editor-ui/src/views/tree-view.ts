// The file tree of the namespace (only paths the token may read: `list`
// filters by its globs) and the "new file" form. Names are text nodes.

import { button, el, replaceChildren } from "../dom";
import { buildTree, type TreeFolder, type TreeNode } from "../logic/tree";
import type { ListEntry } from "../follia";

export interface TreeHandlers {
  open(path: string): void;
  create(path: string): Promise<string | null>;
}

export class TreeView {
  readonly element: HTMLElement;
  private readonly tree = el("nav", { className: "tree", attrs: { "aria-label": "Files" } });
  private readonly createStatus = el("p", { className: "tree-status", attrs: { role: "status" } });
  private readonly newPath: HTMLInputElement;
  private activePath: string | null = null;
  private entries: ListEntry[] = [];
  /** Folders shown open: those the user opened, and those holding the open file. */
  private readonly openFolders = new Set<string>();

  constructor(
    private readonly handlers: TreeHandlers,
    writable: boolean,
  ) {
    this.newPath = el("input", {
      attrs: { type: "text", placeholder: "talks/new-talk.md", "aria-label": "New file path", spellcheck: "false" },
    });
    const form = el("form", { className: "new-file", on: { submit: (event) => void this.submitNew(event) } }, [
      this.newPath,
      el("button", { text: "New file", attrs: { type: "submit" } }),
    ]);
    this.element = el("aside", { className: "sidebar" }, [
      el("h2", { text: "Files" }),
      this.tree,
      writable ? form : null,
      this.createStatus,
    ]);
  }

  show(entries: ListEntry[]): void {
    this.entries = entries;
    this.render();
  }

  setActive(path: string | null): void {
    this.activePath = path;
    const segments = path?.split("/") ?? [];
    for (let i = 1; i < segments.length; i++) {
      this.openFolders.add(`${segments.slice(0, i).join("/")}/`);
    }
    this.render();
  }

  /** True when the tree lists `path`. */
  has(path: string): boolean {
    return this.entries.some((entry) => entry.path === path);
  }

  private render(): void {
    const root = buildTree(this.entries);
    replaceChildren(this.tree, [
      root.children.length === 0 ? el("p", { className: "hint", text: "No files you can read yet." }) : this.folderList(root),
    ]);
  }

  private folderList(folder: TreeFolder): HTMLUListElement {
    return el("ul", {}, folder.children.map((node) => el("li", {}, [this.nodeElement(node)])));
  }

  private nodeElement(node: TreeNode): HTMLElement {
    if (node.type === "file") {
      const active = node.path === this.activePath;
      const item = button(node.name, () => this.handlers.open(node.path), active ? "file active" : "file");
      item.title = `${node.path} (v${node.version}, ${node.size} bytes)`;
      if (active) {
        item.setAttribute("aria-current", "true");
      }
      return item;
    }
    const details = el("details", {}, [el("summary", { text: `${node.name}/` }), this.folderList(node)]);
    details.open = this.openFolders.has(node.path);
    details.addEventListener("toggle", () => {
      if (details.open) {
        this.openFolders.add(node.path);
      } else {
        this.openFolders.delete(node.path);
      }
    });
    return details;
  }

  private async submitNew(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const path = this.newPath.value.trim();
    if (path === "") {
      this.createStatus.textContent = "Type a path, for example talks/new-talk.md.";
      return;
    }
    this.createStatus.textContent = `Creating ${path}…`;
    const error = await this.handlers.create(path);
    this.createStatus.textContent = error ?? "";
    if (error === null) {
      this.newPath.value = "";
    }
  }
}

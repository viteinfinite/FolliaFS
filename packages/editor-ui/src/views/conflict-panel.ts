// The conflict view (spec UC1.3): "<author> changed this file", their
// version and mine side by side with the differing lines marked, and the
// three ways out: keep mine, take theirs, or edit a merge. Every way out
// continues from the version shown here (src/logic/conflict.ts), so if the
// file moves again meanwhile, the save conflicts again instead of
// overwriting it.

import { button, el, replaceChildren } from "../dom";
import { type ChangeAuthor, describeAuthors, mergeDraft, type Resolution, type Theirs } from "../logic/conflict";
import { countChanges, diffLines, type Row, sideBySide } from "../logic/diff";

export interface ConflictHandlers {
  resolve(resolution: Resolution, theirs: Theirs): void;
}

export class ConflictPanel {
  readonly element: HTMLElement;
  private readonly summary = el("div", { className: "conflict-summary" });
  private readonly comparison = el("div", { className: "comparison" });
  private readonly actions = el("div", { className: "conflict-actions" });
  private readonly mergeArea = el("div", { className: "merge-area" });
  private readonly notice = el("p", { className: "notice", attrs: { role: "status" } });
  private mergeEditor: HTMLTextAreaElement | null = null;
  private theirs: Theirs | null = null;
  private mine = "";
  private authors: ChangeAuthor[] = [];

  constructor(private readonly handlers: ConflictHandlers) {
    this.element = el("section", { className: "conflict", attrs: { "aria-label": "Conflict" } }, [
      this.summary,
      this.notice,
      this.actions,
      this.comparison,
      this.mergeArea,
    ]);
  }

  /** Shows (or updates) the conflict; a merge being edited is kept. */
  show(theirs: Theirs, mine: string, authors: ChangeAuthor[]): void {
    const changedAgain = this.theirs !== null && this.theirs.version !== theirs.version;
    this.theirs = theirs;
    this.mine = mine;
    this.authors = authors;
    const deleted = theirs.content === null;
    const ops = diffLines(theirs.content ?? "", mine);
    const counts = countChanges(ops);

    replaceChildren(this.summary, [
      el("h2", { text: describeAuthors(authors, deleted) }),
      el("p", {
        text: deleted
          ? `It was deleted at version ${theirs.version} while you had unsaved changes. Nothing was saved over it.`
          : `Their version ${theirs.version} is on the left, your unsaved text on the right (${counts.removed} line(s) only theirs, ${counts.added} only yours). Nothing was saved over it.`,
      }),
    ]);
    this.notice.textContent = changedAgain ? `The file changed again: the comparison now shows version ${theirs.version}.` : "";
    replaceChildren(this.comparison, [comparisonTable(sideBySide(ops), theirs.version, deleted)]);
    replaceChildren(this.actions, [
      button(deleted ? "Keep mine (recreate the file)" : "Keep mine", () => this.choose({ action: "keep_mine" }), "primary"),
      button(deleted ? "Take theirs (close the file)" : "Take theirs", () => this.choose({ action: "take_theirs" })),
      this.mergeEditor === null && !deleted ? button("Edit a merge", () => this.startMerge()) : null,
    ]);
  }

  /** The merge text being edited, if any. */
  get merging(): boolean {
    return this.mergeEditor !== null;
  }

  private startMerge(): void {
    if (this.theirs === null || this.theirs.content === null) {
      return;
    }
    const editor = el("textarea", {
      className: "merge-editor",
      attrs: { spellcheck: "false", "aria-label": "Merge" },
    });
    editor.value = mergeDraft(this.mine, this.theirs.content);
    this.mergeEditor = editor;
    replaceChildren(this.mergeArea, [
      el("h3", { text: "Merge" }),
      el("p", {
        className: "hint",
        text: "Where the versions differ, both are kept between <<<<<<< mine, ======= and >>>>>>> theirs lines. Edit them into the text you want, then save.",
      }),
      editor,
      el("div", { className: "conflict-actions" }, [
        button("Save merge", () => this.choose({ action: "merge", text: editor.value }), "primary"),
        button("Cancel merge", () => this.cancelMerge()),
      ]),
    ]);
    this.redraw(); // without the "Edit a merge" button
    editor.focus();
  }

  private cancelMerge(): void {
    this.mergeEditor = null;
    this.mergeArea.replaceChildren();
    this.redraw();
  }

  private redraw(): void {
    if (this.theirs !== null) {
      this.show(this.theirs, this.mine, this.authors);
    }
  }

  private choose(resolution: Resolution): void {
    if (this.theirs !== null) {
      this.handlers.resolve(resolution, this.theirs);
    }
  }

  /** Shows why a choice could not be applied (for instance markers left in a merge). */
  showError(message: string): void {
    this.notice.textContent = message;
  }
}

/** The two versions as a table: line numbers, text, changed lines marked. */
function comparisonTable(rows: Row[], theirVersion: number, deleted: boolean): HTMLTableElement {
  const head = el("thead", {}, [
    el("tr", {}, [
      el("th", { attrs: { colspan: "2" }, text: deleted ? `Theirs: deleted (v${theirVersion})` : `Theirs (v${theirVersion})` }),
      el("th", { attrs: { colspan: "2" }, text: "Mine (unsaved)" }),
    ]),
  ]);
  const body = el(
    "tbody",
    {},
    rows.map((row) =>
      el("tr", {}, [
        el("td", { className: "line-number", text: row.left === null ? "" : String(row.left.number) }),
        el("td", { className: cellClass(row.left, "removed"), text: row.left?.text ?? "" }),
        el("td", { className: "line-number", text: row.right === null ? "" : String(row.right.number) }),
        el("td", { className: cellClass(row.right, "added"), text: row.right?.text ?? "" }),
      ]),
    ),
  );
  // Fixed layout takes column widths from here: narrow numbers, equal text columns.
  const columns = el("colgroup", {}, [
    el("col", { className: "number-column" }),
    el("col", {}),
    el("col", { className: "number-column" }),
    el("col", {}),
  ]);
  return el("table", { className: "side-by-side" }, [columns, head, body]);
}

function cellClass(cell: Row["left"], changedClass: string): string {
  if (cell === null) {
    return "line empty";
  }
  return cell.changed ? `line ${changedClass}` : "line";
}

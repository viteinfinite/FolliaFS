// The open file's history: `log` of its path (seq, author, kind, time,
// message), and a revert of one commit's change to this file through the
// `revert` op (a new commit with normal preconditions: if the file changed
// after that commit, the revert conflicts and nothing is written).

import { button, el, replaceChildren } from "../dom";
import { describeError } from "../logic/errors";
import type { FolliaClient, LogCommit } from "../follia";

export interface HistoryContext {
  client: FolliaClient;
  path: string;
  /** Null when a revert may run; otherwise why not (unsaved changes, read-only token). */
  revertBlocked(): string | null;
  /** The epoch the editor's base belongs to: a revert from an older one fails. */
  epoch(): number;
}

const LOG_LIMIT = 50;

export class HistoryPanel {
  readonly element: HTMLElement;
  private readonly status = el("p", { className: "history-status", attrs: { role: "status" } });
  private readonly list = el("div", { className: "history-list" });
  private loading = false;
  private reloadAgain = false;

  constructor(private readonly context: HistoryContext) {
    this.element = el("section", { className: "history", attrs: { "aria-label": "History" } }, [
      el("h2", { text: "History" }),
      this.status,
      this.list,
    ]);
  }

  /** Loads the log again (coalesced: at most one request at a time). */
  async reload(): Promise<void> {
    if (this.loading) {
      this.reloadAgain = true;
      return;
    }
    this.loading = true;
    try {
      const result = await this.context.client.log({ path: this.context.path, limit: LOG_LIMIT });
      this.render(result.commits, result.next_before_seq !== null);
    } catch (error) {
      this.showError(error);
    } finally {
      this.loading = false;
    }
    if (this.reloadAgain) {
      this.reloadAgain = false;
      await this.reload();
    }
  }

  private render(commits: LogCommit[], more: boolean): void {
    const rows = commits.map((commit) =>
      el("tr", {}, [
        el("td", { className: "seq", text: `#${commit.seq}` }),
        el("td", { text: commit.author }),
        el("td", { className: `kind kind-${commit.kind}`, text: commit.kind }),
        el("td", { className: "time", text: new Date(commit.created_at).toLocaleString() }),
        el("td", { className: "message", text: describeMessage(commit, this.context.path) }),
        el("td", {}, [button("Revert", () => void this.revert(commit), "small")]),
      ]),
    );
    const table = el("table", { className: "history-table" }, [
      el("thead", {}, [
        el("tr", {}, ["Seq", "Author", "Kind", "Time", "Message", ""].map((title) => el("th", { text: title }))),
      ]),
      el("tbody", {}, rows),
    ]);
    replaceChildren(this.list, [
      commits.length === 0 ? el("p", { text: "No history kept for this file." }) : table,
      more ? el("p", { className: "hint", text: `Showing the latest ${LOG_LIMIT} commits.` }) : null,
    ]);
  }

  private async revert(commit: LogCommit): Promise<void> {
    const blocked = this.context.revertBlocked();
    if (blocked !== null) {
      this.setStatus(blocked, "warning");
      return;
    }
    const question = `Undo what commit #${commit.seq} by ${commit.author} did to ${this.context.path}?\nThis makes a new commit; other files of #${commit.seq} are left alone.`;
    if (!window.confirm(question)) {
      return;
    }
    this.setStatus(`Reverting #${commit.seq}…`, "info");
    try {
      const result = await this.context.client.revert({
        seq: commit.seq,
        paths: [this.context.path],
        epoch: this.context.epoch(),
      });
      this.setStatus(`Reverted #${commit.seq}: new commit #${result.seq}.`, "info");
    } catch (error) {
      this.showError(error, `Revert of #${commit.seq} failed`);
    }
    await this.reload();
  }

  private showError(error: unknown, prefix?: string): void {
    const shown = describeError(error);
    const title = prefix === undefined ? shown.title : `${prefix}: ${shown.title}`;
    replaceChildren(this.status, [el("strong", { text: title }), ...shown.lines.map((line) => el("div", { text: line }))]);
    this.status.className = "history-status error";
  }

  private setStatus(text: string, tone: "info" | "warning"): void {
    this.status.textContent = text;
    this.status.className = `history-status ${tone}`;
  }
}

function describeMessage(commit: LogCommit, path: string): string {
  const parts = [commit.message];
  if (commit.reverts_seq !== null) {
    parts.push(`(reverts #${commit.reverts_seq})`);
  }
  if (commit.files.some((file) => file.path === path && file.deleted)) {
    parts.push("(deleted the file)");
  }
  return parts.filter((part) => part !== "").join(" ");
}

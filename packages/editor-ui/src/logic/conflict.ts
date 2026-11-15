// The conflict view's decisions (spec UC1.3: "the agent changed this
// abstract", both versions side by side). The editor holds "mine" (unsaved
// text on an old base); the server holds "theirs" (the current version).
// Every way out moves the base to theirs, so a save after it is checked
// against the version the user has now seen: nothing is overwritten
// unseen.

import type { Base } from "./autosave";
import { diffLines, splitLines } from "./diff";

/** Who changed the file since the editor's base (from change frames, a conflict or the log). */
export interface ChangeAuthor {
  seq: number;
  author: string;
  /** agent, human or system. */
  kind: string;
}

/** The current file on the server; `content` is null when it was deleted. */
export interface Theirs {
  version: number;
  content: string | null;
  hash: string | null;
  epoch: number;
}

/** A user's choice in the conflict view. */
export type Resolution =
  /** Commit my text on top of theirs. */
  | { action: "keep_mine" }
  /** Drop my text, load theirs. */
  | { action: "take_theirs" }
  /** Commit a merge the user edited. */
  | { action: "merge"; text: string };

/** What the editor does next. */
export type Outcome =
  /** Continue on `base` with `text`; save it now when `saveNow`. */
  | { type: "continue"; base: Base; text: string; saveNow: boolean }
  /** Theirs is a deletion and the user took it: close the file. */
  | { type: "close" }
  /** The choice cannot be applied as is (the message says why). */
  | { type: "error"; message: string };

const MINE_MARKER = "<<<<<<< mine";
const SEPARATOR = "=======";
const THEIRS_MARKER = ">>>>>>> theirs";

/** The base a resolution continues from: the current server version. */
export function baseOf(theirs: Theirs): Base {
  return {
    version: theirs.version,
    exists: theirs.content !== null,
    content: theirs.content ?? "",
    hash: theirs.hash,
    epoch: theirs.epoch,
  };
}

export function resolve(resolution: Resolution, mine: string, theirs: Theirs): Outcome {
  const base = baseOf(theirs);
  switch (resolution.action) {
    case "keep_mine":
      return { type: "continue", base, text: mine, saveNow: true };
    case "take_theirs":
      return theirs.content === null ? { type: "close" } : { type: "continue", base, text: base.content, saveNow: false };
    case "merge":
      if (hasConflictMarkers(resolution.text)) {
        return { type: "error", message: "The merge still has conflict markers (<<<<<<< mine / >>>>>>> theirs): edit them out first." };
      }
      return { type: "continue", base, text: resolution.text, saveNow: true };
  }
}

/**
 * A starting point for a merge: lines both sides share, and for each place
 * they differ, both versions between conflict markers.
 */
export function mergeDraft(mine: string, theirs: string): string {
  const lines: string[] = [];
  let mineLines: string[] = [];
  let theirLines: string[] = [];
  const flush = () => {
    if (mineLines.length === 0 && theirLines.length === 0) {
      return;
    }
    lines.push(MINE_MARKER, ...mineLines, SEPARATOR, ...theirLines, THEIRS_MARKER);
    mineLines = [];
    theirLines = [];
  };
  for (const op of diffLines(mine, theirs)) {
    if (op.kind === "removed") {
      mineLines.push(op.text);
    } else if (op.kind === "added") {
      theirLines.push(op.text);
    } else {
      flush();
      lines.push(op.text);
    }
  }
  flush();
  const finalNewline = mine.endsWith("\n") || theirs.endsWith("\n");
  return lines.join("\n") + (finalNewline && lines.length > 0 ? "\n" : "");
}

/** True when the text still has a marker line written by `mergeDraft`. */
export function hasConflictMarkers(text: string): boolean {
  return splitLines(text).some((line) => line === MINE_MARKER || line === THEIRS_MARKER);
}

/**
 * The conflict view's title: "claude-agent (agent) changed this file",
 * naming the latest author and how many others there were.
 */
export function describeAuthors(authors: ChangeAuthor[], deleted: boolean): string {
  const verb = deleted ? "deleted" : "changed";
  if (authors.length === 0) {
    return `Someone ${verb} this file`;
  }
  const latest = authors.reduce((a, b) => (b.seq > a.seq ? b : a));
  const others = new Set(authors.map((author) => author.author));
  others.delete(latest.author);
  const extra = others.size === 0 ? "" : ` and ${others.size} other${others.size === 1 ? "" : "s"}`;
  return `${latest.author} (${latest.kind})${extra} ${verb} this file`;
}

/** Adds authors without repeating a commit; oldest first. */
export function mergeAuthors(known: ChangeAuthor[], more: ChangeAuthor[]): ChangeAuthor[] {
  const bySeq = new Map(known.map((author) => [author.seq, author]));
  for (const author of more) {
    bySeq.set(author.seq, author);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

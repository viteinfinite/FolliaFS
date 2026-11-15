import { describe, expect, it } from "vitest";

import { describeAuthors, hasConflictMarkers, mergeAuthors, mergeDraft, resolve, type Theirs } from "../src/logic/conflict";

const theirs: Theirs = { version: 7, content: "title\nagent abstract\nend\n", hash: "h7", epoch: 2 };
const deleted: Theirs = { version: 8, content: null, hash: null, epoch: 2 };
const mine = "title\nmy abstract\nend\n";

describe("resolve", () => {
  it("keep mine: my text on their version, saved at once", () => {
    expect(resolve({ action: "keep_mine" }, mine, theirs)).toEqual({
      type: "continue",
      base: { version: 7, exists: true, content: theirs.content, hash: "h7", epoch: 2 },
      text: mine,
      saveNow: true,
    });
  });

  it("take theirs: their text, nothing to save", () => {
    expect(resolve({ action: "take_theirs" }, mine, theirs)).toMatchObject({
      type: "continue",
      text: theirs.content,
      saveNow: false,
    });
  });

  it("merge: the edited text on their version, saved at once", () => {
    const merged = "title\nmerged abstract\nend\n";
    expect(resolve({ action: "merge", text: merged }, mine, theirs)).toMatchObject({
      type: "continue",
      base: { version: 7 },
      text: merged,
      saveNow: true,
    });
  });

  it("refuses a merge that still has conflict markers", () => {
    const outcome = resolve({ action: "merge", text: mergeDraft(mine, theirs.content ?? "") }, mine, theirs);
    expect(outcome.type).toBe("error");
  });

  it("a deletion: taking it closes the file, keeping mine recreates it", () => {
    expect(resolve({ action: "take_theirs" }, mine, deleted)).toEqual({ type: "close" });
    expect(resolve({ action: "keep_mine" }, mine, deleted)).toMatchObject({
      type: "continue",
      base: { version: 8, exists: false },
      text: mine,
      saveNow: true,
    });
  });
});

describe("mergeDraft", () => {
  it("keeps common lines and puts both versions of a difference between markers", () => {
    expect(mergeDraft(mine, theirs.content ?? "")).toBe(
      "title\n<<<<<<< mine\nmy abstract\n=======\nagent abstract\n>>>>>>> theirs\nend\n",
    );
  });

  it("is the text itself when both sides agree", () => {
    expect(mergeDraft(mine, mine)).toBe(mine);
    expect(hasConflictMarkers(mine)).toBe(false);
  });

  it("does not take a Markdown underline for a marker", () => {
    expect(hasConflictMarkers("Title\n=======\n")).toBe(false);
  });
});

describe("authors", () => {
  it("names the latest author and kind, and counts the others", () => {
    expect(describeAuthors([{ seq: 3, author: "claude-agent", kind: "agent" }], false)).toBe(
      "claude-agent (agent) changed this file",
    );
    const several = [
      { seq: 3, author: "bob", kind: "human" },
      { seq: 4, author: "claude-agent", kind: "agent" },
      { seq: 5, author: "claude-agent", kind: "agent" },
    ];
    expect(describeAuthors(several, false)).toBe("claude-agent (agent) and 1 other changed this file");
    expect(describeAuthors([], true)).toBe("Someone deleted this file");
  });

  it("merges authors by seq without duplicates, oldest first", () => {
    const merged = mergeAuthors([{ seq: 4, author: "a", kind: "agent" }], [
      { seq: 2, author: "b", kind: "human" },
      { seq: 4, author: "a", kind: "agent" },
    ]);
    expect(merged.map((author) => author.seq)).toEqual([2, 4]);
  });
});

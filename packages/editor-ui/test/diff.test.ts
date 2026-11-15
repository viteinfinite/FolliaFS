import { describe, expect, it } from "vitest";

import { countChanges, diffLines, sideBySide, splitLines } from "../src/logic/diff";

describe("splitLines", () => {
  it("does not count a final newline as an extra line", () => {
    expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\nb")).toEqual(["a", "b"]);
    expect(splitLines("")).toEqual([]);
    expect(splitLines("\n")).toEqual([""]);
  });
});

describe("diffLines", () => {
  it("finds no change between equal texts", () => {
    expect(diffLines("a\nb\n", "a\nb\n").every((op) => op.kind === "same")).toBe(true);
  });

  it("marks a modified line as removed then added, keeping the rest", () => {
    expect(diffLines("title\nold abstract\nend\n", "title\nnew abstract\nend\n")).toEqual([
      { kind: "same", text: "title" },
      { kind: "removed", text: "old abstract" },
      { kind: "added", text: "new abstract" },
      { kind: "same", text: "end" },
    ]);
  });

  it("finds insertions and deletions in the middle", () => {
    const ops = diffLines("a\nb\nc\nd\n", "a\nc\nx\nd\n");
    expect(ops).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "same", text: "c" },
      { kind: "added", text: "x" },
      { kind: "same", text: "d" },
    ]);
    expect(countChanges(ops)).toEqual({ removed: 1, added: 1 });
  });

  it("handles empty sides", () => {
    expect(diffLines("", "a\n")).toEqual([{ kind: "added", text: "a" }]);
    expect(diffLines("a\n", "")).toEqual([{ kind: "removed", text: "a" }]);
  });

  it("falls back to one block for very large middles, still correct", () => {
    const before = Array.from({ length: 2000 }, (_, i) => `a${i}`).join("\n");
    const after = Array.from({ length: 2000 }, (_, i) => `b${i}`).join("\n");
    const counts = countChanges(diffLines(before, after));
    expect(counts).toEqual({ removed: 2000, added: 2000 });
  });
});

describe("sideBySide", () => {
  it("pairs removed and added lines row by row and numbers each side", () => {
    const rows = sideBySide(diffLines("a\nb\nc\n", "a\nB\nB2\nc\n"));
    expect(rows).toEqual([
      { left: { number: 1, text: "a", changed: false }, right: { number: 1, text: "a", changed: false } },
      { left: { number: 2, text: "b", changed: true }, right: { number: 2, text: "B", changed: true } },
      { left: null, right: { number: 3, text: "B2", changed: true } },
      { left: { number: 3, text: "c", changed: false }, right: { number: 4, text: "c", changed: false } },
    ]);
  });
});

import { describe, expect, it } from "vitest";

import { mapOffset } from "../src/logic/cursor";
import { buildTree } from "../src/logic/tree";

describe("mapOffset", () => {
  const before = "title\nold abstract\nend\n";
  const after = "title\nthe new, longer abstract\nend\n";

  it("keeps an offset before the change", () => {
    expect(mapOffset(before, after, 3)).toBe(3);
  });

  it("shifts an offset after the change by the change in length", () => {
    const offset = before.indexOf("end") + 1;
    expect(after.slice(mapOffset(before, after, offset))).toBe("nd\n");
  });

  it("moves an offset inside the change to its end", () => {
    const inside = before.indexOf("old") + 1;
    expect(after.slice(mapOffset(before, after, inside))).toBe(" abstract\nend\n");
  });

  it("stays within the new text", () => {
    expect(mapOffset("abcdef", "ab", 6)).toBe(2);
  });
});

describe("buildTree", () => {
  it("nests folders, folders first, then files by name", () => {
    const tree = buildTree([
      { path: "talks/b.md", version: 1, size: 1 },
      { path: "index.html", version: 2, size: 1 },
      { path: "talks/a.md", version: 1, size: 1 },
      { path: "data/prices.json", version: 3, size: 1 },
    ]);
    expect(tree.children.map((node) => `${node.type}:${node.path}`)).toEqual([
      "folder:data/",
      "folder:talks/",
      "file:index.html",
    ]);
    const talks = tree.children[1];
    expect(talks.type === "folder" ? talks.children.map((node) => node.name) : []).toEqual(["a.md", "b.md"]);
  });

  it("keeps markup in names as plain names", () => {
    const tree = buildTree([{ path: "<img src=x onerror=alert(1)>.md", version: 1, size: 0 }]);
    expect(tree.children[0].name).toBe("<img src=x onerror=alert(1)>.md");
  });
});

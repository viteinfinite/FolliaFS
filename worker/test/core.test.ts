// Calls the real WASM module through src/core.ts, so these tests fail if the
// TypeScript types and the Rust serde shapes drift apart.

import { describe, expect, it } from "vitest";

import { contentHash, coreVersion, evaluateCommit, normalizePath, unifiedDiff } from "../src/core";
import type { Caller, StateView } from "../src/types";

const AGENT: Caller = { identity: "agent-1", kind: "agent", admin: false };
const EMPTY_STATE: StateView = { files: {}, contents: {} };

describe("core (WASM)", () => {
  it("reports the crate version", () => {
    expect(coreVersion()).toBe("0.1.0");
  });

  it("hashes content with SHA-256", () => {
    expect(contentHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("normalizes paths into a result envelope", () => {
    expect(normalizePath("talks/intro.md")).toEqual({ ok: "talks/intro.md" });
    const result = normalizePath("../escape");
    expect("err" in result && result.err.status).toBe("invalid");
  });

  it("plans a create", () => {
    const result = evaluateCommit(
      { ops: [{ op: "write", path: "a.md", content: "x", expect: "absent" }] },
      EMPTY_STATE,
      AGENT,
    );
    expect(result).toEqual({
      ok: {
        changes: [
          {
            path: "a.md",
            new_version: 1,
            kind: { type: "upsert", content: "x", content_hash: contentHash("x"), created: true },
          },
        ],
      },
    });
  });

  it("returns a conflict for a stale expect", () => {
    const result = evaluateCommit(
      { ops: [{ op: "write", path: "a.md", content: "x", expect: 2 }] },
      {
        files: {
          "a.md": { version: 3, deleted: false, content_hash: contentHash("y"), commit_seq: 3, created_seq: 1 },
        },
        contents: {},
      },
      AGENT,
    );
    expect(result).toEqual({
      err: {
        status: "conflict",
        scope: "file",
        path: "a.md",
        expected: 2,
        current: { version: 3, deleted: false, content_hash: contentHash("y") },
      },
    });
  });

  it("applies explicit limits", () => {
    const result = evaluateCommit(
      { ops: [{ op: "write", path: "a.md", content: "xx", expect: "absent" }] },
      EMPTY_STATE,
      AGENT,
      { max_ops: 10, max_file_bytes: 1, max_commit_bytes: 100 },
    );
    expect("err" in result && result.err.status).toBe("too_large");
  });

  it("produces unified diffs", () => {
    expect(unifiedDiff("one\ntwo\n", "one\n2\n", "v1", "v2")).toBe("--- v1\n+++ v2\n@@ -1,2 +1,2 @@\n one\n-two\n+2\n");
  });
});

// Calls the real WASM module through src/core.ts, so these tests fail if the
// TypeScript types and the Rust serde shapes drift apart.

import { describe, expect, it } from "vitest";

import {
  contentHash,
  coreVersion,
  decodeBlob,
  encodeBlob,
  evaluateCommit,
  normalizePath,
  normalizePrefix,
  unifiedDiff,
} from "../src/core";
import type { Caller, StateView } from "../src/types";

const AGENT: Caller = { identity: "agent-1", kind: "agent", admin: false, paths: ["**"] };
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

  it("normalizes prefixes", () => {
    expect(normalizePrefix("talks")).toEqual({ ok: "talks/" });
    expect(normalizePrefix("talks/")).toEqual({ ok: "talks/" });
    expect(normalizePrefix("")).toEqual({ ok: "" });
  });

  it("encodes blobs: raw up to 1 KiB, deflate above when smaller", () => {
    const small = encodeBlob("héllo");
    expect(small).toEqual({ bytes: new TextEncoder().encode("héllo"), compressed: false, size: 6 });

    const text = "Così è la follia. 🎻\n".repeat(200);
    const large = encodeBlob(text);
    expect(large.compressed).toBe(true);
    expect(large.size).toBe(new TextEncoder().encode(text).length);
    expect(large.bytes.length).toBeLessThan(large.size);
    expect(decodeBlob(large.bytes, true)).toBe(text);
    expect(decodeBlob(small.bytes, false)).toBe("héllo");
  });

  it("throws on corrupt blobs", () => {
    expect(() => decodeBlob(new Uint8Array([0xff, 0xff, 0xff]), true)).toThrow();
  });
});

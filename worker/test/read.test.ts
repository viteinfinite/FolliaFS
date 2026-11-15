import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ReadResult } from "../src/ops/read";
import { ADMIN_TOKEN, BASE_URL, connect, stubFor, uniqueFolder } from "./helpers";

/** Forty numbered lines: large enough that a one-line change diffs small. */
const LONG_FILE = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of a long talk about files.`).join("\n") + "\n";

describe("snapshot reads (at_seq)", () => {
  it("returns every file as of one commit, tombstones included", async () => {
    const client = await connect();
    const folder = uniqueFolder("snapshot");
    const a = `${folder}/a.md`;
    const b = `${folder}/b.md`;
    const s1 = (await client.commit({ ops: [{ op: "write", path: a, content: "a1", expect: "absent" }] })).seq;
    const s2 = (await client.commit({ ops: [{ op: "write", path: b, content: "b1", expect: "absent" }] })).seq;
    const s3 = (await client.commit({ ops: [{ op: "write", path: a, content: "a2", expect: 1 }] })).seq;
    const s4 = (await client.commit({ ops: [{ op: "delete", path: b, expect: 1 }] })).seq;
    const s5 = (await client.commit({ ops: [{ op: "write", path: b, content: "b3", expect: "absent" }] })).seq;

    const at = async (seq: number) => (await client.ok("read", { paths: [a, b], at_seq: seq })) as ReadResult;

    expect(await at(s1 - 1)).toEqual({
      files: [
        { path: a, status: "not_found" },
        { path: b, status: "not_found" },
      ],
      epoch: 1,
      head_seq: s5,
      at_seq: s1 - 1,
    });
    expect((await at(s1)).files).toMatchObject([{ path: a, version: 1, content: "a1" }, { path: b, status: "not_found" }]);
    expect((await at(s2)).files).toMatchObject([{ version: 1, content: "a1" }, { version: 1, content: "b1" }]);
    expect((await at(s3)).files).toMatchObject([{ version: 2, content: "a2" }, { version: 1, content: "b1" }]);
    expect((await at(s4)).files).toEqual([
      { path: a, version: 2, content_hash: expect.any(String), content: "a2" },
      { path: b, status: "not_found", version: 2 },
    ]);
    expect((await at(s5)).files).toMatchObject([{ version: 2, content: "a2" }, { version: 3, content: "b3" }]);
    client.close();
  });

  it("rejects an at_seq outside 0..head, and conditions on a snapshot", async () => {
    const client = await connect();
    const head = (await client.list("")).head_seq;
    for (const atSeq of [head + 1, -1, 1.5, "1"]) {
      expect((await client.fails("read", { paths: ["a.md"], at_seq: atSeq })).status, String(atSeq)).toBe("invalid");
    }
    expect((await client.ok("read", { paths: ["a.md"], at_seq: head })) as ReadResult).toMatchObject({ at_seq: head });
    expect((await client.fails("read", { paths: [{ path: "a.md", if_hash: "h" }], at_seq: 0 })).status).toBe("invalid");
    expect((await client.fails("read", { paths: [{ path: "a.md", since_version: 1 }], at_seq: 0 })).status).toBe(
      "invalid",
    );
    client.close();
  });

  it("is snapshot_expired from an old epoch, never current content", async () => {
    const namespace = "epoch-8";
    const before = await connect(namespace);
    const seq = (await before.commit({ ops: [{ op: "write", path: "a.md", content: "old", expect: "absent" }] })).seq;
    const bumped = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/bump-epoch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(bumped.status).toBe(200);

    const client = await connect(namespace);
    const error = await client.fails("read", { paths: ["a.md"], at_seq: seq, epoch: 1 });
    expect(error).toMatchObject({ status: "snapshot_expired", epoch: 2, history_floor_seq: 0 });
    const batch = await client.ok("batch", { requests: [{ op: "read", paths: ["a.md"], at_seq: seq, epoch: 1 }] });
    expect(batch).toMatchObject({ results: [{ error: { status: "snapshot_expired" } }] });
    // In the current epoch, the same snapshot is served.
    expect(await client.ok("read", { paths: ["a.md"], at_seq: seq, epoch: 2 })).toMatchObject({
      files: [{ content: "old" }],
    });
    client.close();
  });

  it("is snapshot_expired below the history floor", async () => {
    const namespace = "epoch-9";
    const client = await connect(namespace);
    for (const content of ["one", "two", "three"]) {
      await client.commit({ ops: [{ op: "write", path: `${content}.md`, content, expect: "absent" }] });
    }
    await runInDurableObject(stubFor(namespace), (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '2' WHERE key = 'history_floor_seq'");
    });
    expect(await client.fails("read", { paths: ["one.md"], at_seq: 1 })).toMatchObject({
      status: "snapshot_expired",
      history_floor_seq: 2,
    });
    expect(await client.ok("read", { paths: ["one.md"], at_seq: 2 })).toMatchObject({ files: [{ content: "one" }] });
    client.close();
  });
});

describe("conditional reads (if_hash)", () => {
  it("answers not_modified without content when the hash matches", async () => {
    const client = await connect();
    const path = `${uniqueFolder("if-hash")}/a.md`;
    const created = await client.commit({ ops: [{ op: "write", path, content: "same", expect: "absent" }] });
    const hash = created.files[0].content_hash;

    const result = (await client.ok("read", {
      paths: [{ path, if_hash: hash }, { path, if_hash: "stale" }, path, { path: `${path}.missing`, if_hash: hash }],
    })) as ReadResult;
    expect(result.files).toEqual([
      { path, status: "not_modified", version: 1, content_hash: hash },
      { path, version: 1, content_hash: hash, content: "same" },
      { path, version: 1, content_hash: hash, content: "same" },
      { path: `${path}.missing`, status: "not_found" },
    ]);
    expect((await client.fails("read", { paths: [{ path, if_hash: 1 }] })).status).toBe("invalid");
    expect((await client.fails("read", { paths: [{ if_hash: "x" }] })).status).toBe("invalid");
    client.close();
  });
});

describe("delta reads (since_version)", () => {
  it("sends a diff for a small change to a large file", async () => {
    const client = await connect();
    const path = `${uniqueFolder("delta")}/talk.md`;
    await client.commit({ ops: [{ op: "write", path, content: LONG_FILE, expect: "absent" }] });
    const edited = await client.commit({
      ops: [{ op: "edit", path, old: "Line 20 of a long talk", new: "Line twenty of a long talk", expect: 1 }],
    });

    const [file] = ((await client.ok("read", { paths: [{ path, since_version: 1 }] })) as ReadResult).files;
    expect(file).toEqual({
      path,
      version: 2,
      content_hash: edited.files[0].content_hash,
      base_version: 1,
      diff: expect.stringContaining(`--- ${path}@v1\n+++ ${path}@v2\n`),
    });
    if (!("diff" in file)) {
      throw new Error("expected a delta");
    }
    expect(file.diff).toContain("-Line 20 of a long talk");
    expect(file.diff).toContain("+Line twenty of a long talk");
    client.close();
  });

  it("sends full content when the diff is not under 40% of the file", async () => {
    const client = await connect();
    const path = `${uniqueFolder("rewrite")}/talk.md`;
    await client.commit({ ops: [{ op: "write", path, content: LONG_FILE, expect: "absent" }] });
    await client.commit({ ops: [{ op: "write", path, content: LONG_FILE.toUpperCase(), expect: 1 }] });
    const [file] = ((await client.ok("read", { paths: [{ path, since_version: 1 }] })) as ReadResult).files;
    expect(file).toEqual({ path, version: 2, content_hash: expect.any(String), content: LONG_FILE.toUpperCase() });

    // A short file: even a one-line diff is larger than 40% of it.
    const small = `${path}.small`;
    await client.commit({ ops: [{ op: "write", path: small, content: "one\n", expect: "absent" }] });
    await client.commit({ ops: [{ op: "write", path: small, content: "two\n", expect: 1 }] });
    const [smallFile] = ((await client.ok("read", { paths: [{ path: small, since_version: 1 }] })) as ReadResult).files;
    expect(smallFile).toMatchObject({ version: 2, content: "two\n" });
    client.close();
  });

  it("is not_modified at the current version, and full content from versions not in history", async () => {
    const client = await connect();
    const path = `${uniqueFolder("since")}/talk.md`;
    await client.commit({ ops: [{ op: "write", path, content: LONG_FILE, expect: "absent" }] });
    await client.commit({ ops: [{ op: "delete", path, expect: 1 }] });
    const recreated = await client.commit({ ops: [{ op: "write", path, content: LONG_FILE, expect: "absent" }] });
    const hash = recreated.files[0].content_hash;

    const result = (await client.ok("read", {
      paths: [
        { path, since_version: 3 },
        { path, since_version: 2 },
        { path, since_version: 99 },
        { path: `${path}.missing`, since_version: 1 },
      ],
    })) as ReadResult;
    expect(result.files).toEqual([
      { path, status: "not_modified", version: 3, content_hash: hash },
      // Version 2 is the tombstone: there is nothing to diff from.
      { path, version: 3, content_hash: hash, content: LONG_FILE },
      { path, version: 3, content_hash: hash, content: LONG_FILE },
      { path: `${path}.missing`, status: "not_found" },
    ]);
    for (const since of [-1, 1.5, "1"]) {
      expect((await client.fails("read", { paths: [{ path, since_version: since }] })).status).toBe("invalid");
    }
    client.close();
  });
});

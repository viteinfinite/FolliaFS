import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { asFileConflict, connect, HUMAN_TOKEN, stubFor, uniqueFolder } from "./helpers";

const TALK = "---\ntitle: My talk\nspeaker: Simone\n---\n\nAn abstract about files.\nIt has three lines.\nThe end.\n";

describe("UC1.3: an agent and a human edit the same talk", () => {
  it("lets the first edit win and gives the second a diff and the commits", async () => {
    const path = `${uniqueFolder("talks")}/2026-12-my-talk.md`;
    const agent = await connect();
    const human = await connect("test", HUMAN_TOKEN);
    await agent.commit({ ops: [{ op: "write", path, content: TALK, expect: "absent" }], message: "draft" });

    const [agentView] = (await agent.read(path)).files;
    const [humanView] = (await human.read(path)).files;
    expect(agentView).toMatchObject({ version: 1 });
    expect(humanView).toMatchObject({ version: 1 });

    const humanCommit = await human.commit({
      ops: [{ op: "edit", path, old: "An abstract about files.", new: "An abstract about shared files.", expect: 1 }],
      message: "fix abstract",
    });
    expect(humanCommit.files).toEqual([
      { path, version: 2, deleted: false, content_hash: expect.any(String) },
    ]);

    const error = await agent.fails("commit", {
      ops: [{ op: "edit", path, old: "The end.", new: "Thanks!", expect: 1 }],
    });
    const conflict = asFileConflict(error);
    expect(conflict).toMatchObject({
      status: "conflict",
      scope: "file",
      path,
      expected: 1,
      current: { version: 2, deleted: false },
      current_version: 2,
      current_hash: humanCommit.files[0].content_hash,
    });
    expect(conflict.diff).toContain(`--- ${path}@v1`);
    expect(conflict.diff).toContain(`+++ ${path}@v2`);
    expect(conflict.diff).toContain("-An abstract about files.");
    expect(conflict.diff).toContain("+An abstract about shared files.");
    expect(conflict.commits).toEqual([
      {
        seq: humanCommit.seq,
        author: "test-human",
        kind: "human",
        message: "fix abstract",
        created_at: expect.any(Number),
        version: 2,
      },
    ]);
    expect(await agent.content(path)).toContain("shared files");
    expect(await agent.content(path)).toContain("The end.");
    agent.close();
    human.close();
  });
});

describe("create, delete and recreate", () => {
  it("creates absent files and refuses to create over a live one", async () => {
    const path = `${uniqueFolder("create")}/a.md`;
    const client = await connect();
    const created = await client.commit({ ops: [{ op: "write", path, content: "one", expect: "absent" }] });
    expect(created.files).toEqual([{ path, version: 1, deleted: false, content_hash: expect.any(String) }]);

    const conflict = asFileConflict(
      await client.fails("commit", { ops: [{ op: "write", path, content: "two", expect: "absent" }] }),
    );
    expect(conflict).toMatchObject({ expected: "absent", current_version: 1, diff: null, content: "one" });
    expect(conflict.commits.map((commit) => commit.version)).toEqual([1]);
    client.close();
  });

  it("tombstones on delete, keeps the version, and continues it on recreate", async () => {
    const path = `${uniqueFolder("delete")}/a.md`;
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content: "one\n", expect: "absent" }] });
    const deleted = await client.commit({ ops: [{ op: "delete", path, expect: 1 }] });
    expect(deleted.files).toEqual([{ path, version: 2, deleted: true, content_hash: null }]);
    expect((await client.read(path)).files).toEqual([{ path, status: "not_found", version: 2 }]);

    // A stale writer that still holds v1 fails, with a diff to the empty file.
    const stale = asFileConflict(
      await client.fails("commit", { ops: [{ op: "write", path, content: "mine\n", expect: 1 }] }),
    );
    expect(stale).toMatchObject({ current: { version: 2, deleted: true }, current_version: 2, current_hash: null });
    expect(stale.diff).toContain("-one");
    expect(stale.commits.map((commit) => commit.version)).toEqual([2]);

    const recreated = await client.commit({ ops: [{ op: "write", path, content: "again\n", expect: "absent" }] });
    expect(recreated.files[0]).toMatchObject({ version: 3, deleted: false });
    expect((await client.read(path)).files[0]).toMatchObject({ version: 3, content: "again\n" });

    // Tombstones keep their previous content hash in `files`, and history
    // records them with a NULL hash.
    const rows = await runInDurableObject(stubFor("test"), (_instance, state) =>
      state.storage.sql
        .exec("SELECT version, content_hash FROM file_versions WHERE path = ? ORDER BY version", path)
        .toArray(),
    );
    expect(rows.map((row) => row.content_hash === null)).toEqual([false, true, false]);
    client.close();
  });

  it("reports missing paths as not_found without a version", async () => {
    const client = await connect();
    const path = `${uniqueFolder("missing")}/nope.md`;
    expect((await client.read(path)).files).toEqual([{ path, status: "not_found" }]);
    client.close();
  });

  it("refuses writes without expect", async () => {
    const client = await connect();
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: `${uniqueFolder("noexpect")}/a`, content: "x" }],
    });
    expect(error.status).toBe("invalid");
    client.close();
  });

  it("records the commit author, kind and message", async () => {
    const client = await connect("test", HUMAN_TOKEN);
    const result = await client.commit({
      ops: [{ op: "write", path: `${uniqueFolder("author")}/a`, content: "x", expect: "absent" }],
      message: "hello",
      idempotency_key: "ignored-for-now",
    });
    const row = await runInDurableObject(stubFor("test"), (_instance, state) =>
      state.storage.sql.exec("SELECT author, kind, message, epoch FROM commits WHERE seq = ?", result.seq).one(),
    );
    expect(row).toEqual({ author: "test-human", kind: "human", message: "hello", epoch: 1 });
    client.close();
  });
});

describe("UC2: prices and catalog in one commit", () => {
  it("writes nothing when one read precondition is stale", async () => {
    const folder = uniqueFolder("data");
    const prices = `${folder}/prices.json`;
    const catalog = `${folder}/catalog.json`;
    const agent = await connect();
    const human = await connect("test", HUMAN_TOKEN);
    await agent.commit({
      ops: [
        { op: "write", path: prices, content: '{"tea":3}', expect: "absent" },
        { op: "write", path: catalog, content: '{"tea":"Green tea"}', expect: "absent" },
      ],
    });

    // A teammate fixes the catalog description meanwhile.
    await human.commit({ ops: [{ op: "write", path: catalog, content: '{"tea":"Green tea, organic"}', expect: 1 }] });
    const before = await agent.list(folder);

    const error = await agent.fails("commit", {
      ops: [
        { op: "write", path: prices, content: '{"tea":3,"coffee":4}', expect: 1 },
        { op: "patch", path: catalog, ops: [{ op: "add", path: "/coffee", value: "Coffee" }], expect: 2 },
      ],
      reads: [{ path: catalog, version: 1 }],
    });
    expect(asFileConflict(error)).toMatchObject({ path: catalog, expected: 1, current_version: 2 });

    const after = await agent.list(folder);
    expect(after).toEqual(before);
    expect(await agent.content(prices)).toBe('{"tea":3}');
    agent.close();
    human.close();
  });
});

describe("edit operations", () => {
  it("checks regex_replace match counts", async () => {
    const path = `${uniqueFolder("regex")}/deck.html`;
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content: "<h1>A</h1><h1>B</h1>", expect: "absent" }] });

    const error = await client.fails("commit", {
      ops: [{ op: "regex_replace", path, pattern: "<h1>", replacement: "<h2>", expect: 1, expect_matches: 1 }],
    });
    expect(error).toMatchObject({ status: "match_count", path, expected: 1, found: 2 });

    await client.commit({
      ops: [{ op: "regex_replace", path, pattern: "<(/?)h1>", replacement: "<${1}h2>", expect: 1, expect_matches: 4 }],
    });
    expect(await client.content(path)).toBe("<h2>A</h2><h2>B</h2>");
    client.close();
  });

  it("fails a JSON Patch whose test op does not match", async () => {
    const path = `${uniqueFolder("patch")}/prices.json`;
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content: '{"tea":3}', expect: "absent" }] });
    const error = await client.fails("commit", {
      ops: [
        {
          op: "patch",
          path,
          ops: [
            { op: "test", path: "/tea", value: 4 },
            { op: "replace", path: "/tea", value: 5 },
          ],
          expect: 1,
        },
      ],
    });
    expect(error).toEqual({ status: "conflict", scope: "patch_test", path, pointer: "/tea" });
    expect((await client.read(path)).files[0]).toMatchObject({ version: 1, content: '{"tea":3}' });
    client.close();
  });

  it("keeps key order when patching", async () => {
    const path = `${uniqueFolder("order")}/catalog.json`;
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content: '{"zebra":1,"apple":2}', expect: "absent" }] });
    await client.commit({
      ops: [{ op: "patch", path, ops: [{ op: "add", path: "/mango", value: 3 }], expect: 1 }],
    });
    expect(Object.keys(JSON.parse(await client.content(path)))).toEqual(["zebra", "apple", "mango"]);
    client.close();
  });

  it("moves a file: tombstones the source, keeps the content, continues the target version", async () => {
    const folder = uniqueFolder("move");
    const from = `${folder}/a.md`;
    const to = `${folder}/b.md`;
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path: from, content: "content", expect: "absent" }] });
    await client.commit({ ops: [{ op: "write", path: to, content: "old b", expect: "absent" }] });
    await client.commit({ ops: [{ op: "delete", path: to, expect: 1 }] });

    const moved = await client.commit({ ops: [{ op: "move", from, to, expect_from: 1, expect_to: "absent" }] });
    expect(moved.files).toEqual([
      { path: from, version: 2, deleted: true, content_hash: null },
      { path: to, version: 3, deleted: false, content_hash: expect.any(String) },
    ]);
    expect((await client.read(from, to)).files).toEqual([
      { path: from, status: "not_found", version: 2 },
      { path: to, version: 3, content_hash: moved.files[1].content_hash, content: "content" },
    ]);
    client.close();
  });
});

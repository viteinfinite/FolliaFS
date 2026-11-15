import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { BlameResult } from "../src/ops/blame";
import type { CommitResult } from "../src/ops/commit";
import type { LogResult } from "../src/ops/log";
import type { ReadResult } from "../src/ops/read";
import { asFileConflict, type Client, connect, HUMAN_TOKEN, newKey, READER_TOKEN, stubFor, uniqueFolder } from "./helpers";

// Each test that depends on a namespace's whole commit list uses its own
// `audit-N` namespace (see vitest.config.ts); the others use a unique
// folder in `test`.

async function setHistoryFloor(namespace: string, seq: number): Promise<void> {
  await runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'history_floor_seq'", String(seq));
  });
}

async function log(client: Client, args: Record<string, unknown> = {}): Promise<LogResult> {
  return (await client.ok("log", args)) as LogResult;
}

async function blame(client: Client, args: Record<string, unknown>): Promise<BlameResult> {
  return (await client.ok("blame", args)) as BlameResult;
}

async function revert(client: Client, args: Record<string, unknown>): Promise<CommitResult> {
  return (await client.ok("revert", { idempotency_key: newKey(), ...args })) as CommitResult;
}

async function write(client: Client, path: string, content: string, expect: number | "absent"): Promise<number> {
  return (await client.commit({ ops: [{ op: "write", path, content, expect }] })).seq;
}

/** The current state of a path: its content, or "absent". */
async function stateOf(client: Client, path: string): Promise<string> {
  const [file] = ((await client.ok("read", { paths: [path] })) as ReadResult).files;
  return "content" in file ? file.content : "absent";
}

describe("log", () => {
  it("lists commits newest first with their files, and pages", async () => {
    const client = await connect("audit-1");
    const s1 = (await client.commit({ ops: [{ op: "write", path: "a.md", content: "a1", expect: "absent" }], message: "one" })).seq;
    const s2 = (
      await client.commit({
        ops: [
          { op: "write", path: "b.md", content: "b1", expect: "absent" },
          { op: "write", path: "a.md", content: "a2", expect: 1 },
        ],
        message: "two",
      })
    ).seq;
    const s3 = (await client.commit({ ops: [{ op: "delete", path: "a.md", expect: 2 }], message: "three" })).seq;

    const all = await log(client);
    expect(all).toMatchObject({ next_before_seq: null, history_floor_seq: 0, head_seq: s3, epoch: 1 });
    expect(all.commits).toEqual([
      {
        seq: s3,
        author: "test-agent",
        kind: "agent",
        message: "three",
        created_at: expect.any(Number),
        reverts_seq: null,
        files: [{ path: "a.md", version: 3, deleted: true }],
      },
      {
        seq: s2,
        author: "test-agent",
        kind: "agent",
        message: "two",
        created_at: expect.any(Number),
        reverts_seq: null,
        files: [
          { path: "a.md", version: 2, deleted: false },
          { path: "b.md", version: 1, deleted: false },
        ],
      },
      {
        seq: s1,
        author: "test-agent",
        kind: "agent",
        message: "one",
        created_at: expect.any(Number),
        reverts_seq: null,
        files: [{ path: "a.md", version: 1, deleted: false }],
      },
    ]);

    const first = await log(client, { limit: 2 });
    expect(first.commits.map((commit) => commit.seq)).toEqual([s3, s2]);
    expect(first.next_before_seq).toBe(s2);
    const second = await log(client, { limit: 2, before_seq: first.next_before_seq });
    expect(second.commits.map((commit) => commit.seq)).toEqual([s1]);
    expect(second.next_before_seq).toBeNull();
    client.close();
  });

  it("filters by path and by prefix", async () => {
    const client = await connect("audit-2");
    const s1 = (
      await client.commit({
        ops: [
          { op: "write", path: "talks/a.md", content: "a", expect: "absent" },
          { op: "write", path: "notes/n.md", content: "n", expect: "absent" },
        ],
      })
    ).seq;
    const s2 = await write(client, "notes/n.md", "n2", 1);
    const s3 = await write(client, "talks/b.md", "b", "absent");

    const byPath = await log(client, { path: "notes/n.md" });
    expect(byPath.path).toBe("notes/n.md");
    expect(byPath.commits.map((commit) => [commit.seq, commit.files])).toEqual([
      [s2, [{ path: "notes/n.md", version: 2, deleted: false }]],
      [s1, [{ path: "notes/n.md", version: 1, deleted: false }]],
    ]);

    const byPrefix = await log(client, { prefix: "talks" });
    expect(byPrefix.prefix).toBe("talks/");
    expect(byPrefix.commits.map((commit) => [commit.seq, commit.files.map((file) => file.path)])).toEqual([
      [s3, ["talks/b.md"]],
      [s1, ["talks/a.md"]],
    ]);

    expect((await log(client, { prefix: "" })).commits).toHaveLength(3);
    expect((await log(client, { path: "nothing.md" })).commits).toEqual([]);
    client.close();
  });

  it("rejects bad arguments", async () => {
    const client = await connect();
    for (const args of [
      { path: "a.md", prefix: "a/" },
      { path: "../a.md" },
      { prefix: 3 },
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { before_seq: 0 },
      { before_seq: "3" },
    ]) {
      expect((await client.fails("log", args)).status, JSON.stringify(args)).toBe("invalid");
    }
    expect((await log(client, { limit: 500 })).commits.length).toBeLessThanOrEqual(500);
    client.close();
  });

  it("does not list commits below the history floor", async () => {
    const namespace = "audit-3";
    const client = await connect(namespace);
    await write(client, "a.md", "1", "absent");
    const s2 = await write(client, "a.md", "2", 1);
    const s3 = await write(client, "a.md", "3", 2);
    await setHistoryFloor(namespace, s2);

    const result = await log(client);
    expect(result.history_floor_seq).toBe(s2);
    expect(result.commits.map((commit) => commit.seq)).toEqual([s3, s2]);
    expect((await log(client, { path: "a.md" })).commits.map((commit) => commit.seq)).toEqual([s3, s2]);
    client.close();
  });
});

describe("blame", () => {
  it("attributes each line to the commit that introduced it", async () => {
    const namespace = "audit-4";
    const agent = await connect(namespace);
    const human = await connect(namespace, HUMAN_TOKEN);
    const s1 = await write(agent, "talk.md", "title\nintro\nend\n", "absent");
    const s2 = (await human.commit({ ops: [{ op: "edit", path: "talk.md", old: "intro\n", new: "a better intro\n", expect: 1 }] })).seq;
    const s3 = await write(agent, "talk.md", "title\na better intro\nend\nfooter\n", 2);

    const result = await blame(agent, { path: "talk.md" });
    expect(result).toMatchObject({ path: "talk.md", version: 3, at_seq: s3, truncated: false, history_floor_seq: 0, epoch: 1 });
    expect(result.lines.map(({ seq, author, line }) => [seq, author, line])).toEqual([
      [s1, "test-agent", "title"],
      [s2, "test-human", "a better intro"],
      [s1, "test-agent", "end"],
      [s3, "test-agent", "footer"],
    ]);
    expect(result.lines[0].created_at).toEqual(expect.any(Number));

    const before = await blame(agent, { path: "talk.md", at_seq: s2 });
    expect(before.version).toBe(2);
    expect(before.lines.map((line) => line.line)).toEqual(["title", "a better intro", "end"]);
    agent.close();
    human.close();
  });

  it("starts a recreated file's history at its recreation", async () => {
    const client = await connect();
    const path = `${uniqueFolder("blame")}/a.md`;
    await write(client, path, "same\nold\n", "absent");
    await client.commit({ ops: [{ op: "delete", path, expect: 1 }] });
    const s3 = await write(client, path, "same\nnew\n", "absent");

    const result = await blame(client, { path });
    expect(result.version).toBe(3);
    expect(result.truncated).toBe(false);
    expect(result.lines.map((line) => line.seq)).toEqual([s3, s3]);
    client.close();
  });

  it("is not_found for a missing or deleted file, and invalid without a path", async () => {
    const client = await connect();
    const path = `${uniqueFolder("blame")}/gone.md`;
    expect(await client.fails("blame", { path })).toEqual({ status: "not_found", path });
    const s1 = await write(client, path, "x\n", "absent");
    await client.commit({ ops: [{ op: "delete", path, expect: 1 }] });
    expect((await client.fails("blame", { path })).status).toBe("not_found");
    expect((await blame(client, { path, at_seq: s1 })).lines).toEqual([
      { seq: s1, author: "test-agent", created_at: expect.any(Number), line: "x" },
    ]);
    expect((await client.fails("blame", {})).status).toBe("invalid");
    expect((await client.fails("blame", { path, at_seq: 1e12 })).status).toBe("invalid");
    client.close();
  });

  it("stops at the history floor and says truncated", async () => {
    const namespace = "audit-5";
    const client = await connect(namespace);
    const s1 = await write(client, "a.md", "one\n", "absent");
    const s2 = await write(client, "a.md", "one\ntwo\n", 1);
    const s3 = await write(client, "a.md", "one\ntwo\nthree\n", 2);
    await setHistoryFloor(namespace, s2);

    // The version live at the floor (s2) is the oldest one walked: "one",
    // really from s1, is attributed to it.
    const result = await blame(client, { path: "a.md" });
    expect(result.truncated).toBe(true);
    expect(result.lines.map((line) => [line.seq, line.line])).toEqual([
      [s2, "one"],
      [s2, "two"],
      [s3, "three"],
    ]);
    expect((await client.fails("blame", { path: "a.md", at_seq: s1 })).status).toBe("snapshot_expired");
    client.close();
  });
});

describe("revert", () => {
  it("restores the content before an edit, as a new commit that records what it reverts", async () => {
    const namespace = "audit-6";
    const client = await connect(namespace);
    const human = await connect(namespace, HUMAN_TOKEN);
    await write(client, "a.md", "first\n", "absent");
    const s2 = await write(client, "a.md", "second\n", 1);

    const result = await revert(human, { seq: s2 });
    expect(result).toEqual({
      seq: s2 + 1,
      epoch: 1,
      files: [{ path: "a.md", version: 3, deleted: false, content_hash: expect.any(String) }],
      reverts_seq: s2,
    });
    expect(await stateOf(client, "a.md")).toBe("first\n");

    // The revert keeps its author's kind; reverts_seq says what it undid.
    const [latest, reverted] = (await log(client, { limit: 2 })).commits;
    expect(latest).toMatchObject({
      seq: s2 + 1,
      kind: "human",
      author: "test-human",
      message: `Revert #${s2}`,
      reverts_seq: s2,
    });
    expect(reverted).toMatchObject({ seq: s2, kind: "agent", reverts_seq: null });
    client.close();
    human.close();
  });

  it("deletes a created file and restores a deleted one", async () => {
    const client = await connect();
    const path = `${uniqueFolder("revert")}/a.md`;
    const created = await write(client, path, "hello\n", "absent");
    const deleted = (await client.commit({ ops: [{ op: "delete", path, expect: 1 }] })).seq;

    const restored = await revert(client, { seq: deleted, message: "bring it back" });
    expect(restored.files).toEqual([{ path, version: 3, deleted: false, content_hash: expect.any(String) }]);
    expect(restored.reverts_seq).toBe(deleted);
    expect(await stateOf(client, path)).toBe("hello\n");

    // Reverting the creation now conflicts: the file moved on since.
    const conflict = asFileConflict(await client.fails("revert", { seq: created, idempotency_key: newKey() }));
    expect(conflict).toMatchObject({ path, expected: 1, current_version: 3 });

    const recreated = await write(client, `${path}.new`, "new\n", "absent");
    expect((await revert(client, { seq: recreated })).files).toEqual([
      { path: `${path}.new`, version: 2, deleted: true, content_hash: null },
    ]);
    expect(await stateOf(client, `${path}.new`)).toBe("absent");
    client.close();
  });

  it("conflicts when a path it deleted was recreated and deleted again since", async () => {
    const client = await connect();
    const path = `${uniqueFolder("revert-redeleted")}/a.md`;
    await write(client, path, "original\n", "absent");
    const deleted = (await client.commit({ ops: [{ op: "delete", path, expect: 1 }] })).seq;
    const recreated = await write(client, path, "someone else's\n", "absent");
    const deletedAgain = (await client.commit({ ops: [{ op: "delete", path, expect: 3 }], message: "gone again" })).seq;

    // The path is a tombstone again, so `expect: "absent"` alone would pass;
    // it is at v4, not at the v2 tombstone commit `deleted` produced.
    const conflict = asFileConflict(await client.fails("revert", { seq: deleted, idempotency_key: newKey() }));
    expect(conflict).toMatchObject({
      path,
      expected: 2,
      current: { version: 4, deleted: true, content_hash: null },
      current_version: 4,
      current_hash: null,
      diff: null,
      content: null,
    });
    expect(conflict.commits.map((commit) => [commit.seq, commit.version])).toEqual([
      [recreated, 3],
      [deletedAgain, 4],
    ]);
    expect(await stateOf(client, path)).toBe("absent");
    client.close();
  });

  it("undoes a move and a directory move", async () => {
    const client = await connect();
    const folder = uniqueFolder("revert-move");
    const a = `${folder}/a.md`;
    const b = `${folder}/b.md`;
    await write(client, a, "moving\n", "absent");
    const moved = (await client.commit({ ops: [{ op: "move", from: a, to: b, expect_from: 1, expect_to: "absent" }] })).seq;
    await revert(client, { seq: moved });
    expect(await stateOf(client, a)).toBe("moving\n");
    expect(await stateOf(client, b)).toBe("absent");

    const from = `${folder}/dir/`;
    const to = `${folder}/moved/`;
    await client.commit({
      ops: [
        { op: "write", path: `${from}x.md`, content: "x\n", expect: "absent" },
        { op: "write", path: `${from}sub/y.md`, content: "y\n", expect: "absent" },
      ],
    });
    const listed = await client.list(from);
    const movedDir = (
      await client.commit({ ops: [{ op: "move_dir", from_prefix: from, to_prefix: to, expect_content_seq: listed.content_seq }] })
    ).seq;
    expect((await client.list(to)).entries).toHaveLength(2);

    const result = await revert(client, { seq: movedDir });
    expect(result.files).toHaveLength(4);
    expect(await stateOf(client, `${from}x.md`)).toBe("x\n");
    expect(await stateOf(client, `${from}sub/y.md`)).toBe("y\n");
    expect((await client.list(to)).entries).toEqual([]);
    client.close();
  });

  it("reverts a multi-file commit whole or limited to some paths", async () => {
    const client = await connect();
    const folder = uniqueFolder("revert-multi");
    const prices = `${folder}/prices.json`;
    const catalog = `${folder}/catalog.json`;
    await client.commit({
      ops: [
        { op: "write", path: prices, content: '{"tea": 3}', expect: "absent" },
        { op: "write", path: catalog, content: '{"tea": "Tea"}', expect: "absent" },
      ],
    });
    const both = (
      await client.commit({
        ops: [
          { op: "write", path: prices, content: '{"tea": 4}', expect: 1 },
          { op: "write", path: catalog, content: '{"tea": "Green tea"}', expect: 1 },
        ],
      })
    ).seq;

    const untouched = await client.fails("revert", { seq: both, paths: [`${folder}/other.json`], idempotency_key: newKey() });
    expect(untouched).toMatchObject({ status: "invalid", details: [`${folder}/other.json`] });

    const partial = await revert(client, { seq: both, paths: [prices] });
    expect(partial.files.map((file) => file.path)).toEqual([prices]);
    expect(await stateOf(client, prices)).toBe('{"tea": 3}');
    expect(await stateOf(client, catalog)).toBe('{"tea": "Green tea"}');

    // The rest of the commit can still be reverted on its own.
    await revert(client, { seq: both, paths: [catalog] });
    expect(await stateOf(client, catalog)).toBe('{"tea": "Tea"}');
    client.close();
  });

  it("conflicts with a diff when the file changed after the reverted commit", async () => {
    const namespace = "audit-7";
    const agent = await connect(namespace);
    const human = await connect(namespace, HUMAN_TOKEN);
    await write(agent, "a.md", "one\ntwo\n", "absent");
    const s2 = await write(agent, "a.md", "one\n2\n", 1);
    const s3 = (await human.commit({ ops: [{ op: "write", path: "a.md", content: "one\n2\nthree\n", expect: 2 }], message: "human" })).seq;

    const conflict = asFileConflict(await agent.fails("revert", { seq: s2, idempotency_key: newKey() }));
    expect(conflict).toMatchObject({ path: "a.md", expected: 2, current_version: 3 });
    expect(conflict.diff).toContain("+three");
    expect(conflict.commits).toMatchObject([{ seq: s3, author: "test-human", message: "human", version: 3 }]);
    expect((await log(agent, { limit: 1 })).commits[0].seq).toBe(s3);
    agent.close();
    human.close();
  });

  it("replays a retry with the same key and refuses a different payload", async () => {
    const namespace = "audit-8";
    const client = await connect(namespace);
    await write(client, "a.md", "1\n", "absent");
    const s2 = await write(client, "a.md", "2\n", 1);
    const key = newKey();

    const first = (await client.ok("revert", { seq: s2, idempotency_key: key })) as CommitResult;
    const again = (await client.ok("revert", { seq: s2, idempotency_key: key })) as CommitResult;
    expect(again).toEqual({ ...first, replayed: true });
    expect((await log(client)).head_seq).toBe(first.seq);

    const other = await client.fails("revert", { seq: s2, message: "different", idempotency_key: key });
    expect(other).toMatchObject({ status: "invalid", details: ["idempotency_key_reused"] });
    // A commit cannot reuse the revert's key either.
    const commit = await client.fails("commit", {
      ops: [{ op: "write", path: "b.md", content: "b", expect: "absent" }],
      idempotency_key: key,
    });
    expect(commit).toMatchObject({ status: "invalid", details: ["idempotency_key_reused"] });
    client.close();
  });

  it("reverts a revert", async () => {
    const client = await connect();
    const path = `${uniqueFolder("revert-twice")}/a.md`;
    await write(client, path, "kept\n", "absent");
    const edit = await write(client, path, "edited\n", 1);
    const undo = (await revert(client, { seq: edit })).seq;
    expect(await stateOf(client, path)).toBe("kept\n");
    const redo = await revert(client, { seq: undo });
    expect(redo.files).toMatchObject([{ path, version: 4 }]);
    expect(redo.reverts_seq).toBe(undo);
    expect(await stateOf(client, path)).toBe("edited\n");
    client.close();
  });

  it("is not_found, snapshot_expired, invalid or forbidden as appropriate", async () => {
    const namespace = "audit-9";
    const client = await connect(namespace);
    await write(client, "a.md", "1\n", "absent");
    const s2 = await write(client, "a.md", "2\n", 1);
    const s3 = await write(client, "a.md", "3\n", 2);

    expect(await client.fails("revert", { seq: s3 + 1, idempotency_key: newKey() })).toEqual({
      status: "not_found",
      message: `there is no commit #${s3 + 1}`,
      seq: s3 + 1,
    });
    for (const seq of [0, -1, 1.5, "2", undefined]) {
      expect((await client.fails("revert", { seq, idempotency_key: newKey() })).status, String(seq)).toBe("invalid");
    }
    expect((await client.fails("revert", { seq: s3 })).status).toBe("invalid");
    expect((await client.fails("revert", { seq: s3, paths: [], idempotency_key: newKey() })).status).toBe("invalid");

    await setHistoryFloor(namespace, s2);
    expect(await client.fails("revert", { seq: s2, idempotency_key: newKey() })).toMatchObject({
      status: "snapshot_expired",
      history_floor_seq: s2,
    });
    // The state before s3 (at s2) is still kept.
    await revert(client, { seq: s3 });
    expect(await stateOf(client, "a.md")).toBe("2\n");
    client.close();

    const reader = await connect("test", READER_TOKEN);
    expect((await reader.fails("revert", { seq: 1, idempotency_key: newKey() })).status).toBe("forbidden");
    reader.close();
  });
});

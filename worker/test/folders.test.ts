import { describe, expect, it } from "vitest";

import { asFileConflict, asFolderConflict, type Client, connect, HUMAN_TOKEN, uniqueFolder } from "./helpers";

async function create(client: Client, path: string, content = path): Promise<number> {
  return (await client.commit({ ops: [{ op: "write", path, content, expect: "absent" }] })).seq;
}

describe("list and folder sequences", () => {
  it("returns live entries in path order and the prefix's sequences", async () => {
    const folder = uniqueFolder("list");
    const client = await connect();
    const first = await create(client, `${folder}/b.md`, "bb");
    const second = await create(client, `${folder}/a.md`, "a");
    await create(client, `${folder}-sibling/x.md`);

    let listed = await client.list(`${folder}/`);
    expect(listed).toMatchObject({ prefix: `${folder}/`, membership_seq: second, content_seq: second });
    expect(listed.entries).toEqual([
      { path: `${folder}/a.md`, version: 1, size: 1, content_hash: expect.any(String) },
      { path: `${folder}/b.md`, version: 1, size: 2, content_hash: expect.any(String) },
    ]);
    expect(listed.head_seq).toBeGreaterThan(second);

    // A content edit moves content_seq only; a delete moves both and hides the entry.
    const edit = await client.commit({ ops: [{ op: "write", path: `${folder}/b.md`, content: "bbb", expect: 1 }] });
    listed = await client.list(folder);
    expect(listed).toMatchObject({ membership_seq: second, content_seq: edit.seq });
    const removal = await client.commit({ ops: [{ op: "delete", path: `${folder}/a.md`, expect: 1 }] });
    listed = await client.list(folder);
    expect(listed).toMatchObject({ membership_seq: removal.seq, content_seq: removal.seq });
    expect(listed.entries.map((entry) => entry.path)).toEqual([`${folder}/b.md`]);
    expect(first).toBeLessThan(second);
    client.close();
  });

  it("lists the root prefix", async () => {
    const client = await connect();
    const listed = await client.list("");
    expect(listed.prefix).toBe("");
    expect(listed.content_seq).toBe(listed.head_seq);
    client.close();
  });

  it("fails a stale membership_seq after a file is added, and lists the change", async () => {
    const folder = uniqueFolder("membership");
    const agent = await connect();
    const human = await connect("test", HUMAN_TOKEN);
    await create(agent, `${folder}/a.md`);
    const listed = await agent.list(folder);

    const added = await create(human, `${folder}/new.md`);

    const error = await agent.fails("commit", {
      ops: [{ op: "write", path: `${uniqueFolder("index")}/index.md`, content: "a", expect: "absent" }],
      folders: [{ prefix: folder, membership_seq: listed.membership_seq }],
    });
    const conflict = asFolderConflict(error);
    expect(conflict).toMatchObject({
      prefix: `${folder}/`,
      kind: "membership",
      expected_seq: listed.membership_seq,
      current_seq: added,
    });
    expect(conflict.changes).toEqual([{ path: `${folder}/new.md`, version: 1, deleted: false, commit_seq: added }]);
    agent.close();
    human.close();
  });

  it("keeps membership_seq valid across content edits, but not content_seq", async () => {
    const folder = uniqueFolder("content");
    const client = await connect();
    await create(client, `${folder}/a.md`);
    const listed = await client.list(folder);
    await client.commit({ ops: [{ op: "write", path: `${folder}/a.md`, content: "edited", expect: 1 }] });

    await client.commit({
      ops: [{ op: "write", path: `${uniqueFolder("ok")}/x`, content: "x", expect: "absent" }],
      folders: [{ prefix: folder, membership_seq: listed.membership_seq }],
    });
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: `${uniqueFolder("no")}/x`, content: "x", expect: "absent" }],
      folders: [{ prefix: folder, content_seq: listed.content_seq }],
    });
    expect(asFolderConflict(error)).toMatchObject({ kind: "content", changes: [{ path: `${folder}/a.md`, version: 2 }] });
    client.close();
  });
});

describe("file and folder collisions, through the real state loader", () => {
  it("refuses to create a file where a folder of live files exists", async () => {
    const folder = uniqueFolder("collide");
    const client = await connect();
    await create(client, `${folder}/talks/x.md`);
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: `${folder}/talks`, content: "file", expect: "absent" }],
    });
    expect(error).toEqual({
      status: "conflict",
      scope: "path_collision",
      path: `${folder}/talks`,
      existing: `${folder}/talks/x.md`,
    });
    client.close();
  });

  it("refuses to create a file under a live file", async () => {
    const folder = uniqueFolder("collide");
    const client = await connect();
    await create(client, `${folder}/talks/x.md`);
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: `${folder}/talks/x.md/y`, content: "nested", expect: "absent" }],
    });
    expect(error).toMatchObject({ scope: "path_collision", existing: `${folder}/talks/x.md` });
    client.close();
  });

  it("allows deleting a file and creating a folder in its place in one commit", async () => {
    const folder = uniqueFolder("collide");
    const client = await connect();
    await create(client, `${folder}/talks`);
    const result = await client.commit({
      ops: [
        { op: "delete", path: `${folder}/talks`, expect: 1 },
        { op: "write", path: `${folder}/talks/a.md`, content: "a", expect: "absent" },
      ],
    });
    expect(result.files.map((file) => [file.path, file.deleted])).toEqual([
      [`${folder}/talks`, true],
      [`${folder}/talks/a.md`, false],
    ]);
    client.close();
  });

  it("sees live files beyond the ones the same commit deletes", async () => {
    const folder = uniqueFolder("collide");
    const client = await connect();
    await create(client, `${folder}/talks/a.md`);
    await create(client, `${folder}/talks/b.md`);
    await create(client, `${folder}/talks/c.md`);

    // Deleting a and b still leaves c: creating the file `talks` must fail.
    const error = await client.fails("commit", {
      ops: [
        { op: "delete", path: `${folder}/talks/a.md`, expect: 1 },
        { op: "delete", path: `${folder}/talks/b.md`, expect: 1 },
        { op: "write", path: `${folder}/talks`, content: "file", expect: "absent" },
      ],
    });
    expect(error).toMatchObject({ scope: "path_collision", existing: `${folder}/talks/c.md` });

    // Once every live file goes, the file can be created.
    await client.commit({
      ops: [
        { op: "delete", path: `${folder}/talks/a.md`, expect: 1 },
        { op: "delete", path: `${folder}/talks/b.md`, expect: 1 },
        { op: "delete", path: `${folder}/talks/c.md`, expect: 1 },
        { op: "write", path: `${folder}/talks`, content: "file", expect: "absent" },
      ],
    });
    expect(await client.content(`${folder}/talks`)).toBe("file");
    client.close();
  });

  it("sees live files beyond the ones a move_dir in the same commit moves away", async () => {
    const folder = uniqueFolder("collide");
    const client = await connect();
    // `aaa/` sorts before `zzz.md`, so the first live rows under `talks/`
    // are the ones the move_dir takes away.
    await create(client, `${folder}/talks/aaa/1.md`);
    await create(client, `${folder}/talks/aaa/2.md`);
    await create(client, `${folder}/talks/zzz.md`);
    const listed = await client.list(`${folder}/talks/aaa`);
    const moveDir = {
      op: "move_dir",
      from_prefix: `${folder}/talks/aaa`,
      to_prefix: `${folder}/old`,
      expect_content_seq: listed.content_seq,
    };

    const error = await client.fails("commit", {
      ops: [moveDir, { op: "write", path: `${folder}/talks`, content: "file", expect: "absent" }],
    });
    expect(error).toMatchObject({ scope: "path_collision", existing: `${folder}/talks/zzz.md` });

    await client.commit({
      ops: [
        moveDir,
        { op: "delete", path: `${folder}/talks/zzz.md`, expect: 1 },
        { op: "write", path: `${folder}/talks`, content: "file", expect: "absent" },
      ],
    });
    expect(await client.content(`${folder}/talks`)).toBe("file");
    client.close();
  });
});

describe("move_dir", () => {
  it("moves every live file and leaves tombstones", async () => {
    const folder = uniqueFolder("movedir");
    const client = await connect();
    await create(client, `${folder}/src/a.md`, "A");
    await create(client, `${folder}/src/deep/b.md`, "B");
    await create(client, `${folder}/src/gone.md`, "G");
    await client.commit({ ops: [{ op: "delete", path: `${folder}/src/gone.md`, expect: 1 }] });
    const listed = await client.list(`${folder}/src`);

    const result = await client.commit({
      ops: [{ op: "move_dir", from_prefix: `${folder}/src`, to_prefix: `${folder}/dst`, expect_content_seq: listed.content_seq }],
    });
    expect(result.files.map((file) => [file.path, file.version, file.deleted])).toEqual([
      [`${folder}/src/a.md`, 2, true],
      [`${folder}/dst/a.md`, 1, false],
      [`${folder}/src/deep/b.md`, 2, true],
      [`${folder}/dst/deep/b.md`, 1, false],
    ]);
    expect((await client.list(`${folder}/src`)).entries).toEqual([]);
    expect((await client.read(`${folder}/dst/a.md`, `${folder}/dst/deep/b.md`, `${folder}/src/a.md`)).files).toEqual([
      expect.objectContaining({ content: "A" }),
      expect.objectContaining({ content: "B" }),
      { path: `${folder}/src/a.md`, status: "not_found", version: 2 },
    ]);
    client.close();
  });

  it("conflicts when a destination is a live file", async () => {
    const folder = uniqueFolder("movedir");
    const client = await connect();
    await create(client, `${folder}/src/a.md`, "A");
    await create(client, `${folder}/dst/a.md`, "already here");
    const listed = await client.list(`${folder}/src`);
    const error = await client.fails("commit", {
      ops: [{ op: "move_dir", from_prefix: `${folder}/src`, to_prefix: `${folder}/dst`, expect_content_seq: listed.content_seq }],
    });
    expect(asFileConflict(error)).toMatchObject({ path: `${folder}/dst/a.md`, expected: "absent", content: "already here" });
    expect(await client.content(`${folder}/src/a.md`)).toBe("A");
    client.close();
  });

  it("conflicts when the destination folder is a live file", async () => {
    const folder = uniqueFolder("movedir");
    const client = await connect();
    await create(client, `${folder}/src/a.md`, "A");
    await create(client, `${folder}/dst`, "a file");
    const listed = await client.list(`${folder}/src`);
    const error = await client.fails("commit", {
      ops: [{ op: "move_dir", from_prefix: `${folder}/src`, to_prefix: `${folder}/dst`, expect_content_seq: listed.content_seq }],
    });
    expect(error).toMatchObject({ scope: "path_collision", path: `${folder}/dst/a.md`, existing: `${folder}/dst` });
    client.close();
  });

  it("fails on a stale content_seq and lists what changed", async () => {
    const folder = uniqueFolder("movedir");
    const client = await connect();
    await create(client, `${folder}/src/a.md`, "A");
    const listed = await client.list(`${folder}/src`);
    const edit = await client.commit({ ops: [{ op: "write", path: `${folder}/src/a.md`, content: "A2", expect: 1 }] });
    const error = await client.fails("commit", {
      ops: [{ op: "move_dir", from_prefix: `${folder}/src`, to_prefix: `${folder}/dst`, expect_content_seq: listed.content_seq }],
    });
    expect(asFolderConflict(error)).toMatchObject({
      kind: "content",
      current_seq: edit.seq,
      changes: [{ path: `${folder}/src/a.md`, version: 2, deleted: false, commit_seq: edit.seq }],
    });
    client.close();
  });
});

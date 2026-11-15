import { describe, expect, it } from "vitest";

import type { BlameResult } from "../src/ops/blame";
import type { LogResult } from "../src/ops/log";
import { ADMIN_TOKEN, AGENT_TOKEN, connect, issueToken, put } from "./helpers";

// Path globs of issued tokens, enforced by the namespace for every op.

const FILES = {
  "talks/a.md": "a\n",
  "talks/b.md": "b\n",
  "deck/index.html": "<h1>deck</h1>\n",
  "notes/top.md": "top\n",
  "notes/sub/deep.md": "deep\n",
};

/** A namespace with FILES, and an agent token limited to `talks/**` and `notes/*.md`. */
async function scopedAgent(namespace: string): Promise<string> {
  await put(namespace, FILES, AGENT_TOKEN);
  const created = await issueToken(namespace, { name: "scoped", kind: "agent", paths: ["talks/**", "notes/*.md"] });
  return created.token;
}

describe("path globs", () => {
  it("limit reads, and fail a read naming any path outside them", async () => {
    const namespace = "cp8-20";
    const client = await connect(namespace, await scopedAgent(namespace));
    expect(await client.content("talks/a.md")).toBe("a\n");
    expect(await client.content("notes/top.md")).toBe("top\n");
    for (const paths of [["deck/index.html"], ["talks/a.md", "notes/sub/deep.md"], ["missing/x.md"]]) {
      expect((await client.fails("read", { paths })).status, paths.join()).toBe("forbidden");
    }
    const batch = (await client.ok("batch", {
      requests: [
        { op: "read", paths: ["talks/a.md"] },
        { op: "read", paths: ["deck/index.html"] },
      ],
    })) as { results: { result?: unknown; error?: { status: string } }[] };
    expect(batch.results[0].result).toBeDefined();
    expect(batch.results[1].error?.status).toBe("forbidden");
    client.close();
  });

  it("limit listings, and compute folder sequences over visible paths only", async () => {
    const namespace = "cp8-21";
    const client = await connect(namespace, await scopedAgent(namespace));
    const root = await client.list("");
    expect(root.entries.map((entry) => entry.path)).toEqual(["notes/top.md", "talks/a.md", "talks/b.md"]);
    expect((await client.list("deck")).entries).toEqual([]);

    // A commit outside the globs changes nothing the scoped token can see.
    await put(namespace, { "deck/other.html": "x" }, AGENT_TOKEN);
    const after = await client.list("");
    expect(after.membership_seq).toBe(root.membership_seq);
    expect(after.content_seq).toBe(root.content_seq);
    expect(after.head_seq).toBe(root.head_seq + 1);

    // So a commit based on that listing still passes its folder precondition.
    const result = await client.commit({
      ops: [{ op: "write", path: "talks/c.md", content: "c", expect: "absent" }],
      folders: [{ prefix: "", membership_seq: after.membership_seq }],
    });
    expect(result.files.map((file) => file.path)).toEqual(["talks/c.md"]);

    // And a visible change does fail it, listing only visible rows.
    const seen = await client.list("");
    await put(namespace, { "talks/d.md": "d", "deck/more.html": "y" }, AGENT_TOKEN);
    const conflict = await client.fails("commit", {
      ops: [{ op: "write", path: "talks/e.md", content: "e", expect: "absent" }],
      folders: [{ prefix: "", membership_seq: seen.membership_seq }],
    });
    expect(conflict).toMatchObject({ status: "conflict", scope: "folder" });
    const changes = (conflict as { changes: { path: string }[] }).changes.map((change) => change.path);
    expect(changes).toEqual(["talks/d.md"]);
    client.close();
  });

  it("limit commits: writes, moves, directory moves and read preconditions", async () => {
    const namespace = "cp8-22";
    const client = await connect(namespace, await scopedAgent(namespace));
    const refused = [
      [{ op: "write", path: "deck/x.html", content: "x", expect: "absent" }],
      [{ op: "write", path: "notes/sub/new.md", content: "x", expect: "absent" }],
      [{ op: "delete", path: "deck/index.html", expect: 1 }],
      [{ op: "move", from: "talks/a.md", to: "deck/a.md", expect_from: 1, expect_to: "absent" }],
      [{ op: "move", from: "deck/index.html", to: "talks/index.html", expect_from: 1, expect_to: "absent" }],
      // notes/ holds notes/sub/deep.md, which the token cannot see.
      [{ op: "move_dir", from_prefix: "notes/", to_prefix: "talks/notes/", expect_content_seq: 99 }],
    ];
    for (const ops of refused) {
      const error = await client.fails("commit", { ops });
      expect(error.status, JSON.stringify(ops)).toBe("forbidden");
    }
    const moveDir = await client.fails("commit", { ops: refused[5] });
    expect(JSON.stringify(moveDir)).not.toContain("deep.md");

    const readOutside = await client.fails("commit", {
      ops: [{ op: "write", path: "talks/z.md", content: "z", expect: "absent" }],
      reads: [{ path: "deck/index.html", version: 1 }],
    });
    expect(readOutside.status).toBe("forbidden");

    // Inside the globs, everything works, directory moves included.
    await client.commit({ ops: [{ op: "move", from: "talks/a.md", to: "talks/old/a.md", expect_from: 1, expect_to: "absent" }] });
    const listed = await client.list("talks/old");
    await client.commit({
      ops: [{ op: "move_dir", from_prefix: "talks/old/", to_prefix: "talks/archive/", expect_content_seq: listed.content_seq }],
    });
    expect(await client.content("talks/archive/a.md")).toBe("a\n");
    client.close();
  });

  it("limit log and blame to visible paths", async () => {
    const namespace = "cp8-23";
    const token = await scopedAgent(namespace);
    await put(namespace, { "deck/index.html": "<h1>v2</h1>\n" }, AGENT_TOKEN);
    await put(namespace, { "talks/a.md": "a2\n", "deck/index.html": "<h1>v3</h1>\n" }, AGENT_TOKEN);
    const client = await connect(namespace, token);

    const log = (await client.ok("log", {})) as LogResult;
    // Commit 1 (seed: talks and deck), 2 (deck only, hidden), 3 (talks and deck).
    expect(log.commits.map((commit) => commit.seq)).toEqual([3, 1]);
    expect(log.commits[0].files.map((file) => file.path)).toEqual(["talks/a.md"]);
    expect(log.commits[1].files.map((file) => file.path)).toEqual(["notes/top.md", "talks/a.md", "talks/b.md"]);
    const limited = (await client.ok("log", { limit: 1 })) as LogResult;
    expect(limited.commits.map((commit) => commit.seq)).toEqual([3]);
    expect(limited.next_before_seq).toBe(3);
    expect(((await client.ok("log", { prefix: "deck" })) as LogResult).commits).toEqual([]);
    expect((await client.fails("log", { path: "deck/index.html" })).status).toBe("forbidden");

    const blame = (await client.ok("blame", { path: "talks/a.md" })) as BlameResult;
    expect(blame.lines).toMatchObject([{ seq: 3, line: "a2" }]);
    expect((await client.fails("blame", { path: "deck/index.html" })).status).toBe("forbidden");
    client.close();
  });

  it("refuse a revert that reaches outside them", async () => {
    const namespace = "cp8-24";
    const token = await scopedAgent(namespace);
    const mixed = await put(namespace, { "talks/a.md": "a2\n", "deck/index.html": "<h1>v2</h1>\n" }, AGENT_TOKEN);
    const client = await connect(namespace, token);
    expect((await client.fails("revert", { seq: mixed.seq, idempotency_key: "r1" })).status).toBe("forbidden");
    expect(
      (await client.fails("revert", { seq: mixed.seq, paths: ["deck/index.html"], idempotency_key: "r2" })).status,
    ).toBe("forbidden");
    // A path the commit did not change, outside the globs: forbidden too, not "did not change".
    expect((await client.fails("revert", { seq: mixed.seq, paths: ["deck/nope.html"], idempotency_key: "r3" })).status).toBe(
      "forbidden",
    );
    const reverted = (await client.ok("revert", { seq: mixed.seq, paths: ["talks/a.md"], idempotency_key: "r4" })) as {
      files: { path: string }[];
    };
    expect(reverted.files.map((file) => file.path)).toEqual(["talks/a.md"]);
    client.close();
  });

  it("hide the other path of a path collision", async () => {
    const namespace = "cp8-25";
    await put(namespace, { "talks/x/secret.md": "s" }, AGENT_TOKEN);
    const narrow = await issueToken(namespace, { name: "narrow", kind: "agent", paths: ["talks/*"] });
    const client = await connect(namespace, narrow.token);
    const error = await client.fails("commit", { ops: [{ op: "write", path: "talks/x", content: "x", expect: "absent" }] });
    expect(error).toMatchObject({ status: "conflict", scope: "path_collision", existing: "" });
    client.close();
  });
});

describe(".follia/", () => {
  it("is admin-only for writes, whatever the globs, and readable when they allow it", async () => {
    const namespace = "cp8-26";
    await put(namespace, { ".follia/notes.md": "config" }, ADMIN_TOKEN);
    const agent = await issueToken(namespace, { name: "bot", kind: "agent" });
    const client = await connect(namespace, agent.token);
    expect(await client.content(".follia/notes.md")).toBe("config");
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: ".follia/rules.json", content: "{}", expect: "absent" }],
    });
    expect(error).toMatchObject({ status: "forbidden" });
    client.close();

    const nsAdmin = await issueToken(namespace, { name: "owner", kind: "human", admin: true });
    const adminClient = await connect(namespace, nsAdmin.token);
    await adminClient.commit({ ops: [{ op: "write", path: ".follia/other.md", content: "ok", expect: "absent" }] });
    adminClient.close();
  });
});

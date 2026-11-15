// Explicit rebase of an `edit` (contract point 7, CP10): applied over the
// caller's own commits only, listed in the result, never over a human or
// another identity, validated after.

import { describe, expect, it } from "vitest";

import { AGENT_TOKEN, ADMIN_TOKEN, asFileConflict, connect, HUMAN_TOKEN, issueToken, newKey, put } from "./helpers";

const TALK = "talks/a.md";

function edit(old: string, replacement: string, expect: number, rebase = true): Record<string, unknown> {
  return { op: "edit", path: TALK, old, new: replacement, expect, rebase };
}

describe("rebase: true on edit", () => {
  it("applies over the caller's own commits and lists them", async () => {
    const namespace = "cp10-12";
    await put(namespace, { [TALK]: "title\nintro\nbody\n" });
    const agent = await connect(namespace, AGENT_TOKEN);
    const own = await agent.commit({ ops: [edit("intro", "Intro", 1, false)] });

    // Still based on v1: the agent's own commit is in between.
    const result = await agent.commit({ ops: [edit("body", "Body", 1)] });
    expect(result.files).toEqual([expect.objectContaining({ path: TALK, version: 3 })]);
    expect(result.rebased).toEqual([{ path: TALK, from_version: 1, to_version: 2, over: [own.seq] }]);
    expect(await agent.content(TALK)).toBe("title\nIntro\nBody\n");

    // A commit that needed no rebase says nothing about it.
    const plain = await agent.commit({ ops: [edit("title", "Title", 3)] });
    expect(plain.rebased).toBeUndefined();
    agent.close();
  });

  it("replays the rebased result on a retry", async () => {
    const namespace = "cp10-13";
    await put(namespace, { [TALK]: "a b c" });
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [edit("a", "A", 1, false)] });
    const args = { ops: [edit("c", "C", 1)], idempotency_key: newKey() };
    const first = await agent.commit(args);
    const again = await agent.commit(args);
    expect(again).toEqual({ ...first, replayed: true });
    expect(again.rebased?.[0].over.length).toBe(1);
    agent.close();
  });

  it("conflicts when a human committed in between", async () => {
    const namespace = "cp10-14";
    await put(namespace, { [TALK]: "title\nintro\nbody\n" }, HUMAN_TOKEN);
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [edit("intro", "Intro", 1, false)] });
    const human = await connect(namespace, HUMAN_TOKEN);
    await human.commit({ ops: [edit("title", "Title", 2, false)] });

    const conflict = asFileConflict(await agent.fails("commit", { ops: [edit("body", "Body", 1)] }));
    expect(conflict).toMatchObject({ path: TALK, expected: 1, current_version: 3 });
    expect(conflict.rebase_refused).toMatch(/another identity/);
    expect(conflict.diff).toContain("+Title");
    expect(await agent.content(TALK)).toBe("Title\nIntro\nbody\n");
    agent.close();
    human.close();
  });

  it("never applies over a human commit, even the caller's own", async () => {
    const namespace = "cp10-15";
    await put(namespace, { [TALK]: "one two three" }, HUMAN_TOKEN);
    const human = await connect(namespace, HUMAN_TOKEN);
    await human.commit({ ops: [edit("one", "ONE", 1, false)] });
    const conflict = asFileConflict(await human.fails("commit", { ops: [edit("three", "THREE", 1)] }));
    expect(conflict.rebase_refused).toMatch(/human commit/);
    human.close();
  });

  it("conflicts when another agent identity committed in between", async () => {
    const namespace = "cp10-16";
    await put(namespace, { [TALK]: "one two three" });
    const issued = await issueToken(namespace, { name: "agent-two", kind: "agent" });
    const other = await connect(namespace, issued.token);
    await other.commit({ ops: [edit("one", "ONE", 1, false)] });
    const agent = await connect(namespace, AGENT_TOKEN);
    const conflict = asFileConflict(await agent.fails("commit", { ops: [edit("three", "THREE", 1)] }));
    expect(conflict.rebase_refused).toMatch(/another identity/);
    agent.close();
    other.close();
  });

  it("conflicts when the anchor no longer matches exactly once", async () => {
    const namespace = "cp10-17";
    await put(namespace, { [TALK]: "one two three" });
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [edit("two", "two two", 1, false)] });
    const twice = asFileConflict(await agent.fails("commit", { ops: [edit("two", "2", 1)] }));
    expect(twice.rebase_refused).toMatch(/matches 2 times/);
    const none = asFileConflict(await agent.fails("commit", { ops: [edit("four", "4", 1)] }));
    expect(none.rebase_refused).toMatch(/matches 0 times/);
    agent.close();
  });

  it("keeps the other ops of the commit strict", async () => {
    const namespace = "cp10-18";
    await put(namespace, { [TALK]: "one two three", "talks/b.md": "b" });
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [edit("one", "ONE", 1, false)] });
    await agent.commit({ ops: [{ op: "write", path: "talks/b.md", content: "B", expect: 1 }] });

    const error = asFileConflict(
      await agent.fails("commit", {
        ops: [edit("three", "THREE", 1), { op: "write", path: "talks/b.md", content: "b again", expect: 1 }],
      }),
    );
    expect(error.path).toBe("talks/b.md");
    expect(await agent.content(TALK)).toBe("ONE two three");
    agent.close();
  });

  it("validates the rebased content", async () => {
    const namespace = "cp10-19";
    await put(
      namespace,
      {
        ".follia/rules.json": JSON.stringify({ rules: [{ paths: ["data/*.json"], schema: ".follia/price.json" }] }),
        ".follia/price.json": JSON.stringify({ type: "object", properties: { price: { type: "number" } } }),
      },
      ADMIN_TOKEN,
    );
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [{ op: "write", path: "data/p.json", content: '{"price": 1, "name": "a"}', expect: "absent" }] });
    await agent.commit({ ops: [{ op: "edit", path: "data/p.json", old: '"a"', new: '"b"', expect: 1 }] });

    const error = await agent.fails("commit", {
      ops: [{ op: "edit", path: "data/p.json", old: "1", new: '"one"', expect: 1, rebase: true }],
    });
    expect(error).toMatchObject({ status: "invalid" });
    expect(error).toHaveProperty("errors");

    const ok = await agent.commit({
      ops: [{ op: "edit", path: "data/p.json", old: "1", new: "2", expect: 1, rebase: true }],
    });
    expect(ok.rebased?.[0]).toMatchObject({ path: "data/p.json", from_version: 1, to_version: 2 });
    expect(await agent.content("data/p.json")).toBe('{"price": 2, "name": "b"}');
    agent.close();
  });
});

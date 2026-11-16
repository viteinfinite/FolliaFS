// Outside writes into live sessions (CP15; spec "Live co-editing" points 5
// to 7 and 9): the session is saved before any outside write, which then
// runs its normal version check; an agent's `edit` whose anchor matches
// once merges over the humans' saves; writes that land reach the editors
// as Yjs updates made from a minimal diff; delete, move and revert end the
// session in the commit's own transaction. Helpers: live-helpers.ts.

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import type { CommitResult } from "../src/ops/commit";
import { ADMIN_TOKEN, AGENT_TOKEN, asFileConflict, type Client, connect, HUMAN_TOKEN, put, READER_TOKEN, stubFor } from "./helpers";
import {
  ABSTRACT,
  barrier,
  fileOf,
  type Frame,
  framesOf,
  liveRows,
  logOf,
  PATH,
  type Peer,
  twoEditors,
} from "./live-helpers";

/** The live and change frames a peer received from index `from` on, as short labels. */
function labels(peer: Peer, from: number): string[] {
  return peer.frames
    .slice(from)
    .filter((frame) => frame.op?.startsWith("live_") || frame.op === "change")
    .map((frame) => (frame.op === "change" ? `change ${String(frame.seq)}` : String(frame.op)));
}

/** A local edit the peer has made but not sent yet; returns the update to send later. */
function typeWithoutSending(peer: Peer, index: number, insert: string): Uint8Array {
  const before = Y.encodeStateVector(peer.doc);
  peer.doc.getText("content").insert(index, insert);
  return Y.encodeStateAsUpdate(peer.doc, before);
}

/** Both peers subscribe to the change stream, so change frames interleave with live frames. */
async function subscribeBoth(first: Peer, second: Peer): Promise<void> {
  await first.client.ok("subscribe", { prefix: "" });
  await second.client.ok("subscribe", { prefix: "" });
}

function closeAll(...clients: (Peer | Client)[]): void {
  for (const client of clients) {
    client.close();
  }
}

function lastFrame(peer: Peer, op: string): Frame | undefined {
  return framesOf(peer.frames, op).at(-1);
}

describe("save before an outside write", () => {
  it("saves the humans' typing first, so a whole-file write on the old version conflicts with its diff; the session goes on", async () => {
    const namespace = "live-41";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    await barrier(first.client);
    const seen = first.frames.length;
    const agent = await connect(namespace, AGENT_TOKEN);
    const error = await agent.fails("commit", {
      ops: [{ op: "write", path: PATH, content: "the agent's abstract\n", expect: 1 }],
    });
    const conflict = asFileConflict(error);
    expect(conflict.current_version).toBe(2);
    expect(conflict.diff).toContain("+Corelli: # La Follia");
    expect(conflict.commits).toMatchObject([{ author: "test-human", kind: "human" }]);

    await barrier(first.client);
    expect(labels(first, seen)).toEqual(["live_saved"]);
    expect(lastFrame(first, "live_saved")).toMatchObject({ version: 2, author: "test-human", session_id: first.sessionId });
    const rows = await liveRows(namespace);
    expect(rows.sessions).toMatchObject([{ session_id: first.sessionId, base_version: 2, dirty_since: null }]);
    // The session is still live: typing goes on in it.
    expect((await second.edit(0, 0, "Vivaldi, ")).error).toBeUndefined();
    closeAll(agent, first, second);
  });

  it("saves nothing for writes that cannot run: read-only tokens and other files", async () => {
    const namespace = "live-42";
    const { first, second } = await twoEditors(namespace);
    await put(namespace, { "talks/other.md": "other\n" });
    await first.edit(0, 0, "Corelli: ");
    const reader = await connect(namespace, READER_TOKEN);
    await reader.fails("commit", { ops: [{ op: "write", path: PATH, content: "x", expect: 1 }] });
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [{ op: "write", path: "talks/other.md", content: "changed\n", expect: 1 }] });
    const rows = await liveRows(namespace);
    expect(rows.sessions).toMatchObject([{ session_id: first.sessionId, base_version: 1 }]);
    expect(rows.updates).toBe(1);
    closeAll(reader, agent, first, second);
  });
});

describe("an agent's edit during a session", () => {
  it("merges over the humans' typing when its anchor matches once, reaches both editors, and is its own version", async () => {
    const namespace = "live-43";
    const { first, second } = await twoEditors(namespace);
    await subscribeBoth(first, second);
    await first.edit(0, 0, "Corelli: ");
    await second.applyRelayed();
    const seen = [first.frames.length, second.frames.length];

    const agent = await connect(namespace, AGENT_TOKEN);
    // The agent read version 1 and never saw "Corelli: ".
    const result = await agent.commit({
      ops: [{ op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 }],
    });
    expect(result.files).toEqual([{ path: PATH, version: 3, deleted: false, content_hash: expect.any(String) }]);
    expect(result.live_merged).toEqual([{ path: PATH, from_version: 1, to_version: 2, over: [result.seq - 1] }]);
    const expected = `Corelli: ${ABSTRACT}`.replace("variazioni", "variations");
    expect((await fileOf(agent)).content).toBe(expected);

    for (const [index, peer] of [first, second].entries()) {
      await peer.applyRelayed();
      expect(peer.text()).toBe(expected);
      // The save of the typing, then the agent's update and its version, then its change frame.
      expect(labels(peer, seen[index])).toEqual([
        `change ${result.seq - 1}`,
        "live_saved",
        "live_update",
        "live_saved",
        `change ${result.seq}`,
      ]);
      expect(lastFrame(peer, "live_saved")).toMatchObject({ seq: result.seq, version: 3, author: "test-agent", co_authors: [] });
    }
    const [agentCommit, save] = (await logOf(agent)).commits;
    expect(agentCommit).toMatchObject({ seq: result.seq, author: "test-agent", kind: "agent" });
    expect(save).toMatchObject({ author: "test-human", kind: "human" });
    expect((await liveRows(namespace)).sessions).toMatchObject([{ base_version: 3, dirty_since: null, contributors: "[]" }]);
    closeAll(agent, first, second);
  });

  it("keeps typing the editors had not sent yet: it merges after the agent's update", async () => {
    const namespace = "live-44";
    const { first, second } = await twoEditors(namespace);
    const pending = typeWithoutSending(first, ABSTRACT.length, "Vivaldi.\n");
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.commit({ ops: [{ op: "edit", path: PATH, old: "# La Follia", new: "# La Folia", expect: 1 }] });
    await first.applyRelayed();
    expect(first.text()).toBe(`${ABSTRACT}Vivaldi.\n`.replace("# La Follia", "# La Folia"));
    expect((await first.send(pending)).error).toBeUndefined();
    await second.applyRelayed();
    expect(second.text()).toBe(first.text());
    closeAll(agent, first, second);
  });

  it("is a conflict with a diff when its anchor matches zero or several times, and match_count on a current version", async () => {
    const namespace = "live-45";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);

    const missing = asFileConflict(
      await agent.fails("commit", { ops: [{ op: "edit", path: PATH, old: "Scarlatti", new: "x", expect: 1 }] }),
    );
    expect(missing.diff).toContain("+Corelli: # La Follia");
    const twice = asFileConflict(await agent.fails("commit", { ops: [{ op: "edit", path: PATH, old: "a", new: "x", expect: 1 }] }));
    expect(twice.current_version).toBe(2);
    expect(await agent.fails("commit", { ops: [{ op: "edit", path: PATH, old: "Scarlatti", new: "x", expect: 2 }] })).toMatchObject({
      status: "match_count",
      found: 0,
    });
    // Nothing landed in the session.
    expect((await liveRows(namespace)).sessions).toMatchObject([{ base_version: 2 }]);
    closeAll(agent, first, second);
  });

  it("never merges over another writer's commit: only the humans' session saves are merged over", async () => {
    const namespace = "live-46";
    const { first, second } = await twoEditors(namespace);
    const other = await connect(namespace, ADMIN_TOKEN);
    await other.commit({ ops: [{ op: "edit", path: PATH, old: "# La Follia", new: "# La Folia", expect: 1 }] });
    await first.applyRelayed();
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);
    const conflict = asFileConflict(
      await agent.fails("commit", { ops: [{ op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 }] }),
    );
    expect(conflict.current_version).toBe(3);
    expect(conflict.commits.map((commit) => commit.author)).toEqual(["test-admin", "test-human"]);
    closeAll(other, agent, first, second);
  });
});

describe("outside writes that land", () => {
  it("reach the editors as a minimal Yjs update: a whole-file write on the saved version, a regex replacement", async () => {
    const namespace = "live-47";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);
    // The first attempt saves the typing and conflicts; the agent re-reads and writes on top.
    await agent.fails("commit", { ops: [{ op: "write", path: PATH, content: "x\n", expect: 1 }] });
    const latest = await fileOf(agent);
    const rewritten = `${latest.content}Riscritto 🎻\n`;
    const written = await agent.commit({ ops: [{ op: "write", path: PATH, content: rewritten, expect: latest.version }] });
    expect(written.live_merged).toBeUndefined();
    const update = lastFrame(first, "live_update");
    // A minimal diff: only the appended line travels, not the whole file.
    expect(String(update?.update).length).toBeLessThan(120);

    const regexed = await agent.commit({
      ops: [{ op: "regex_replace", path: PATH, pattern: "Caff[èe]", replacement: "Coffee", expect: written.files[0].version }],
    });
    for (const peer of [first, second]) {
      await peer.applyRelayed();
      expect(peer.text()).toBe(rewritten.replace("Caffè", "Coffee"));
    }
    expect((await liveRows(namespace)).sessions).toMatchObject([{ base_version: regexed.files[0].version }]);
    closeAll(agent, first, second);
  });

  it("include a JSON patch of a live JSON file without a schema", async () => {
    const namespace = "live-48";
    const path = "notes/talk.json";
    const json = '{\n  "title": "La Follia",\n  "minutes": 20\n}\n';
    const { first, second } = await twoEditors(namespace, HUMAN_TOKEN, ADMIN_TOKEN, { [path]: json }, path);
    const agent = await connect(namespace, AGENT_TOKEN);
    const result = await agent.commit({
      ops: [{ op: "patch", path, ops: [{ op: "replace", path: "/minutes", value: 25 }], expect: 1 }],
    });
    const patched = await fileOf(agent, path);
    expect(patched.version).toBe(result.files[0].version);
    for (const peer of [first, second]) {
      await peer.applyRelayed();
      expect(peer.text()).toBe(patched.content);
    }
    closeAll(agent, first, second);
  });

  it("keep a multi-file commit atomic: a merged edit and another file land together, or nothing does", async () => {
    const namespace = "live-49";
    const { first, second } = await twoEditors(namespace);
    await put(namespace, { "data/talks.json": "[]\n" });
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);

    // A stale write to the other file refuses the whole commit: the edit does not reach the session.
    const before = first.frames.length;
    const refused = await agent.fails("commit", {
      ops: [
        { op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 },
        { op: "write", path: "data/talks.json", content: "[1]\n", expect: 7 },
      ],
    });
    expect(asFileConflict(refused).path).toBe("data/talks.json");
    await barrier(first.client);
    expect(labels(first, before)).toEqual(["live_saved"]);
    const saved = (await liveRows(namespace)).sessions[0];
    expect(saved.base_version).toBe(2);

    const result = await agent.commit({
      ops: [
        { op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 },
        { op: "write", path: "data/talks.json", content: "[1]\n", expect: 1 },
      ],
    });
    expect(result.files.map((file) => file.path).sort()).toEqual(["data/talks.json", PATH]);
    expect(result.live_merged).toMatchObject([{ path: PATH, from_version: 1, to_version: 2 }]);
    await first.applyRelayed();
    expect(first.text()).toBe(`Corelli: ${ABSTRACT}`.replace("variazioni", "variations"));
    closeAll(agent, first, second);
  });

  it("are replayed, not applied twice, on an idempotent retry", async () => {
    const namespace = "live-50";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);
    const request = {
      idempotency_key: crypto.randomUUID(),
      ops: [{ op: "edit", path: PATH, old: "variazioni", new: "variazioni e partite", expect: 1 }],
    };
    const original = await agent.commit(request);
    await first.applyRelayed();
    const updates = framesOf(first.frames, "live_update").length;
    await first.edit(0, 0, ">");

    const retried = (await agent.ok("commit", request)) as CommitResult;
    expect(retried).toEqual({ ...original, replayed: true });
    expect(retried.live_merged).toHaveLength(1);
    await first.applyRelayed();
    expect(framesOf(first.frames, "live_update")).toHaveLength(updates);
    // The retry saved nothing either: the typing since is still unsaved.
    expect((await liveRows(namespace)).sessions).toMatchObject([{ base_version: original.files[0].version, dirty_since: expect.any(Number) }]);
    expect(first.text()).toBe(`>Corelli: ${ABSTRACT}`.replace("variazioni", "variazioni e partite"));
    closeAll(agent, first, second);
  });
});

describe("delete, move and revert", () => {
  it("delete ends the session in the commit's transaction; editors hear live_end before the change", async () => {
    const namespace = "live-51";
    const { first, second } = await twoEditors(namespace);
    await subscribeBoth(first, second);
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);
    // Based on the version before the typing: the save makes it stale, and nothing is ended.
    asFileConflict(await agent.fails("commit", { ops: [{ op: "delete", path: PATH, expect: 1 }] }));
    const intact = await liveRows(namespace);
    expect(intact.sessions).toMatchObject([{ session_id: first.sessionId, base_version: 2 }]);
    expect(intact.editors).toBe(2);

    const seen = second.frames.length;
    const result = await agent.commit({ ops: [{ op: "delete", path: PATH, expect: 2 }] });
    await barrier(second.client);
    expect(labels(second, seen)).toEqual(["live_end", `change ${result.seq}`]);
    expect(lastFrame(second, "live_end")).toMatchObject({ reason: "deleted", version: 2, session_id: second.sessionId });
    expect(lastFrame(second, "live_end")?.content_hash).toEqual(expect.any(String));
    expect((await liveRows(namespace)).sessions).toEqual([]);
    expect(await second.edit(0, 0, "x")).toMatchObject({ error: { status: "stale_session" } });
    closeAll(agent, first, second);
  });

  it("a move of the file, or onto it, ends the session; a refused move leaves it intact", async () => {
    const namespace = "live-52";
    const { first, second } = await twoEditors(namespace);
    const agent = await connect(namespace, AGENT_TOKEN);
    await agent.fails("commit", {
      ops: [{ op: "move", from: PATH, to: "talks/moved.md", expect_from: 7, expect_to: "absent" }],
    });
    expect((await liveRows(namespace)).sessions).toMatchObject([{ session_id: first.sessionId }]);

    await agent.commit({ ops: [{ op: "move", from: PATH, to: "talks/moved.md", expect_from: 1, expect_to: "absent" }] });
    await barrier(first.client);
    expect(lastFrame(first, "live_end")).toMatchObject({ reason: "moved", version: 1 });
    expect((await liveRows(namespace)).sessions).toEqual([]);
    expect(await fileOf(agent, "talks/moved.md")).toMatchObject({ content: ABSTRACT });
    closeAll(agent, first, second);
  });

  it("a directory move ends the sessions under it", async () => {
    const namespace = "live-53";
    const { first, second } = await twoEditors(namespace);
    const agent = await connect(namespace, AGENT_TOKEN);
    const listed = await agent.list("talks/");
    await agent.commit({
      ops: [{ op: "move_dir", from_prefix: "talks/", to_prefix: "archive/", expect_content_seq: listed.content_seq }],
    });
    await barrier(first.client);
    expect(lastFrame(first, "live_end")).toMatchObject({ reason: "moved" });
    expect((await liveRows(namespace)).sessions).toEqual([]);
    closeAll(agent, first, second);
  });

  it("a revert ends the session in its transaction, then a new session starts on the restored text", async () => {
    const namespace = "live-54";
    const { first, second } = await twoEditors(namespace);
    await subscribeBoth(first, second);
    const agent = await connect(namespace, AGENT_TOKEN);
    const edited = await agent.commit({ ops: [{ op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 }] });
    await first.applyRelayed();
    const oldSession = first.sessionId;
    const seen = first.frames.length;

    const reverted = (await agent.ok("revert", { seq: edited.seq, idempotency_key: crypto.randomUUID() })) as CommitResult;
    await barrier(first.client);
    expect(labels(first, seen)).toEqual(["live_end", `change ${reverted.seq}`, "live_start"]);
    expect(lastFrame(first, "live_end")).toMatchObject({ reason: "reverted", version: edited.files[0].version, session_id: oldSession });
    first.joinAnnounced();
    expect(first.sessionId).not.toBe(oldSession);
    expect(first.text()).toBe(ABSTRACT);
    expect((await liveRows(namespace)).sessions).toMatchObject([{ base_version: reverted.files[0].version }]);
    closeAll(agent, first, second);
  });

  it("a revert refused by newer typing leaves the session as it was, its typing saved", async () => {
    const namespace = "live-55";
    const { first, second } = await twoEditors(namespace);
    const agent = await connect(namespace, AGENT_TOKEN);
    const edited = await agent.commit({ ops: [{ op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 }] });
    await second.applyRelayed();
    await second.edit(0, 0, "Vivaldi, ");
    const error = await agent.fails("revert", { seq: edited.seq, idempotency_key: crypto.randomUUID() });
    expect(asFileConflict(error).current_version).toBe(3);
    expect((await liveRows(namespace)).sessions).toMatchObject([{ session_id: second.sessionId, base_version: 3, dirty_since: null }]);
    expect((await fileOf(agent)).content).toBe(`Vivaldi, ${ABSTRACT}`.replace("variazioni", "variations"));
    closeAll(agent, first, second);
  });
});

describe("files with a schema", () => {
  it("never have a session, so an agent's edit on an old version conflicts as usual", async () => {
    const namespace = "live-56";
    const path = "data/prices.json";
    const { first, second } = await twoEditors(namespace, HUMAN_TOKEN, ADMIN_TOKEN, {
      [path]: '{"price": 1}\n',
      ".follia/rules.json": JSON.stringify({ rules: [{ paths: ["data/*.json"], schema: ".follia/price.json" }] }),
      ".follia/price.json": JSON.stringify({ type: "object" }),
    }, path);
    expect(first.sessionId).toBeNull();
    expect((await liveRows(namespace)).sessions).toEqual([]);
    await put(namespace, { [path]: '{"price": 2}\n' });
    const agent = await connect(namespace, AGENT_TOKEN);
    const error = await agent.fails("commit", { ops: [{ op: "edit", path, old: "1", new: "3", expect: 1 }] });
    expect(asFileConflict(error).current_version).toBe(2);
    closeAll(agent, first, second);
  });
});

describe("the database", () => {
  it("records a merged edit as the agent's commit, not as a session save", async () => {
    const namespace = "live-57";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    const agent = await connect(namespace, AGENT_TOKEN);
    const result = await agent.commit({ ops: [{ op: "edit", path: PATH, old: "variazioni", new: "variations", expect: 1 }] });
    const rows = await runInDurableObject(stubFor(namespace), (_instance, state) =>
      state.storage.sql
        .exec<{ seq: number; author: string; session_id: string | null }>("SELECT seq, author, session_id FROM commits ORDER BY seq")
        .toArray(),
    );
    expect(rows.slice(-2)).toEqual([
      { seq: result.seq - 1, author: "test-human", session_id: first.sessionId },
      { seq: result.seq, author: "test-agent", session_id: null },
    ]);
    closeAll(agent, first, second);
  });
});

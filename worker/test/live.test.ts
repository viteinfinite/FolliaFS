// Live co-editing (CP14): handoff to a server-seeded session on the second
// editor, updates stored on receipt and relayed, the save alarm with
// compaction and attribution, teardown, stale session ids, restart
// recovery, epoch changes, files with a schema, and who may edit. Outside
// writes (CP15) are in live-outside.test.ts. Helpers: live-helpers.ts.

import { evictDurableObject, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import type { LiveOpenResult } from "../src/live/ops";
import { ADMIN_TOKEN, AGENT_TOKEN, BASE_URL, connect, HUMAN_TOKEN, issueToken, put, READER_TOKEN, stubFor } from "./helpers";
import {
  ABSTRACT,
  alarmOf,
  barrier,
  fileOf,
  framesOf,
  liveRows,
  logOf,
  PATH,
  Peer,
  seedTalk,
  setSaveInterval,
  sleep,
  toBase64,
  twoEditors,
} from "./live-helpers";

describe("handoff", () => {
  it("keeps one editor in plain mode, then seeds a session on the second editor and tells the first", async () => {
    const namespace = "live-1";
    await seedTalk(namespace);
    const { peer: first, reply: alone } = await Peer.open(namespace, HUMAN_TOKEN);
    expect(alone).toEqual({ path: PATH, live: true, editors: 1, session: null });
    expect((await liveRows(namespace)).sessions).toEqual([]);

    const { peer: second, reply } = await Peer.open(namespace, ADMIN_TOKEN);
    expect(reply).toMatchObject({ path: PATH, live: true, editors: 2, session: { base_version: 1 } });
    expect(second.text()).toBe(ABSTRACT);

    await barrier(first.client);
    const starts = framesOf(first.frames, "live_start");
    expect(starts).toEqual([
      { op: "live_start", path: PATH, session_id: reply.session?.session_id, base_version: 1, state: reply.session?.state },
    ]);
    first.joinAnnounced();
    expect(first.text()).toBe(ABSTRACT);
    // The opener gets the session in its reply, not as a frame.
    await barrier(second.client);
    expect(framesOf(second.frames, "live_start")).toEqual([]);

    const rows = await liveRows(namespace);
    expect(rows.sessions).toMatchObject([{ path: PATH, base_version: 1, dirty_since: null, contributors: "[]" }]);
    expect(rows.editors).toBe(2);
    first.close();
    second.close();
  });

  it("joins a third editor to the current document, and opening twice changes nothing", async () => {
    const namespace = "live-2";
    const { first, second } = await twoEditors(namespace);
    await second.edit(0, 0, "Corelli: ");
    const { peer: third, reply } = await Peer.open(namespace, AGENT_TOKEN);
    expect(reply.editors).toBe(3);
    expect(reply.session?.session_id).toBe(second.sessionId);
    expect(third.text()).toBe(`Corelli: ${ABSTRACT}`);

    const again = (await third.client.ok("live_open", { path: PATH })) as LiveOpenResult;
    expect(again.editors).toBe(3);
    expect((await liveRows(namespace)).editors).toBe(3);
    for (const peer of [first, second, third]) peer.close();
  });

  it("lets the first editor's unsaved text join as an update computed from the diff", async () => {
    const namespace = "live-3";
    const { first, second } = await twoEditors(namespace);
    // The UI had "mine" on top of the seeded version: it sends the diff as an update.
    const mine = ABSTRACT.replace("variazioni", "variazioni sul basso");
    const base = first.text();
    let start = 0;
    while (base[start] === mine[start]) start++;
    expect((await first.edit(start, 0, " sul basso")).error).toBeUndefined();
    expect(first.text()).toBe(mine);
    await second.applyRelayed();
    expect(second.text()).toBe(mine);
    first.close();
    second.close();
  });
});

describe("updates", () => {
  it("are stored on receipt, relayed to the other editors, and merged with concurrent ones", async () => {
    const namespace = "live-4";
    const { first, second } = await twoEditors(namespace);
    // Both type at once, each on the document it has.
    const [a, b] = await Promise.all([first.edit(0, 0, "Corelli: "), second.edit(ABSTRACT.length, 0, "Vivaldi.\n")]);
    expect(a.error).toBeUndefined();
    expect(b.result).toEqual({ path: PATH, session_id: first.sessionId });

    const rows = await liveRows(namespace);
    expect(rows.updates).toBe(2);
    expect(rows.sessions[0].dirty_since).not.toBeNull();
    expect(JSON.parse(rows.sessions[0].contributors).sort()).toEqual(["test-admin", "test-human"]);

    await first.applyRelayed();
    await second.applyRelayed();
    const expected = `Corelli: ${ABSTRACT}Vivaldi.\n`;
    expect(first.text()).toBe(expected);
    expect(second.text()).toBe(expected);
    // Nothing is saved before the alarm.
    expect((await fileOf(first.client)).version).toBe(1);
    first.close();
    second.close();
  });

  it("count offsets in UTF-16 units, like the browser", async () => {
    const namespace = "live-5";
    const { first, second } = await twoEditors(namespace);
    await setSaveInterval(namespace, 1);
    const emoji = first.text().indexOf("🎻");
    // After the emoji (2 units) and before the colon.
    await first.edit(emoji + 2, 0, "🎻");
    await first.edit(first.text().indexOf("è"), 1, "é");
    await sleep(5);
    await runDurableObjectAlarm(stubFor(namespace));
    const expected = "# La Follia\n\nCaffé ☕ e 🎻🎻: variazioni.\n";
    expect(first.text()).toBe(expected);
    expect((await fileOf(second.client)).content).toBe(expected);
    first.close();
    second.close();
  });

  it("refuses malformed frames without touching the session", async () => {
    const namespace = "live-6";
    const { first, second } = await twoEditors(namespace);
    const send = (args: Record<string, unknown>) => first.client.fails("live_update", { path: PATH, ...args });
    expect(await send({ session_id: first.sessionId, update: "%%%" })).toMatchObject({ status: "invalid" });
    expect(await send({ session_id: first.sessionId, update: toBase64(new Uint8Array([255, 255, 255, 255])) })).toMatchObject({
      status: "invalid",
    });
    expect(await send({ update: "AA==" })).toMatchObject({ status: "invalid" });
    expect(await send({ session_id: first.sessionId })).toMatchObject({ status: "invalid" });
    expect(await send({ session_id: 7, update: "AA==" })).toMatchObject({ status: "invalid" });
    expect(await send({ session_id: first.sessionId, update: "A".repeat(6 * 1024 * 1024) })).toMatchObject({
      status: "too_large",
    });
    expect(await first.client.fails("live_open", {})).toMatchObject({ status: "invalid" });
    expect(await first.client.fails("live_open", { path: "../x" })).toMatchObject({ status: "invalid" });
    expect(await first.client.fails("live_open", { path: "talks/missing.md" })).toMatchObject({ status: "not_found" });

    const rows = await liveRows(namespace);
    expect(rows.updates).toBe(0);
    expect(rows.sessions[0].dirty_since).toBeNull();
    first.close();
    second.close();
  });

  it("refuses an update that would make the file larger than the file limit", async () => {
    const namespace = "live-7";
    const { first, second } = await twoEditors(namespace);
    const error = (await first.edit(0, 0, "x".repeat(4 * 1024 * 1024))).error;
    expect(error).toMatchObject({ status: "too_large" });
    expect((await liveRows(namespace)).updates).toBe(0);
    first.close();
    second.close();
  });
});

describe("the save alarm", () => {
  it("saves the merged text as a human version, compacts the updates and attributes the save", async () => {
    const namespace = "live-8";
    const { first, second } = await twoEditors(namespace);
    await setSaveInterval(namespace, 30_000);

    const before = Date.now();
    await first.edit(0, 0, "Corelli: ");
    await second.applyRelayed();
    await second.edit(second.text().length, 0, "Vivaldi.\n");
    const alarm = await alarmOf(namespace);
    // Armed one interval after the first unsaved update.
    expect(alarm).toBeGreaterThanOrEqual(before + 30_000);
    expect(alarm).toBeLessThanOrEqual(Date.now() + 30_000);

    // Not due yet: nothing is saved.
    await runDurableObjectAlarm(stubFor(namespace));
    expect((await fileOf(first.client)).version).toBe(1);

    await setSaveInterval(namespace, 1);
    await sleep(5);
    await runDurableObjectAlarm(stubFor(namespace));
    const expected = `Corelli: ${ABSTRACT}Vivaldi.\n`;
    expect(await fileOf(first.client)).toEqual({ version: 2, content: expected });

    const [save] = (await logOf(first.client)).commits;
    expect(save).toMatchObject({
      author: "test-human",
      co_authors: ["test-admin"],
      kind: "human",
      live_session: true,
      files: [{ path: PATH, version: 2, deleted: false }],
    });
    const rows = await liveRows(namespace);
    expect(rows.updates).toBe(0);
    expect(rows.sessions).toMatchObject([{ base_version: 2, dirty_since: null, contributors: "[]" }]);

    await barrier(first.client);
    expect(framesOf(first.frames, "live_saved")).toMatchObject([
      { path: PATH, session_id: first.sessionId, version: 2, seq: save.seq, author: "test-human", co_authors: ["test-admin"] },
    ]);
    // Clean again: no save alarm (only history pruning's, a month out, may remain).
    const next = await alarmOf(namespace);
    expect(next === null || next > Date.now() + 3600_000).toBe(true);
    first.close();
    second.close();
  });

  it("saves a new version each interval while typing goes on, and none when the text is unchanged", async () => {
    const namespace = "live-9";
    const { first, second } = await twoEditors(namespace);
    await setSaveInterval(namespace, 1);
    for (const word of ["uno ", "due ", "tre "]) {
      await first.edit(0, 0, word);
      await sleep(5);
      await runDurableObjectAlarm(stubFor(namespace));
    }
    // Typed and undone: the session is clean again without a commit.
    await first.edit(0, 0, "x");
    await first.edit(0, 1, "");
    await sleep(5);
    await runDurableObjectAlarm(stubFor(namespace));

    const log = await logOf(first.client);
    expect(log.commits.map((commit) => [commit.files[0].version, commit.author, commit.kind])).toEqual([
      [4, "test-human", "human"],
      [3, "test-human", "human"],
      [2, "test-human", "human"],
      [1, "test-admin", "human"],
    ]);
    expect((await fileOf(first.client)).content).toBe(`tre due uno ${ABSTRACT}`);
    expect((await liveRows(namespace)).sessions[0].dirty_since).toBeNull();
    first.close();
    second.close();
  });

  it("keeps the text and tells the editors when a save is refused, then saves once it can", async () => {
    const namespace = "live-10";
    const { first, second } = await twoEditors(namespace);
    // Long enough that the runtime's own alarm does not save before the rule lands.
    await setSaveInterval(namespace, 60_000);
    await first.edit(0, 0, "Corelli: ");
    // A schema rule now covers the talk, and the text is not JSON.
    await put(namespace, {
      ".follia/rules.json": JSON.stringify({ rules: [{ paths: ["talks/*.md"], schema: ".follia/talk.json" }] }),
      ".follia/talk.json": JSON.stringify({ type: "object" }),
    });
    await setSaveInterval(namespace, 1);
    await sleep(5);
    await runDurableObjectAlarm(stubFor(namespace));
    await barrier(first.client);
    expect(framesOf(first.frames, "live_save_failed")).toMatchObject([{ path: PATH, error: { status: "invalid" } }]);
    expect((await liveRows(namespace)).sessions[0].dirty_since).not.toBeNull();
    expect((await fileOf(first.client)).version).toBe(1);

    // The rule goes; the next run saves.
    const admin = await connect(namespace, ADMIN_TOKEN);
    const rules = await fileOf(admin, ".follia/rules.json");
    await admin.commit({ ops: [{ op: "delete", path: ".follia/rules.json", expect: rules.version }] });
    await runDurableObjectAlarm(stubFor(namespace));
    expect((await fileOf(first.client)).content).toBe(`Corelli: ${ABSTRACT}`);
    admin.close();
    first.close();
    second.close();
  });
});

describe("teardown", () => {
  it("saves and ends the session when one editor is left; the other returns to plain mode", async () => {
    const namespace = "live-11";
    const { first, second } = await twoEditors(namespace);
    await second.edit(0, 0, "Corelli: ");
    expect(await second.client.ok("live_close", { path: PATH })).toEqual({ path: PATH, closed: true });

    await barrier(first.client);
    const [end] = framesOf(first.frames, "live_end");
    expect(end).toMatchObject({ path: PATH, session_id: first.sessionId, reason: "alone", version: 2 });
    expect(await fileOf(first.client)).toEqual({ version: 2, content: `Corelli: ${ABSTRACT}` });
    expect((await liveRows(namespace)).sessions).toEqual([]);
    expect(await second.client.ok("live_close", { path: PATH })).toEqual({ path: PATH, closed: false });
    first.close();
    second.close();
  });

  it("happens when an editor's socket closes, and a new session starts when a second editor comes back", async () => {
    const namespace = "live-12";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    const oldSession = first.sessionId;
    second.close();
    await second.client.closed;
    await expect.poll(async () => (await liveRows(namespace)).sessions.length).toBe(0);
    await barrier(first.client);
    expect(framesOf(first.frames, "live_end")).toMatchObject([{ reason: "alone", version: 2 }]);

    const { peer: third, reply } = await Peer.open(namespace, ADMIN_TOKEN);
    expect(reply.session).toMatchObject({ base_version: 2 });
    expect(reply.session?.session_id).not.toBe(oldSession);
    expect(third.text()).toBe(`Corelli: ${ABSTRACT}`);
    first.close();
    third.close();
  });
});

describe("stale session ids", () => {
  it("are refused after teardown and for unknown ids: old updates never reach a new session", async () => {
    const namespace = "live-13";
    const { first, second } = await twoEditors(namespace);
    const oldSession = first.sessionId;
    await second.client.ok("live_close", { path: PATH });
    // A new session starts when the second editor comes back.
    await second.reopen();
    expect(second.sessionId).not.toBe(oldSession);

    const stale = await first.edit(0, 0, "old ");
    expect(stale.error).toMatchObject({ status: "stale_session", path: PATH, session_id: second.sessionId });
    const unknown = await first.send(Y.encodeStateAsUpdate(first.doc), "no-such-session");
    expect(unknown.error).toMatchObject({ status: "stale_session" });
    expect((await liveRows(namespace)).updates).toBe(0);

    // A socket that is not editing the file is refused too, even with the right id.
    const outsider = await connect(namespace, HUMAN_TOKEN);
    const refused = await outsider.send("live_update", {
      path: PATH,
      session_id: second.sessionId,
      update: toBase64(Y.encodeStateAsUpdate(new Y.Doc())),
    });
    expect(refused.error).toMatchObject({ status: "stale_session" });
    outsider.close();
    first.close();
    second.close();
  });
});

describe("restarts", () => {
  it("rebuild a session from its stored updates when the object wakes with its sockets", async () => {
    const namespace = "live-14";
    const { first, second } = await twoEditors(namespace);
    await setSaveInterval(namespace, 1);
    await first.edit(0, 0, "Corelli: ");
    // Evicted, sockets kept (hibernation): the document is rebuilt from SQLite.
    await evictDurableObject(stubFor(namespace));
    await second.applyRelayed();
    expect((await second.edit(second.text().length, 0, "Vivaldi.\n")).error).toBeUndefined();
    await sleep(5);
    await runDurableObjectAlarm(stubFor(namespace));
    expect((await fileOf(first.client)).content).toBe(`Corelli: ${ABSTRACT}Vivaldi.\n`);
    first.close();
    second.close();
  });

  it("save every acknowledged update and end the session when the sockets are gone", async () => {
    const namespace = "live-15";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "Corelli: ");
    await second.applyRelayed();
    await second.edit(second.text().length, 0, "Vivaldi.\n");
    const oldSession = first.sessionId;

    await evictDurableObject(stubFor(namespace), { webSockets: "close" });
    // The next instance finds no editor connected: it saves and ends the session.
    const reader = await connect(namespace, HUMAN_TOKEN);
    expect(await fileOf(reader)).toEqual({ version: 2, content: `Corelli: ${ABSTRACT}Vivaldi.\n` });
    const rows = await liveRows(namespace);
    expect(rows).toEqual({ sessions: [], updates: 0, editors: 0 });

    // A browser coming back with the old session id must reload.
    const { peer: back } = await Peer.open(namespace, HUMAN_TOKEN);
    expect(back.sessionId).toBeNull();
    const stale = await back.send(Y.encodeStateAsUpdate(first.doc), oldSession);
    expect(stale.error).toMatchObject({ status: "stale_session", session_id: null });
    reader.close();
    back.close();
  });
});

describe("epoch changes", () => {
  it("end every live session: editors are disconnected and old session ids are stale", async () => {
    const namespace = "live-16";
    const { first, second } = await twoEditors(namespace);
    await first.edit(0, 0, "unsaved ");
    const oldSession = first.sessionId;
    const response = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/bump-epoch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(response.status).toBe(200);
    expect((await first.client.closed).code).toBe(4001);
    expect(await liveRows(namespace)).toEqual({ sessions: [], updates: 0, editors: 0 });

    const { peer: back, reply } = await Peer.open(namespace, HUMAN_TOKEN);
    expect(reply.session).toBeNull();
    const stale = await back.send(Y.encodeStateAsUpdate(first.doc), oldSession);
    expect(stale.error).toMatchObject({ status: "stale_session" });
    back.close();
    second.close();
  });
});

describe("files with a schema", () => {
  it("never get a session: their editors stay in plain mode", async () => {
    const namespace = "live-17";
    await seedTalk(namespace, {
      "data/prices.json": '{"items": []}\n',
      ".follia/rules.json": JSON.stringify({ rules: [{ paths: ["data/*.json"], schema: ".follia/prices.json" }] }),
      ".follia/prices.json": JSON.stringify({ type: "object" }),
    });
    const { peer: first, reply } = await Peer.open(namespace, HUMAN_TOKEN, "data/prices.json");
    expect(reply).toEqual({ path: "data/prices.json", live: false, editors: 0, session: null });
    const { peer: second, reply: again } = await Peer.open(namespace, ADMIN_TOKEN, "data/prices.json");
    expect(again.session).toBeNull();
    const { peer: rules, reply: rulesReply } = await Peer.open(namespace, ADMIN_TOKEN, ".follia/rules.json");
    expect(rulesReply.live).toBe(false);
    await barrier(first.client);
    expect(framesOf(first.frames, "live_start")).toEqual([]);
    expect(await liveRows(namespace)).toEqual({ sessions: [], updates: 0, editors: 0 });
    for (const peer of [first, second, rules]) peer.close();
  });
});

describe("who may edit live", () => {
  it("refuses read-only tokens, paths outside a token's globs and .follia/ for non-admins", async () => {
    const namespace = "live-23";
    await seedTalk(namespace, { [PATH]: ABSTRACT, "deck/index.html": "<h1>deck</h1>\n" });
    const reader = await connect(namespace, READER_TOKEN);
    expect(await reader.fails("live_open", { path: PATH })).toMatchObject({ status: "forbidden" });

    const scoped = await issueToken(namespace, { name: "talks-editor", kind: "human", access: "write", paths: ["talks/**"] });
    const { peer, reply } = await Peer.open(namespace, scoped.token, PATH);
    expect(reply.live).toBe(true);
    expect(await peer.client.fails("live_open", { path: "deck/index.html" })).toMatchObject({ status: "forbidden" });
    expect(await peer.client.fails("live_open", { path: ".follia/rules.json" })).toMatchObject({ status: "forbidden" });

    // A scoped editor in a session: its updates are attributed to its name.
    await setSaveInterval(namespace, 1);
    const { peer: other } = await Peer.open(namespace, HUMAN_TOKEN, PATH);
    await barrier(peer.client);
    peer.joinAnnounced();
    await peer.edit(0, 0, "Corelli: ");
    await sleep(5);
    await runDurableObjectAlarm(stubFor(namespace));
    const [save] = (await logOf(other.client)).commits;
    expect(save).toMatchObject({ author: "talks-editor", kind: "human" });
    expect(save.co_authors).toBeUndefined();
    reader.close();
    peer.close();
    other.close();
  });
});

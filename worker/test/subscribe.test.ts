// The change stream (CP9): `subscribe`, `unsubscribe`, change and resync
// frames, cleanup, hibernation.
//
// Ordering is checked without timers: frames on one socket arrive in the
// order they were sent, and the namespace sends a commit's change frames
// before it handles the next message. So once a later request on the
// subscriber's socket has been answered (`barrier`), every frame of every
// earlier commit has arrived, and a missing frame is never coming.

import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import { EPOCH_CHANGED_CLOSE_CODE, TOKEN_REFUSED_CLOSE_CODE } from "../src/namespace-do";
import type { ChangeFrame, ResyncFrame } from "../src/subscriptions/frames";
import { MAX_BACKLOG_COMMITS, MAX_SUBSCRIPTIONS_PER_CONNECTION, type SubscribeResult } from "../src/subscriptions/ops";
import {
  ADMIN_TOKEN,
  AGENT_TOKEN,
  BASE_URL,
  type Client,
  connect,
  issueToken,
  newKey,
  READER_TOKEN,
  stubFor,
} from "./helpers";

type Frame = Record<string, unknown> & { op?: string; id?: unknown };

/** Records every frame the socket receives from now on, replies included, in order. */
function record(client: Client): Frame[] {
  const frames: Frame[] = [];
  client.socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)));
  });
  return frames;
}

function changes(frames: Frame[]): ChangeFrame[] {
  return frames.filter((frame) => frame.op === "change") as unknown as ChangeFrame[];
}

function resyncs(frames: Frame[]): ResyncFrame[] {
  return frames.filter((frame) => frame.op === "resync") as unknown as ResyncFrame[];
}

/** Waits until every frame sent to `client` before this call has arrived (see the header). */
async function barrier(client: Client): Promise<void> {
  await client.ok("list", { prefix: "" });
}

async function subscribe(client: Client, args: Record<string, unknown>): Promise<SubscribeResult> {
  return (await client.ok("subscribe", args)) as SubscribeResult;
}

/** Writes files (created or overwritten at their current version) in one commit; returns its seq. */
async function write(client: Client, files: Record<string, string>): Promise<number> {
  const current = (await client.read(...Object.keys(files))).files;
  const ops = current.map((file) => ({
    op: "write",
    path: file.path,
    content: files[file.path],
    expect: "content" in file ? file.version : "absent",
  }));
  return (await client.commit({ ops })).seq;
}

function subscriptionCount(namespace: string): Promise<number> {
  return runInDurableObject(stubFor(namespace), (_instance, state) =>
    state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM subscriptions").one().count,
  );
}

function setHistoryFloor(namespace: string, floor: number): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'history_floor_seq'", String(floor));
  });
}

describe("subscribe", () => {
  it("sends the reply, then the backlog oldest first, then live changes", async () => {
    const namespace = "sub-1";
    const writer = await connect(namespace);
    const s1 = await write(writer, { "data/a.json": "1" });
    const s2 = await write(writer, { "data/b.json": "2" });
    const s3 = await write(writer, { "data/a.json": "3" });

    const reader = await connect(namespace);
    const frames = record(reader);
    const reply = await subscribe(reader, { prefix: "data", since_seq: s1 });
    expect(reply).toMatchObject({ prefix: "data/", epoch: 1, head_seq: s3, backlog: 2 });
    const s4 = await write(writer, { "data/b.json": "4" });
    await barrier(reader);

    // The reply came first, then s2 and s3 (the backlog), then s4 (live).
    expect(frames[0]).toMatchObject({ result: { subscription_id: reply.subscription_id } });
    expect(changes(frames).map((frame) => frame.seq)).toEqual([s2, s3, s4]);
    expect(changes(frames)[0]).toEqual({
      op: "change",
      subscriptions: [reply.subscription_id],
      seq: s2,
      epoch: 1,
      author: "test-agent",
      kind: "agent",
      message: "",
      created_at: expect.any(Number),
      reverts_seq: null,
      files: [{ path: "data/b.json", version: 1, deleted: false, content_hash: expect.any(String) }],
    });
    writer.close();
    reader.close();
  });

  it("never lets a pipelined commit overtake the backlog", async () => {
    const namespace = "sub-2";
    const writer = await connect(namespace);
    const s1 = await write(writer, { "a.md": "1" });
    const s2 = await write(writer, { "a.md": "2" });

    const client = await connect(namespace);
    const frames = record(client);
    // Sent back to back, without waiting: subscribe, then a commit on the same socket.
    const subscribed = client.send("subscribe", { prefix: "", since_seq: s1 });
    const committed = client.send("commit", { ops: [{ op: "write", path: "a.md", content: "3", expect: 2 }] });
    const [subscribeReply, commitReply] = await Promise.all([subscribed, committed]);
    await barrier(client);

    const s3 = (commitReply.result as { seq: number }).seq;
    const order = frames.map((frame) => (frame.op === "change" ? `change ${String(frame.seq)}` : `reply ${String(frame.id)}`));
    expect(order.slice(0, 4)).toEqual([
      `reply ${String(subscribeReply.id)}`,
      `change ${s2}`,
      `reply ${String(commitReply.id)}`,
      `change ${s3}`,
    ]);
    writer.close();
    client.close();
  });

  it("starts at the head without since_seq", async () => {
    const namespace = "sub-3";
    const writer = await connect(namespace);
    await write(writer, { "a.md": "1" });
    const client = await connect(namespace);
    const frames = record(client);
    const reply = await subscribe(client, { prefix: "" });
    expect(reply.backlog).toBe(0);
    const live = await write(writer, { "a.md": "2" });
    await barrier(client);
    expect(changes(frames).map((frame) => frame.seq)).toEqual([live]);
    writer.close();
    client.close();
  });

  it("only reports files under the prefix", async () => {
    const namespace = "sub-4";
    const writer = await connect(namespace);
    const client = await connect(namespace);
    const frames = record(client);
    await subscribe(client, { prefix: "data/" });

    await write(writer, { "talks/a.md": "a" });
    const mixed = await write(writer, { "talks/b.md": "b", "data/x.json": "1", "database.json": "{}" });
    await barrier(client);

    expect(changes(frames).map((frame) => frame.seq)).toEqual([mixed]);
    expect(changes(frames)[0].files.map((file) => file.path)).toEqual(["data/x.json"]);
    writer.close();
    client.close();
  });

  it("only reports files inside the token's globs, and sends nothing when none is", async () => {
    const namespace = "sub-5";
    const writer = await connect(namespace);
    const scoped = await issueToken(namespace, { name: "public-reader", kind: "backend", access: "read", paths: ["data/public/**"] });
    const client = await connect(namespace, scoped.token);
    const frames = record(client);
    await subscribe(client, { prefix: "" });

    const hidden = await write(writer, { "data/secret.json": "s" });
    const both = await write(writer, { "data/secret.json": "t", "data/public/p.json": "p" });
    await barrier(client);

    expect(changes(frames).map((frame) => frame.seq)).toEqual([both]);
    expect(changes(frames)[0].files.map((file) => file.path)).toEqual(["data/public/p.json"]);
    expect(changes(frames).some((frame) => frame.seq === hidden)).toBe(false);
    writer.close();
    client.close();
  });

  it("sends one frame per commit, naming every matching subscription", async () => {
    const namespace = "sub-6";
    const writer = await connect(namespace);
    const client = await connect(namespace);
    const frames = record(client);
    const data = await subscribe(client, { prefix: "data/" });
    const all = await subscribe(client, { prefix: "" });

    const both = await write(writer, { "data/x.json": "1" });
    const onlyAll = await write(writer, { "talks/a.md": "a" });
    await barrier(client);

    expect(changes(frames).map((frame) => [frame.seq, frame.subscriptions])).toEqual([
      [both, [data.subscription_id, all.subscription_id]],
      [onlyAll, [all.subscription_id]],
    ]);
    writer.close();
    client.close();
  });

  it("is allowed for read-only tokens", async () => {
    const namespace = "sub-7";
    const writer = await connect(namespace);
    const client = await connect(namespace, READER_TOKEN);
    const frames = record(client);
    await subscribe(client, { prefix: "" });
    const seq = await write(writer, { "a.md": "a" });
    await barrier(client);
    expect(changes(frames).map((frame) => frame.seq)).toEqual([seq]);
    writer.close();
    client.close();
  });

  it("does not announce a replayed commit twice", async () => {
    const namespace = "sub-8";
    const client = await connect(namespace);
    const frames = record(client);
    await subscribe(client, { prefix: "" });
    const commit = { ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }], idempotency_key: newKey() };
    const first = await client.commit(commit);
    const retry = await client.commit(commit);
    expect(retry.replayed).toBe(true);
    await barrier(client);
    expect(changes(frames).map((frame) => frame.seq)).toEqual([first.seq]);
    client.close();
  });

  it("announces a revert with its reverts_seq", async () => {
    const namespace = "sub-9";
    const writer = await connect(namespace);
    const created = await write(writer, { "data/x.json": "1" });
    const client = await connect(namespace);
    const frames = record(client);
    await subscribe(client, { prefix: "data/" });

    const revert = (await writer.ok("revert", { seq: created, idempotency_key: newKey() })) as { seq: number };
    await barrier(client);

    expect(changes(frames)).toEqual([
      expect.objectContaining({
        seq: revert.seq,
        reverts_seq: created,
        message: `Revert #${created}`,
        files: [{ path: "data/x.json", version: 2, deleted: true, content_hash: null }],
      }),
    ]);
    writer.close();
    client.close();
  });

  it("checks its arguments", async () => {
    const client = await connect("sub-10");
    expect((await client.fails("subscribe", {})).status).toBe("invalid");
    expect((await client.fails("subscribe", { prefix: "../x" })).status).toBe("invalid");
    expect((await client.fails("subscribe", { prefix: "", since_seq: -1 })).status).toBe("invalid");
    expect((await client.fails("subscribe", { prefix: "", since_seq: 1.5 })).status).toBe("invalid");
    expect((await client.fails("subscribe", { prefix: "", epoch: "1" })).status).toBe("invalid");
    expect(await subscriptionCount("sub-10")).toBe(0);
    client.close();
  });

  it(`allows at most ${MAX_SUBSCRIPTIONS_PER_CONNECTION} subscriptions per connection`, async () => {
    const client = await connect("sub-11");
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CONNECTION; i++) {
      await subscribe(client, { prefix: `p${i}/` });
    }
    expect((await client.fails("subscribe", { prefix: "" })).status).toBe("invalid");
    // Another connection has its own allowance.
    const other = await connect("sub-11");
    await subscribe(other, { prefix: "" });
    client.close();
    other.close();
  });
});

describe("resync", () => {
  /** Subscribes with `args`, expects a resync for `reason`, then a live frame for the next commit. */
  async function expectResync(namespace: string, args: Record<string, unknown>, reason: string): Promise<void> {
    const writer = await connect(namespace);
    const client = await connect(namespace);
    const frames = record(client);
    const head = (await writer.list("")).head_seq;
    const reply = await subscribe(client, args);
    expect(reply).toMatchObject({ head_seq: head, backlog: 0 });
    const live = await write(writer, { "data/live.json": String(Date.now()) });
    await barrier(client);

    expect(resyncs(frames)).toEqual([
      { op: "resync", subscription_id: reply.subscription_id, reason, epoch: 1, head_seq: head },
    ]);
    // Still subscribed, from the head.
    expect(changes(frames).map((frame) => frame.seq)).toEqual([live]);
    const resyncAt = frames.findIndex((frame) => frame.op === "resync");
    const changeAt = frames.findIndex((frame) => frame.op === "change");
    expect(resyncAt).toBeLessThan(changeAt);
    writer.close();
    client.close();
  }

  it("when since_seq is below the history floor", async () => {
    const namespace = "sub-12";
    const writer = await connect(namespace);
    for (let i = 0; i < 4; i++) {
      await write(writer, { "data/a.json": String(i) });
    }
    await setHistoryFloor(namespace, 3);
    await expectResync(namespace, { prefix: "data/", since_seq: 2 }, "below_history_floor");

    // At the floor, the backlog is still there.
    const client = await connect(namespace);
    const frames = record(client);
    const reply = await subscribe(client, { prefix: "data/", since_seq: 3 });
    await barrier(client);
    expect(resyncs(frames)).toEqual([]);
    expect(changes(frames).map((frame) => frame.seq)).toEqual([4, 5]);
    expect(reply.backlog).toBe(2);
    writer.close();
    client.close();
  });

  it("when since_seq is past the head", async () => {
    const namespace = "sub-13";
    const writer = await connect(namespace);
    const head = await write(writer, { "a.md": "a" });
    await expectResync(namespace, { prefix: "", since_seq: head + 5 }, "ahead_of_head");
    writer.close();
  });

  it("when the epoch is not the current one", async () => {
    await expectResync("sub-14", { prefix: "", since_seq: 0, epoch: 7 }, "epoch_changed");
  });

  it(`when more than ${MAX_BACKLOG_COMMITS} commits are missing`, async () => {
    const namespace = "sub-15";
    const writer = await connect(namespace);
    await write(writer, { "data/a.json": "a" });
    // Fake a long history under data/ directly in SQLite: committing it
    // through the socket would take far too long.
    await runInDurableObject(stubFor(namespace), (_instance, state) => {
      const sql = state.storage.sql;
      for (let seq = 2; seq <= MAX_BACKLOG_COMMITS + 2; seq++) {
        sql.exec("INSERT INTO commits (seq, epoch, author, kind, message, created_at) VALUES (?, 1, 'bulk', 'system', '', 0)", seq);
        sql.exec("INSERT INTO file_versions (path, version, commit_seq, content_hash) VALUES ('data/bulk.json', ?, ?, 'h')", seq, seq);
      }
    });
    await expectResync(namespace, { prefix: "data/", since_seq: 1 }, "backlog_too_large");

    // A prefix those commits did not touch has no backlog to replay.
    const client = await connect(namespace);
    const reply = await subscribe(client, { prefix: "talks/", since_seq: 1 });
    expect(reply.backlog).toBe(0);
    await barrier(client);
    writer.close();
    client.close();
  });
});

describe("unsubscribe", () => {
  it("stops the frames of that subscription only", async () => {
    const namespace = "sub-16";
    const writer = await connect(namespace);
    const client = await connect(namespace);
    const frames = record(client);
    const data = await subscribe(client, { prefix: "data/" });
    const talks = await subscribe(client, { prefix: "talks/" });

    expect(await client.ok("unsubscribe", { subscription_id: data.subscription_id })).toEqual({
      subscription_id: data.subscription_id,
      unsubscribed: true,
    });
    await write(writer, { "data/x.json": "1" });
    const talk = await write(writer, { "talks/a.md": "a" });
    await barrier(client);
    expect(changes(frames).map((frame) => [frame.seq, frame.subscriptions])).toEqual([[talk, [talks.subscription_id]]]);

    const again = await client.fails("unsubscribe", { subscription_id: data.subscription_id });
    expect(again).toEqual({
      status: "not_found",
      message: "this connection has no such subscription",
      subscription_id: data.subscription_id,
    });
    expect((await client.fails("unsubscribe", {})).status).toBe("invalid");
    writer.close();
    client.close();
  });

  it("cannot remove another connection's subscription", async () => {
    const namespace = "sub-17";
    const owner = await connect(namespace);
    const other = await connect(namespace);
    const subscription = await subscribe(owner, { prefix: "" });
    expect((await other.fails("unsubscribe", { subscription_id: subscription.subscription_id })).status).toBe("not_found");
    expect(await subscriptionCount(namespace)).toBe(1);
    owner.close();
    other.close();
  });
});

describe("subscription lifecycle", () => {
  it("is deleted when its socket closes", async () => {
    const namespace = "sub-18";
    const client = await connect(namespace);
    await subscribe(client, { prefix: "" });
    await subscribe(client, { prefix: "data/" });
    expect(await subscriptionCount(namespace)).toBe(2);
    client.close();
    await vi.waitFor(async () => expect(await subscriptionCount(namespace)).toBe(0), { timeout: 5000, interval: 20 });
  });

  it("survives hibernation, with an attachment holding only the connection", async () => {
    const namespace = "sub-19";
    const writer = await connect(namespace);
    const client = await connect(namespace);
    const frames = record(client);
    const reply = await subscribe(client, { prefix: "data/" });

    // The object is evicted; the sockets stay open. The next message wakes
    // a fresh instance, which rebuilds its index from SQLite.
    await evictDurableObject(stubFor(namespace));
    const seq = await write(writer, { "data/x.json": "1" });
    await barrier(client);
    expect(changes(frames).map((frame) => [frame.seq, frame.subscriptions])).toEqual([[seq, [reply.subscription_id]]]);

    const attachments = await runInDurableObject(stubFor(namespace), (_instance, state) =>
      state.getWebSockets().map((ws) => JSON.stringify(ws.deserializeAttachment())),
    );
    for (const attachment of attachments) {
      expect(Object.keys(JSON.parse(attachment))).toEqual(["conn_id", "token_id", "expires_at"]);
      expect(attachment.length).toBeLessThan(16 * 1024);
    }
    writer.close();
    client.close();
  });

  it("keeps answering heartbeats without the object, and keeps the subscription", async () => {
    const namespace = "sub-20";
    const writer = await connect(namespace);
    const client = await connect(namespace);
    const frames = record(client);
    await subscribe(client, { prefix: "" });

    const pong = new Promise<void>((resolve) => {
      client.socket.addEventListener("message", (event) => {
        if (event.data === '{"op":"pong"}') {
          resolve();
        }
      });
    });
    client.socket.send('{"op":"ping"}');
    await pong;
    // Answered by the runtime's auto-response, not by webSocketMessage.
    const timestamps = await runInDurableObject(stubFor(namespace), (_instance, state) =>
      state.getWebSockets().map((ws) => state.getWebSocketAutoResponseTimestamp(ws)),
    );
    expect(timestamps.some((timestamp) => timestamp !== null)).toBe(true);

    const seq = await write(writer, { "a.md": "a" });
    await barrier(client);
    expect(changes(frames).map((frame) => frame.seq)).toEqual([seq]);
    writer.close();
    client.close();
  });

  it("is cleared, with its socket, when the epoch changes", async () => {
    const namespace = "sub-21";
    const client = await connect(namespace);
    await subscribe(client, { prefix: "" });
    expect(await subscriptionCount(namespace)).toBe(1);

    const bumped = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/bump-epoch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(bumped.status).toBe(200);
    expect(await client.closed).toEqual({ code: EPOCH_CHANGED_CLOSE_CODE, reason: "epoch_changed" });
    expect(await subscriptionCount(namespace)).toBe(0);

    // A client that comes back with the old epoch is told to resync.
    const again = await connect(namespace);
    const frames = record(again);
    const reply = await subscribe(again, { prefix: "", since_seq: 0, epoch: 1 });
    await barrier(again);
    expect(resyncs(frames)).toEqual([
      { op: "resync", subscription_id: reply.subscription_id, reason: "epoch_changed", epoch: 2, head_seq: 0 },
    ]);
    again.close();
  });

  it("ends when its token has expired: the socket is refused instead of told", async () => {
    const namespace = "sub-22";
    const writer = await connect(namespace);
    const issued = await issueToken(namespace, { name: "watcher", kind: "backend", access: "read" });
    const client = await connect(namespace, issued.token);
    const frames = record(client);
    await subscribe(client, { prefix: "" });

    // Expiry is at least a minute away; move it into the past instead of waiting.
    await runInDurableObject(stubFor(namespace), (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as { token_id: string | null };
        if (attachment.token_id === issued.id) {
          ws.serializeAttachment({ ...attachment, expires_at: Date.now() - 1 });
        }
      }
    });
    await write(writer, { "a.md": "a" });

    expect(await client.closed).toEqual({ code: TOKEN_REFUSED_CLOSE_CODE, reason: "forbidden" });
    expect(changes(frames)).toEqual([]);
    expect(frames.at(-1)).toEqual({ op: "forbidden", message: "this token has expired" });
    expect(await subscriptionCount(namespace)).toBe(0);
    writer.close();
  });

  it("ends when its token is revoked", async () => {
    const namespace = "sub-23";
    const issued = await issueToken(namespace, { name: "watcher", kind: "backend", access: "read" });
    const client = await connect(namespace, issued.token);
    await subscribe(client, { prefix: "" });
    const admin = await connect(namespace, ADMIN_TOKEN);
    await admin.ok("token_revoke", { token_id: issued.id });
    expect((await client.closed).code).toBe(TOKEN_REFUSED_CLOSE_CODE);
    expect(await subscriptionCount(namespace)).toBe(0);
    admin.close();
  });
});

describe("read", () => {
  it("returns the head seq, to subscribe from without a gap", async () => {
    const namespace = "sub-24";
    const writer = await connect(namespace);
    const seq = await write(writer, { "data/prices.json": "{}" });
    const read = await writer.read("data/prices.json");
    expect(read.head_seq).toBe(seq);
    writer.close();
  });
});

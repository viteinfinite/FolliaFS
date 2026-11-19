import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type Change,
  ClientClosedError,
  ConflictError,
  connect,
  EpochChangedError,
  type FolliaClient,
  FolliaError,
  ForbiddenError,
  InvalidError,
  type LiveFrame,
  type Resync,
  StaleSessionError,
  TransportError,
} from "../src/index.js";
import { type FakeConnection, FakeServer, type Frame } from "./fake-server.js";

let server: FakeServer;
let client: FolliaClient | undefined;

beforeEach(async () => {
  server = await FakeServer.start();
});

afterEach(async () => {
  client?.close();
  client = undefined;
  await server.stop();
});

/** Connects a client with short reconnect delays, and returns it with its first server-side connection. */
async function connectClient(onClose?: (error: Error) => void): Promise<[FolliaClient, FakeConnection]> {
  const connection = server.nextConnection();
  client = await connect({
    url: server.url,
    namespace: "demo",
    token: "secret-token",
    reconnect: { initialDelayMs: 5, maxDelayMs: 20 },
    onClose,
  });
  return [client, await connection];
}

function change(subscription: string, seq: number): Frame {
  return {
    op: "change",
    subscriptions: [subscription],
    seq,
    epoch: 1,
    author: "bot",
    kind: "agent",
    message: "",
    created_at: 0,
    reverts_seq: null,
    files: [{ path: "data/a.json", version: seq, deleted: false, content_hash: "h" }],
  };
}

function subscribeReply(id: string, head: number, backlog: number, epoch = 1): Frame {
  return { subscription_id: id, prefix: "data/", epoch, head_seq: head, backlog };
}

describe("requests", () => {
  it("offer the token as a subprotocol and keep the hello", async () => {
    server.hello = { epoch: 3, head_seq: 9 };
    const [follia, connection] = await connectClient();
    expect(connection.protocols).toEqual(["follia.v1", "follia.token.secret-token", "follia.auth-close"]);
    expect(follia.hello).toEqual({ epoch: 3, head_seq: 9 });
  });

  it("are pipelined: replies in any order reach their callers", async () => {
    const [follia, connection] = await connectClient();
    const read = follia.read(["a.md"]);
    const list = follia.list("talks/");
    const first = await connection.nextRequest();
    const second = await connection.nextRequest();
    expect([first.op, second.op]).toEqual(["read", "list"]);
    expect(first.id).not.toEqual(second.id);

    connection.reply(second, { prefix: "talks/", entries: [] });
    connection.reply(first, { files: [], epoch: 1, head_seq: 0 });
    expect(await list).toEqual({ prefix: "talks/", entries: [] });
    expect(await read).toEqual({ files: [], epoch: 1, head_seq: 0 });
  });

  it("fail with a typed error carrying the server's body", async () => {
    const [follia, connection] = await connectClient();
    const conflictBody = { status: "conflict", scope: "file", path: "a.md", expected: 1, diff: "@@ -1 +1 @@" };
    const cases: [Frame, new (...args: never[]) => Error][] = [
      [conflictBody, ConflictError],
      [{ status: "forbidden", message: "outside this token's paths" }, ForbiddenError],
      [{ status: "invalid", message: "bad", details: [] }, InvalidError],
      [{ status: "something_new" }, FolliaError],
    ];
    for (const [body, ErrorClass] of cases) {
      const reply = follia.read(["a.md"]);
      connection.fail(await connection.nextRequest(), body);
      const error = await reply.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ErrorClass);
      expect((error as FolliaError).body).toEqual(body);
      expect((error as FolliaError).status).toBe(body.status);
    }
  });

  it("fail once the client is closed", async () => {
    const [follia, connection] = await connectClient();
    const pending = follia.read(["a.md"]);
    await connection.nextRequest();
    follia.close();
    await expect(pending).rejects.toBeInstanceOf(ClientClosedError);
    await expect(follia.list("")).rejects.toBeInstanceOf(ClientClosedError);
  });
});

describe("connecting", () => {
  it("fails with a TransportError when nothing listens", async () => {
    const closed = await FakeServer.start();
    const url = closed.url;
    await closed.stop();
    await expect(connect({ url, namespace: "demo", token: "t" })).rejects.toBeInstanceOf(TransportError);
  });

  it("keeps trying while the server is down, then resubscribes", async () => {
    const [follia, connection] = await connectClient();
    const subscribed = follia.subscribe("", { onChange: () => {} });
    connection.reply(await connection.nextRequest(), subscribeReply("s1", 4, 0));
    await subscribed;

    // The server goes away for several reconnect attempts (each refused).
    const port = server.port;
    await server.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    server = await FakeServer.start(port);
    const again = await server.nextConnection();
    expect(await again.nextRequest()).toMatchObject({ op: "subscribe", since_seq: 4 });
  });
});

describe("commit", () => {
  it("generates an idempotency key and retries once with it after a transport failure", async () => {
    const [follia, connection] = await connectClient();
    const committed = follia.commit({ ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }] });
    const first = await connection.nextRequest();
    expect(first.op).toBe("commit");
    expect(typeof first.idempotency_key).toBe("string");

    // The reply is lost with the connection; the client reconnects and resends.
    const reconnected = server.nextConnection();
    connection.drop();
    const second = await (await reconnected).nextRequest();
    expect(second.op).toBe("commit");
    expect(second.idempotency_key).toBe(first.idempotency_key);
    expect(second.ops).toEqual(first.ops);
    (await reconnected).reply(second, { seq: 4, epoch: 1, files: [], replayed: true });
    expect(await committed).toEqual({ seq: 4, epoch: 1, files: [], replayed: true });
  });

  it("passes the epoch the base versions were read in", async () => {
    const [follia, connection] = await connectClient();
    const committed = follia.commit({ ops: [], epoch: 7, idempotency_key: "k-epoch" });
    const request = await connection.nextRequest();
    expect(request).toMatchObject({ op: "commit", epoch: 7, idempotency_key: "k-epoch" });
    connection.fail(request, { status: "epoch_changed", epoch: 8 });
    await expect(committed).rejects.toBeInstanceOf(EpochChangedError);
  });

  it("keeps a caller's key and does not retry a server error", async () => {
    const [follia, connection] = await connectClient();
    const committed = follia.commit({ ops: [], idempotency_key: "k-1" });
    const request = await connection.nextRequest();
    expect(request.idempotency_key).toBe("k-1");
    connection.fail(request, { status: "conflict", scope: "file", path: "a.md" });
    await expect(committed).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("revert", () => {
  it("sends seq and paths with an idempotency key, and resends it with the same key after a transport failure", async () => {
    const [follia, connection] = await connectClient();
    const reverted = follia.revert({ seq: 3, paths: ["a.md"] });
    const first = await connection.nextRequest();
    expect(first).toMatchObject({ op: "revert", seq: 3, paths: ["a.md"] });
    expect(typeof first.idempotency_key).toBe("string");

    const reconnected = server.nextConnection();
    connection.drop();
    const second = await (await reconnected).nextRequest();
    expect(second).toMatchObject({ op: "revert", seq: 3, idempotency_key: first.idempotency_key });
    (await reconnected).reply(second, { seq: 5, epoch: 1, files: [], reverts_seq: 3 });
    expect(await reverted).toEqual({ seq: 5, epoch: 1, files: [], reverts_seq: 3 });
  });
});

describe("onConnectionChange", () => {
  it("reports a lost connection and the reconnect, not the first connection", async () => {
    const changes: boolean[] = [];
    const connection = server.nextConnection();
    client = await connect({
      url: server.url,
      namespace: "demo",
      token: "t",
      reconnect: { initialDelayMs: 5, maxDelayMs: 20 },
      onConnectionChange: (connected) => changes.push(connected),
    });
    expect(changes).toEqual([]);
    const reconnected = server.nextConnection();
    (await connection).drop();
    await reconnected;
    await vi.waitFor(() => expect(changes).toEqual([false, true]));
  });
});

describe("subscribe", () => {
  it("delivers the backlog then live changes, and resumes from the last seq after a reconnect", async () => {
    const [follia, connection] = await connectClient();
    const seen: number[] = [];
    const subscribed = follia.subscribe("data/", { sinceSeq: 3, onChange: (c: Change) => seen.push(c.seq) });
    const request = await connection.nextRequest();
    expect(request).toMatchObject({ op: "subscribe", prefix: "data/", since_seq: 3 });
    expect(request.epoch).toBeUndefined();
    // The reply and its backlog in one burst, then a live change.
    connection.reply(request, subscribeReply("s1", 5, 1));
    connection.send(change("s1", 5));
    connection.send(change("other", 6));
    connection.send(change("s1", 7));
    const handle = await subscribed;
    await vi.waitFor(() => expect(seen).toEqual([5, 7]));
    expect(handle.lastSeq).toBe(7);

    const reconnected = server.nextConnection();
    connection.drop();
    const again = await reconnected;
    const resubscribe = await again.nextRequest();
    expect(resubscribe).toMatchObject({ op: "subscribe", prefix: "data/", since_seq: 7, epoch: 1 });
    again.reply(resubscribe, subscribeReply("s2", 9, 1));
    again.send(change("s2", 8));
    // A frame for the old id is ignored: that subscription is gone.
    again.send(change("s1", 9));
    again.send(change("s2", 10));
    await vi.waitFor(() => expect(seen).toEqual([5, 7, 8, 10]));
  });

  it("resumes from the last delivered seq when the backlog was cut short", async () => {
    const [follia, connection] = await connectClient();
    const seen: number[] = [];
    const subscribed = follia.subscribe("data/", { sinceSeq: 1, onChange: (c: Change) => seen.push(c.seq) });
    const request = await connection.nextRequest();
    connection.reply(request, subscribeReply("s1", 9, 3));
    connection.send(change("s1", 2));
    const handle = await subscribed;
    await vi.waitFor(() => expect(seen).toEqual([2]));
    expect(handle.lastSeq).toBe(2);

    const reconnected = server.nextConnection();
    connection.drop();
    const again = await reconnected;
    expect(await again.nextRequest()).toMatchObject({ op: "subscribe", since_seq: 2 });
  });

  it("starts from the head without sinceSeq, and resumes from it", async () => {
    const [follia, connection] = await connectClient();
    const subscribed = follia.subscribe("", { onChange: () => {} });
    const request = await connection.nextRequest();
    expect(request.since_seq).toBeUndefined();
    connection.reply(request, subscribeReply("s1", 12, 0));
    expect((await subscribed).lastSeq).toBe(12);

    const reconnected = server.nextConnection();
    connection.drop();
    expect(await (await reconnected).nextRequest()).toMatchObject({ since_seq: 12, epoch: 1 });
  });

  it("calls onResync and goes on from the head it names", async () => {
    const [follia, connection] = await connectClient();
    const resyncs: Resync[] = [];
    const subscribed = follia.subscribe("data/", {
      sinceSeq: 2,
      onChange: () => {},
      onResync: (resync: Resync) => resyncs.push(resync),
    });
    const request = await connection.nextRequest();
    connection.reply(request, subscribeReply("s1", 40, 0));
    connection.send({ op: "resync", subscription_id: "s1", reason: "below_history_floor", epoch: 1, head_seq: 40 });
    const handle = await subscribed;
    await vi.waitFor(() => expect(resyncs).toEqual([{ reason: "below_history_floor", epoch: 1, head_seq: 40 }]));
    expect(handle.lastSeq).toBe(40);
  });

  it("survives an epoch change: requests fail, the subscription comes back and is told to resync", async () => {
    const [follia, connection] = await connectClient();
    const resyncs: Resync[] = [];
    const subscribed = follia.subscribe("", { onChange: () => {}, onResync: (resync: Resync) => resyncs.push(resync) });
    connection.reply(await connection.nextRequest(), subscribeReply("s1", 5, 0));
    await subscribed;

    const pending = follia.read(["a.md"]);
    await connection.nextRequest();
    server.hello = { epoch: 2, head_seq: 3 };
    const reconnected = server.nextConnection();
    connection.send({ op: "epoch_changed", epoch: 2 });
    connection.close(4001, "epoch_changed");
    await expect(pending).rejects.toBeInstanceOf(EpochChangedError);

    // The old epoch goes with the resubscription; the server answers with a resync.
    const again = await reconnected;
    const resubscribe = await again.nextRequest();
    expect(resubscribe).toMatchObject({ op: "subscribe", since_seq: 5, epoch: 1 });
    again.reply(resubscribe, subscribeReply("s2", 3, 0, 2));
    again.send({ op: "resync", subscription_id: "s2", reason: "epoch_changed", epoch: 2, head_seq: 3 });
    await vi.waitFor(() => expect(resyncs).toEqual([{ reason: "epoch_changed", epoch: 2, head_seq: 3 }]));
    expect(follia.hello).toEqual({ epoch: 2, head_seq: 3 });
  });

  it("rejects when the server refuses the subscription", async () => {
    const [follia, connection] = await connectClient();
    const subscribed = follia.subscribe("../x", { onChange: () => {} });
    connection.fail(await connection.nextRequest(), { status: "invalid", message: "bad prefix", details: [] });
    await expect(subscribed).rejects.toBeInstanceOf(InvalidError);
  });

  it("stops delivering after unsubscribe", async () => {
    const [follia, connection] = await connectClient();
    const seen: number[] = [];
    const subscribed = follia.subscribe("", { onChange: (c: Change) => seen.push(c.seq) });
    connection.reply(await connection.nextRequest(), subscribeReply("s1", 0, 0));
    const handle = await subscribed;
    const unsubscribed = handle.unsubscribe();
    const request = await connection.nextRequest();
    expect(request).toMatchObject({ op: "unsubscribe", subscription_id: "s1" });
    connection.send(change("s1", 1));
    connection.reply(request, { subscription_id: "s1", unsubscribed: true });
    await unsubscribed;
    expect(seen).toEqual([]);
  });
});

describe("leases", () => {
  it("sends lease, release and leases, and routes lease frames to onLease without moving the resume point", async () => {
    const [follia, connection] = await connectClient();

    const leased = follia.lease("data/a.json", { ttl_seconds: 60, bind_to_connection: true });
    const leaseRequest = await connection.nextRequest();
    expect(leaseRequest).toMatchObject({ op: "lease", path: "data/a.json", ttl_seconds: 60, bind_to_connection: true });
    connection.reply(leaseRequest, { granted: false, path: "data/a.json", holder: "other", expires_at: 9 });
    expect(await leased).toEqual({ granted: false, path: "data/a.json", holder: "other", expires_at: 9 });

    const released = follia.release("data/a.json");
    const releaseRequest = await connection.nextRequest();
    expect(releaseRequest).toMatchObject({ op: "release", path: "data/a.json" });
    connection.reply(releaseRequest, { path: "data/a.json", released: false });
    expect(await released).toEqual({ path: "data/a.json", released: false });

    const listed = follia.leases("data/");
    const leasesRequest = await connection.nextRequest();
    expect(leasesRequest).toMatchObject({ op: "leases", prefix: "data/" });
    connection.reply(leasesRequest, { prefix: "data/", leases: [] });
    expect(await listed).toEqual({ prefix: "data/", leases: [] });

    const events: string[] = [];
    const subscribed = follia.subscribe("data/", {
      onChange: () => {},
      onLease: (event) => events.push(`${event.op} ${event.path}`),
    });
    const subscribe = await connection.nextRequest();
    connection.reply(subscribe, subscribeReply("s1", 4, 0));
    const handle = await subscribed;
    connection.send({ op: "lease", subscriptions: ["s1"], path: "data/a.json", holder: "bot", expires_at: 9 });
    connection.send({ op: "lease", subscriptions: ["other"], path: "data/b.json", holder: "bot", expires_at: 9 });
    connection.send({ op: "lease_released", subscriptions: ["s1"], path: "data/a.json" });
    await vi.waitFor(() => expect(events).toEqual(["lease data/a.json", "lease_released data/a.json"]));
    expect(handle.lastSeq).toBe(4);
  });
});

describe("a refused token", () => {
  it("ends queued work when the token is refused before hello on reconnect", async () => {
    const closed = vi.fn();
    const [follia, connection] = await connectClient(closed);
    const pending = follia.commit({ ops: [] });
    await connection.nextRequest();
    server.refuseToken = true;
    connection.drop();
    await expect(pending).rejects.toBeInstanceOf(ForbiddenError);
    await expect(follia.list()).rejects.toBeInstanceOf(ForbiddenError);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("stops the client: no reconnect, onClose with a ForbiddenError", async () => {
    const closes: Error[] = [];
    const [follia, connection] = await connectClient((error) => closes.push(error));
    const pending = follia.read(["a.md"]);
    await connection.nextRequest();
    connection.send({ op: "forbidden", message: "this token was revoked" });
    connection.close(4003, "forbidden");
    await expect(pending).rejects.toBeInstanceOf(ForbiddenError);
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toBeInstanceOf(ForbiddenError);
    await expect(follia.read(["a.md"])).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("live co-editing", () => {
  it("sends the live ops and routes live frames to their listeners", async () => {
    const [follia, connection] = await connectClient();
    const frames: LiveFrame[] = [];
    const stop = follia.onLive((frame) => frames.push(frame));

    const opened = follia.liveOpen("talks/a.md");
    const openRequest = await connection.nextRequest();
    expect(openRequest).toMatchObject({ op: "live_open", path: "talks/a.md" });
    connection.reply(openRequest, { path: "talks/a.md", live: true, editors: 1, session: null });
    expect(await opened).toEqual({ path: "talks/a.md", live: true, editors: 1, session: null });

    const start = { op: "live_start", path: "talks/a.md", session_id: "s1", base_version: 7, state: "AA==" };
    connection.send(start);
    const sent = follia.liveUpdate("talks/a.md", "s1", "AQID");
    const updateRequest = await connection.nextRequest();
    expect(updateRequest).toMatchObject({ op: "live_update", path: "talks/a.md", session_id: "s1", update: "AQID" });
    connection.fail(updateRequest, { status: "stale_session", path: "talks/a.md", session_id: null, message: "reload" });
    await expect(sent).rejects.toBeInstanceOf(StaleSessionError);
    expect(frames).toEqual([start]);

    stop();
    connection.send({ ...start, session_id: "s2" });
    const closed = follia.liveClose("talks/a.md");
    const closeRequest = await connection.nextRequest();
    expect(closeRequest).toMatchObject({ op: "live_close", path: "talks/a.md" });
    connection.reply(closeRequest, { path: "talks/a.md", closed: true });
    await closed;
    expect(frames).toEqual([start]);
  });
});

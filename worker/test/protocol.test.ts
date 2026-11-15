import { describe, expect, it } from "vitest";

import { connect, uniqueFolder } from "./helpers";

describe("message protocol", () => {
  it("answers pipelined requests in order, with matching ids", async () => {
    const client = await connect();
    const folder = uniqueFolder("pipeline");
    const ids = ["a", 2, "c", 4];
    const replies = Promise.all(ids.map((id) => client.waitFor(id)));
    client.socket.send(
      JSON.stringify({ id: "a", op: "commit", idempotency_key: crypto.randomUUID(), ops: [{ op: "write", path: `${folder}/x`, content: "1", expect: "absent" }] }),
    );
    client.socket.send(JSON.stringify({ id: 2, op: "read", paths: [`${folder}/x`] }));
    client.socket.send(
      JSON.stringify({ id: "c", op: "commit", idempotency_key: crypto.randomUUID(), ops: [{ op: "edit", path: `${folder}/x`, old: "1", new: "2", expect: 1 }] }),
    );
    client.socket.send(JSON.stringify({ id: 4, op: "read", paths: [`${folder}/x`] }));
    const [first, second, third, fourth] = await replies;

    expect(client.received.map((reply) => reply.id)).toEqual(ids);
    expect(first.result).toMatchObject({ files: [{ version: 1 }] });
    expect(second.result).toMatchObject({ files: [{ content: "1", version: 1 }] });
    expect(third.result).toMatchObject({ files: [{ version: 2 }] });
    expect(fourth.result).toMatchObject({ files: [{ content: "2", version: 2 }] });
    client.close();
  });

  it("answers unparseable frames with id null and invalid", async () => {
    const client = await connect();
    expect(await client.sendRaw("{not json")).toMatchObject({ id: null, error: { status: "invalid" } });
    expect(await client.sendRaw('{"op":"read","paths":[]}')).toMatchObject({ id: null, error: { status: "invalid" } });
    expect(await client.sendRaw("[1,2]")).toMatchObject({ id: null, error: { status: "invalid" } });
    expect(await client.sendRaw(new ArrayBuffer(8))).toMatchObject({
      id: null,
      error: { status: "invalid" },
    });
    client.close();
  });

  it("rejects unknown ops and requests without an op, keeping the id", async () => {
    const client = await connect();
    expect(await client.send("frobnicate", { prefix: "" })).toMatchObject({ id: 1, error: { status: "invalid" } });
    expect(await client.sendRaw('{"id":"x"}', "x")).toMatchObject({ id: "x", error: { status: "invalid" } });
    client.close();
  });

  it("answers the ping heartbeat with pong", async () => {
    const client = await connect();
    const pong = new Promise<string>((resolve) =>
      client.socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true }),
    );
    client.socket.send('{"op":"ping"}');
    expect(await pong).toBe('{"op":"pong"}');
    client.close();
  });

  it("validates read, list and batch arguments", async () => {
    const client = await connect();
    expect((await client.fails("read", { paths: "a.md" })).status).toBe("invalid");
    expect((await client.fails("read", { paths: ["ok.md", "../escape"] })).status).toBe("invalid");
    expect((await client.fails("list", {})).status).toBe("invalid");
    expect((await client.fails("batch", { requests: new Array(101).fill({ op: "list", prefix: "" }) })).status).toBe(
      "invalid",
    );
    client.close();
  });

  it("runs batches of reads and lists, each with its own result or error", async () => {
    const client = await connect();
    const folder = uniqueFolder("batch");
    await client.commit({ ops: [{ op: "write", path: `${folder}/a.md`, content: "A", expect: "absent" }] });
    const result = await client.ok("batch", {
      requests: [
        { op: "read", paths: [`${folder}/a.md`] },
        { op: "list", prefix: folder },
        { op: "commit", ops: [] },
        { op: "read", paths: ["/absolute"] },
      ],
    });
    expect(result).toMatchObject({
      results: [
        { result: { files: [{ path: `${folder}/a.md`, content: "A" }] } },
        { result: { prefix: `${folder}/`, entries: [{ path: `${folder}/a.md` }] } },
        { error: { status: "invalid" } },
        { error: { status: "invalid" } },
      ],
    });
    client.close();
  });
});

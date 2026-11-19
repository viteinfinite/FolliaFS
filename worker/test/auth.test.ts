import { describe, expect, it } from "vitest";

import { AGENT_TOKEN, BASE_URL, Client, connect, OTHER_TOKEN, READER_TOKEN, uniqueFolder, upgrade } from "./helpers";
import { SELF } from "cloudflare:test";

describe("WebSocket auth", () => {
  it("rejects a request without a token with 401", async () => {
    const response = await upgrade("demo", {});
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ status: "forbidden" });
  });

  it("rejects an unknown token with 401", async () => {
    const response = await upgrade("demo", { Authorization: "Bearer not-a-real-token" });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ status: "forbidden" });
  });

  it("rejects a token for another namespace with 403", async () => {
    const response = await upgrade("demo", { Authorization: `Bearer ${OTHER_TOKEN}` });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ status: "forbidden" });

    const allowed = await upgrade("other", { Authorization: `Bearer ${OTHER_TOKEN}` });
    expect(allowed.status).toBe(101);
    allowed.webSocket?.accept();
    allowed.webSocket?.close();
  });

  it.each([OTHER_TOKEN, "unknown-token"])("signals a refused credential to opted-in socket clients", async (token) => {
    const response = await upgrade("demo", { "Sec-WebSocket-Protocol": `follia.v1, follia.token.${token}, follia.auth-close` });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", e => resolve(e.code)));
    socket.accept();
    expect(await closed).toBe(4003);
  });

  it("requires an Upgrade", async () => {
    const response = await SELF.fetch(`${BASE_URL}/v1/ns/demo/ws`, {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(response.status).toBe(426);
  });

  it("accepts a token in the subprotocol list and selects only follia.v1", async () => {
    const response = await upgrade("demo", { "Sec-WebSocket-Protocol": `follia.v1, follia.token.${AGENT_TOKEN}` });
    expect(response.status).toBe(101);
    expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("follia.v1");
    const socket = response.webSocket;
    if (socket === null) {
      throw new Error("no socket");
    }
    socket.accept();
    const client = new Client(socket);
    const result = await client.list("");
    expect(result.prefix).toBe("");
    client.close();
  });

  it("refuses subprotocol lists without follia.v1", async () => {
    const response = await upgrade("demo", { "Sec-WebSocket-Protocol": `follia.token.${AGENT_TOKEN}` });
    expect(response.status).toBe(400);
  });

  it("ignores a client-supplied X-Follia-Caller", async () => {
    const forged = JSON.stringify({ identity: "mallory", kind: "human", admin: true, access: "write" });

    const withoutToken = await upgrade("demo", { "X-Follia-Caller": forged });
    expect(withoutToken.status).toBe(401);

    // With a read-only token, the forged write access must not apply, and
    // the commit must not be recorded as mallory.
    const response = await upgrade("demo", { Authorization: `Bearer ${READER_TOKEN}`, "X-Follia-Caller": forged });
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (socket === null) {
      throw new Error("no socket");
    }
    socket.accept();
    const client = new Client(socket);
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: `${uniqueFolder("forged")}/a.md`, content: "x", expect: "absent" }],
    });
    expect(error.status).toBe("forbidden");
    client.close();
  });

  it("lets a read-only token read and list but not commit", async () => {
    const folder = uniqueFolder("readonly");
    const writer = await connect("demo", AGENT_TOKEN);
    await writer.commit({ ops: [{ op: "write", path: `${folder}/a.md`, content: "hello", expect: "absent" }] });

    const reader = await connect("demo", READER_TOKEN);
    expect(await reader.content(`${folder}/a.md`)).toBe("hello");
    expect((await reader.list(folder)).entries.map((entry) => entry.path)).toEqual([`${folder}/a.md`]);

    const error = await reader.fails("commit", {
      ops: [{ op: "write", path: `${folder}/a.md`, content: "bye", expect: 1 }],
    });
    expect(error.status).toBe("forbidden");
    expect(await reader.content(`${folder}/a.md`)).toBe("hello");
    writer.close();
    reader.close();
  });
});

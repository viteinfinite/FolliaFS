import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { TOKEN_REFUSED_CLOSE_CODE } from "../src/namespace-do";
import type { LogResult } from "../src/ops/log";
import type { CreatedToken, ListedToken } from "../src/tokens/ops";
import { hashToken } from "../src/tokens/secret";
import { ADMIN_TOKEN, AGENT_TOKEN, Client, connect, issueToken, put, rawUpgrade, stubFor, upgrade } from "./helpers";

const HOUR = 3600;

async function tokensOf(namespace: string): Promise<ListedToken[]> {
  const admin = await connect(namespace, ADMIN_TOKEN);
  const { tokens } = (await admin.ok("token_list")) as { tokens: ListedToken[] };
  admin.close();
  return tokens;
}

/** Sets an issued token's expiry in storage (tests cannot wait for a real one). */
function expireInStorage(namespace: string, id: string): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("UPDATE tokens SET expires_at = ? WHERE id = ?", Date.now() - 1, id);
  });
}

/** Sets the expiry carried by the open sockets of a token, as if time had passed. */
function expireOpenSockets(namespace: string, id: string): Promise<number> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    let changed = 0;
    for (const ws of state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as { token_id: string | null };
      if (attachment.token_id === id) {
        ws.serializeAttachment({ ...attachment, expires_at: Date.now() - 1 });
        changed++;
      }
    }
    return changed;
  });
}

describe("token_create, token_list, token_revoke", () => {
  it("creates a token whose secret is shown once and stored only as a hash", async () => {
    const namespace = "cp8-6";
    const created = await issueToken(namespace, { name: "claude-1", kind: "agent", paths: ["talks/**"] });
    expect(created.token).toMatch(/^fol_[A-Za-z0-9_-]{43}$/);
    expect(created).toMatchObject({
      name: "claude-1",
      kind: "agent",
      access: "write",
      paths: ["talks/**"],
      admin: false,
      created_by: "test-admin",
      revoked_at: null,
    });
    expect(created.id).toMatch(/^tok_[0-9a-f]{16}$/);
    expect(created.expires_at - created.created_at).toBe(HOUR * 1000);

    const [listed] = await tokensOf(namespace);
    expect(listed).toEqual({ ...withoutSecret(created), status: "active" });
    expect(JSON.stringify(listed)).not.toContain(created.token);

    const stored = await runInDurableObject(stubFor(namespace), (_instance, state) =>
      state.storage.sql.exec("SELECT * FROM tokens").toArray(),
    );
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(created.token);
    expect(stored[0].token_hash).toBe(await hashToken(created.token));
  });

  it("defaults to write access on every path, and checks its arguments", async () => {
    const namespace = "cp8-7";
    const created = await issueToken(namespace, { name: "ui", kind: "human" });
    expect(created).toMatchObject({ access: "write", paths: ["**"], admin: false });

    const admin = await connect(namespace, ADMIN_TOKEN);
    const bad: Record<string, unknown>[] = [
      { name: "x", kind: "agent" }, // no expires_in
      { name: "x", kind: "agent", expires_in: 10 },
      { name: "x", kind: "agent", expires_in: 366 * 24 * HOUR },
      { name: "", kind: "agent", expires_in: HOUR },
      { name: "has space", kind: "agent", expires_in: HOUR },
      { name: "x", kind: "robot", expires_in: HOUR },
      { name: "x", kind: "agent", access: "admin", expires_in: HOUR },
      { name: "x", kind: "agent", paths: [], expires_in: HOUR },
      { name: "x", kind: "agent", paths: ["a**"], expires_in: HOUR },
      { name: "x", kind: "agent", paths: ["../x"], expires_in: HOUR },
      { name: "x", kind: "human", admin: true, paths: ["talks/**"], expires_in: HOUR },
      { name: "x", kind: "human", admin: true, access: "read", expires_in: HOUR },
      { name: "ui", kind: "human", expires_in: HOUR }, // a token already has that name
    ];
    for (const args of bad) {
      const error = await admin.fails("token_create", args);
      expect(error.status, JSON.stringify(args)).toBe("invalid");
    }
    admin.close();
  });

  it("is for admins only", async () => {
    const namespace = "cp8-8";
    const agent = await connect(namespace, AGENT_TOKEN);
    for (const [op, args] of [
      ["token_create", { name: "x", kind: "agent", expires_in: HOUR }],
      ["token_list", {}],
      ["token_revoke", { token_id: "tok_0000000000000000" }],
    ] as const) {
      expect((await agent.fails(op, args)).status).toBe("forbidden");
    }
    agent.close();

    const issued = await issueToken(namespace, { name: "writer", kind: "human" });
    const writer = await connect(namespace, issued.token);
    expect((await writer.fails("token_create", { name: "y", kind: "agent", expires_in: HOUR })).status).toBe("forbidden");
    writer.close();
  });

  it("lets an issued admin token manage tokens, never beyond its own expiry", async () => {
    const namespace = "cp8-9";
    const nsAdmin = await issueToken(namespace, { name: "owner", kind: "human", admin: true, expires_in: 2 * HOUR });
    const client = await connect(namespace, nsAdmin.token);
    const created = (await client.ok("token_create", { name: "bot", kind: "agent", expires_in: HOUR })) as CreatedToken;
    expect(created.created_by).toBe("owner");
    const tooLong = await client.fails("token_create", { name: "bot-2", kind: "agent", expires_in: 3 * HOUR });
    expect(tooLong.status).toBe("invalid");
    client.close();
  });

  it("revokes idempotently, and reports unknown ids", async () => {
    const namespace = "cp8-10";
    const created = await issueToken(namespace, { name: "temp", kind: "agent" });
    const admin = await connect(namespace, ADMIN_TOKEN);
    const first = (await admin.ok("token_revoke", { token_id: created.id })) as { id: string; revoked_at: number };
    expect(first.id).toBe(created.id);
    const second = (await admin.ok("token_revoke", { token_id: created.id })) as { revoked_at: number };
    expect(second.revoked_at).toBe(first.revoked_at);
    expect(await admin.fails("token_revoke", { token_id: "tok_ffffffffffffffff" })).toMatchObject({ status: "not_found" });
    expect((await admin.fails("token_revoke", {})).status).toBe("invalid");

    admin.close();
    const statuses = (await tokensOf(namespace)).map((token) => [token.name, token.status]);
    expect(statuses).toEqual([["temp", "revoked"]]);
  });

  it("never takes a static token's identity, in any namespace", async () => {
    const namespace = "cp8-31";
    const admin = await connect(namespace, ADMIN_TOKEN);
    // test-agent is a static identity here; other-agent only in `other`.
    for (const name of ["test-agent", "test-admin", "other-agent"]) {
      const error = await admin.fails("token_create", { name, kind: "agent", expires_in: HOUR });
      expect(error, name).toMatchObject({ status: "invalid" });
      expect((error as { message: string }).message).toContain("static token");
    }
    admin.close();
  });

  it("never reuses a name, so two tokens never share an idempotency scope", async () => {
    const namespace = "cp8-32";
    const first = await issueToken(namespace, { name: "writer", kind: "agent" });
    const key = "same-key";
    const commit = { ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }], idempotency_key: key };
    const client = await connect(namespace, first.token);
    await client.commit(commit);
    client.close();

    const admin = await connect(namespace, ADMIN_TOKEN);
    await admin.ok("token_revoke", { token_id: first.id });
    // Revoked (or expired) names stay taken: a new "writer" would replay
    // the first token's stored commits for 24 hours.
    const reused = await admin.fails("token_create", { name: "writer", kind: "agent", expires_in: HOUR });
    expect(reused).toMatchObject({ status: "invalid" });
    await expireInStorage(namespace, (await issueToken(namespace, { name: "short", kind: "agent" })).id);
    const expiredName = await admin.fails("token_create", { name: "short", kind: "agent", expires_in: HOUR });
    expect(expiredName).toMatchObject({ status: "invalid" });
    admin.close();
  });
});

describe("issued tokens on the socket", () => {
  it("work as a bearer token and as a subprotocol, and name every commit", async () => {
    const namespace = "cp8-11";
    const created = await issueToken(namespace, { name: "claude-2", kind: "agent" });

    const bearer = await connect(namespace, created.token);
    const result = await bearer.commit({ ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }] });
    bearer.close();

    const response = await upgrade(namespace, { "Sec-WebSocket-Protocol": `follia.v1, follia.token.${created.token}` });
    expect(response.status).toBe(101);
    expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("follia.v1");
    const socket = response.webSocket;
    if (socket === null) {
      throw new Error("no socket");
    }
    socket.accept();
    const viaProtocol = new Client(socket);
    const log = (await viaProtocol.ok("log", {})) as LogResult;
    expect(log.commits.find((commit) => commit.seq === result.seq)).toMatchObject({ author: "claude-2", kind: "agent" });
    viaProtocol.close();
  });

  it("commit as `system` for a backend token", async () => {
    const namespace = "cp8-12";
    const created = await issueToken(namespace, { name: "cron", kind: "backend" });
    const client = await connect(namespace, created.token);
    await client.commit({ ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }] });
    const log = (await client.ok("log", {})) as LogResult;
    expect(log.commits[0]).toMatchObject({ author: "cron", kind: "system" });
    client.close();
  });

  it("refuses unknown tokens with 401", async () => {
    const namespace = "cp8-13";
    await issueToken(namespace, { name: "someone", kind: "agent" });
    const response = await upgrade(namespace, { Authorization: "Bearer fol_not-a-real-token" });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ status: "forbidden" });
  });

  it("can only read with read access", async () => {
    const namespace = "cp8-14";
    await put(namespace, { "a.md": "hello" });
    const reader = await issueToken(namespace, { name: "viewer", kind: "human", access: "read" });
    const client = await connect(namespace, reader.token);
    expect(await client.content("a.md")).toBe("hello");
    const error = await client.fails("commit", { ops: [{ op: "write", path: "a.md", content: "bye", expect: 1 }] });
    expect(error.status).toBe("forbidden");
    expect((await client.fails("revert", { seq: 1, idempotency_key: "k" })).status).toBe("forbidden");
    client.close();
  });

  it("refuses an expired token at the upgrade", async () => {
    const namespace = "cp8-15";
    const created = await issueToken(namespace, { name: "short", kind: "agent" });
    await expireInStorage(namespace, created.id);
    const response = await upgrade(namespace, { Authorization: `Bearer ${created.token}` });
    expect(response.status).toBe(401);
    expect((await tokensOf(namespace))[0].status).toBe("expired");
  });

  it("closes an open socket on its first request after the token expired", async () => {
    const namespace = "cp8-16";
    const created = await issueToken(namespace, { name: "short", kind: "agent" });
    const client = await connect(namespace, created.token);
    expect((await client.list("")).prefix).toBe("");
    const other = await connect(namespace, AGENT_TOKEN);

    expect(await expireOpenSockets(namespace, created.id)).toBe(1);
    client.socket.send(JSON.stringify({ id: 99, op: "list", prefix: "" }));
    expect(await client.closed).toEqual({ code: TOKEN_REFUSED_CLOSE_CODE, reason: "forbidden" });
    expect(client.events.at(-1)).toEqual({ op: "forbidden", message: "this token has expired" });
    expect(client.received.find((reply) => reply.id === 99)).toBeUndefined();

    // Other sockets are untouched.
    expect((await other.list("")).prefix).toBe("");
    other.close();
  });

  it("closes the sockets of a revoked token, and refuses it afterwards", async () => {
    const namespace = "cp8-17";
    const created = await issueToken(namespace, { name: "doomed", kind: "agent" });
    const first = await connect(namespace, created.token);
    const second = await connect(namespace, created.token);
    const bystander = await connect(namespace, AGENT_TOKEN);

    const admin = await connect(namespace, ADMIN_TOKEN);
    await admin.ok("token_revoke", { token_id: created.id });
    for (const client of [first, second]) {
      expect(await client.closed).toEqual({ code: TOKEN_REFUSED_CLOSE_CODE, reason: "forbidden" });
      expect(client.events.at(-1)).toEqual({ op: "forbidden", message: "this token was revoked" });
    }
    expect((await bystander.list("")).prefix).toBe("");
    expect((await admin.list("")).prefix).toBe("");

    const reconnect = await rawUpgrade(namespace, { Authorization: `Bearer ${created.token}` });
    expect(reconnect.status).toBe(401);
    bystander.close();
    admin.close();
  });

  it("lets a token revoke itself, after answering", async () => {
    const namespace = "cp8-18";
    const nsAdmin = await issueToken(namespace, { name: "owner", kind: "human", admin: true });
    const client = await connect(namespace, nsAdmin.token);
    const reply = await client.ok("token_revoke", { token_id: nsAdmin.id });
    expect(reply).toMatchObject({ id: nsAdmin.id });
    expect(await client.closed).toEqual({ code: TOKEN_REFUSED_CLOSE_CODE, reason: "forbidden" });
  });
});

describe("regex_replace opt-out (contract point 2)", () => {
  it('allows `expect: "any"` for people and backends, refuses it for agents', async () => {
    const namespace = "cp8-19";
    await put(namespace, { "deck/index.html": "<h1>Old</h1>\n" });
    const human = await issueToken(namespace, { name: "alice", kind: "human" });
    const agent = await issueToken(namespace, { name: "bot", kind: "agent" });
    const op = { op: "regex_replace", path: "deck/index.html", pattern: "Old", replacement: "New", expect: "any" };

    const agentClient = await connect(namespace, agent.token);
    const refused = await agentClient.fails("commit", { ops: [op] });
    expect(refused).toMatchObject({ status: "invalid" });
    agentClient.close();

    const humanClient = await connect(namespace, human.token);
    const result = await humanClient.commit({ ops: [op] });
    expect(result.files[0]).toMatchObject({ path: "deck/index.html", version: 2 });
    expect(await humanClient.content("deck/index.html")).toBe("<h1>New</h1>\n");
    // Other ops stay strict, even for people.
    const strict = await humanClient.fails("commit", {
      ops: [{ op: "write", path: "deck/index.html", content: "x", expect: "any" }],
    });
    expect(strict.status).toBe("invalid");
    humanClient.close();
  });
});

function withoutSecret(created: CreatedToken): Omit<CreatedToken, "token"> {
  const { token: _secret, ...rest } = created;
  return rest;
}

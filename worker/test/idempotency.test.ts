import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { IDEMPOTENCY_TTL_MS } from "../src/idempotency";
import { connect, HUMAN_TOKEN, newKey, stubFor, uniqueFolder } from "./helpers";

interface IdempotencyRow {
  token: string;
  key: string;
  expires_at: number;
}

function idempotencyRows(namespace: string): Promise<IdempotencyRow[]> {
  return runInDurableObject(stubFor(namespace), (_instance, state) =>
    state.storage.sql
      .exec<{ token: string; key: string; expires_at: number }>(
        "SELECT token, key, expires_at FROM idempotency ORDER BY expires_at",
      )
      .toArray(),
  );
}

function alarmOf(namespace: string): Promise<number | null> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => state.storage.getAlarm());
}

/** Makes one stored key look expired, as if 24 hours had passed. */
function expireKey(namespace: string, key: string): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("UPDATE idempotency SET expires_at = ? WHERE key = ?", Date.now() - 1, key);
  });
}

describe("idempotency keys", () => {
  it("replays the stored result for the same key and payload, without a second commit", async () => {
    const client = await connect();
    const path = `${uniqueFolder("replay")}/a.md`;
    const args = { ops: [{ op: "write", path, content: "one", expect: "absent" }], idempotency_key: newKey() };

    const first = await client.commit(args);
    expect(first.epoch).toBe(1);
    const headAfterFirst = (await client.list("")).head_seq;
    const second = await client.commit(args);

    expect(first.replayed).toBeUndefined();
    expect(second).toEqual({ ...first, replayed: true });
    expect((await client.list("")).head_seq).toBe(headAfterFirst);
    expect((await client.read(path)).files[0]).toMatchObject({ version: 1 });
    client.close();
  });

  it("refuses a key reused with a different payload", async () => {
    const client = await connect();
    const path = `${uniqueFolder("reuse")}/a.md`;
    const key = newKey();
    await client.commit({ ops: [{ op: "write", path, content: "one", expect: "absent" }], idempotency_key: key });

    const error = await client.fails("commit", {
      ops: [{ op: "write", path, content: "two", expect: "absent" }],
      idempotency_key: key,
    });
    expect(error).toEqual({
      status: "invalid",
      message: "idempotency_key was already used with a different payload",
      details: ["idempotency_key_reused"],
    });
    const messageOnly = await client.fails("commit", {
      ops: [{ op: "write", path, content: "one", expect: "absent" }],
      message: "now with a message",
      idempotency_key: key,
    });
    expect(messageOnly).toMatchObject({ details: ["idempotency_key_reused"] });
    client.close();
  });

  it("does not store failed commits: a retry is evaluated again", async () => {
    const client = await connect();
    const path = `${uniqueFolder("failed")}/a.md`;
    await client.commit({ ops: [{ op: "write", path, content: "in the way", expect: "absent" }] });
    const key = newKey();
    const args = { ops: [{ op: "write", path: path, content: "mine", expect: "absent" }], idempotency_key: key };

    expect((await client.fails("commit", args)).status).toBe("conflict");
    expect((await idempotencyRows("test")).filter((row) => row.key === key)).toEqual([]);

    await client.commit({ ops: [{ op: "delete", path, expect: 1 }] });
    const retried = await client.commit(args);
    expect(retried.replayed).toBeUndefined();
    expect(retried.files).toEqual([{ path, version: 3, deleted: false, content_hash: expect.any(String) }]);
    client.close();
  });

  it("hashes the payload, not the JSON text: key order does not matter", async () => {
    const client = await connect();
    const path = `${uniqueFolder("order")}/prices.json`;
    await client.commit({ ops: [{ op: "write", path, content: '{"tea": 3}', expect: "absent" }] });
    const key = newKey();

    const first = await client.commit({
      ops: [{ op: "patch", path, expect: 1, ops: [{ op: "add", path: "/coffee", value: { size: "l", price: 4 } }] }],
      message: "add coffee",
      idempotency_key: key,
    });
    const reordered = await client.commit({
      idempotency_key: key,
      message: "add coffee",
      ops: [{ ops: [{ value: { price: 4, size: "l" }, path: "/coffee", op: "add" }], expect: 1, path, op: "patch" }],
    });
    expect(reordered).toEqual({ ...first, replayed: true });
    client.close();
  });

  it("scopes keys to the caller identity", async () => {
    const agent = await connect();
    const human = await connect("test", HUMAN_TOKEN);
    const folder = uniqueFolder("scope");
    const key = newKey();
    const byAgent = await agent.commit({ ops: [{ op: "write", path: `${folder}/a.md`, content: "a", expect: "absent" }], idempotency_key: key });
    const byHuman = await human.commit({ ops: [{ op: "write", path: `${folder}/b.md`, content: "b", expect: "absent" }], idempotency_key: key });
    expect(byHuman.replayed).toBeUndefined();
    expect(byHuman.seq).toBeGreaterThan(byAgent.seq);
    agent.close();
    human.close();
  });

  it("requires a well-formed key", async () => {
    const client = await connect();
    const ops = [{ op: "write", path: `${uniqueFolder("keys")}/a.md`, content: "x", expect: "absent" }];
    // `send` adds a key only when none is given, so pass `undefined` explicitly.
    const missing = await client.fails("commit", { ops, idempotency_key: undefined });
    expect(missing).toMatchObject({ status: "invalid", message: expect.stringContaining("idempotency_key") });
    for (const key of ["", "k".repeat(129), "caffè", "line\nbreak", 42]) {
      expect((await client.fails("commit", { ops, idempotency_key: key })).status, String(key)).toBe("invalid");
    }
    expect((await client.commit({ ops, idempotency_key: "k".repeat(128) })).seq).toBeGreaterThan(0);
    client.close();
  });
});

describe("the alarm", () => {
  it("is not armed while there is no work", async () => {
    // A namespace that has never committed has no idempotency rows.
    expect(await alarmOf("alarm-idle")).toBeNull();
    const client = await connect("epoch-10");
    await client.read("nothing.md");
    expect(await alarmOf("epoch-10")).toBeNull();
    client.close();
  });

  it("is armed for the earliest key expiry after a commit", async () => {
    const client = await connect("epoch-10");
    const before = Date.now();
    await client.commit({ ops: [{ op: "write", path: `${uniqueFolder("armed")}/a.md`, content: "x", expect: "absent" }] });
    const rows = await idempotencyRows("epoch-10");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].expires_at).toBeGreaterThanOrEqual(before + IDEMPOTENCY_TTL_MS);
    expect(await alarmOf("epoch-10")).toBe(rows[0].expires_at);
    client.close();
  });

  it("deletes expired keys, re-arms for the rest, and leaves the alarm to history pruning when none are left", async () => {
    const namespace = "epoch-11";
    const client = await connect(namespace);
    const folder = uniqueFolder("expiry");
    const oldKey = newKey();
    const newerKey = newKey();
    const oldArgs = { ops: [{ op: "write", path: `${folder}/a.md`, content: "a", expect: "absent" }], idempotency_key: oldKey };
    await client.commit(oldArgs);
    await client.commit({ ops: [{ op: "write", path: `${folder}/b.md`, content: "b", expect: "absent" }], idempotency_key: newerKey });

    await expireKey(namespace, oldKey);
    expect(await runDurableObjectAlarm(stubFor(namespace))).toBe(true);
    const left = await idempotencyRows(namespace);
    expect(left.map((row) => row.key)).toEqual([newerKey]);
    expect(await alarmOf(namespace)).toBe(left[0].expires_at);

    // The expired key is forgotten: the same request is evaluated again (and conflicts).
    expect((await client.fails("commit", oldArgs)).status).toBe("conflict");

    await expireKey(namespace, newerKey);
    expect(await runDurableObjectAlarm(stubFor(namespace))).toBe(true);
    expect(await idempotencyRows(namespace)).toEqual([]);
    // No key is left; the only work is history pruning, once the first
    // commit above the floor is older than the 30-day retention.
    const alarm = await alarmOf(namespace);
    expect(alarm).not.toBeNull();
    expect(alarm ?? 0).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    client.close();
  });
});

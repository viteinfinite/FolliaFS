import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { controlPlane } from "../src/control-do";
import { EPOCH_CHANGED_CLOSE_CODE } from "../src/namespace-do";
import {
  ADMIN_TOKEN,
  AGENT_TOKEN,
  BASE_URL,
  connect,
  ensureNamespace,
  HUMAN_TOKEN,
  newKey,
  stubFor,
  uniqueFolder,
} from "./helpers";

function bumpRequest(namespace: string, token?: string, method = "POST"): Promise<Response> {
  const headers: Record<string, string> = token === undefined ? {} : { Authorization: `Bearer ${token}` };
  return SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/bump-epoch`, { method, headers });
}

async function bump(namespace: string): Promise<number> {
  await ensureNamespace(namespace);
  const response = await bumpRequest(namespace, ADMIN_TOKEN);
  expect(response.status).toBe(200);
  const body: { namespace: string; epoch: number } = await response.json();
  expect(body.namespace).toBe(namespace);
  return body.epoch;
}

function tableCount(namespace: string, table: "idempotency" | "connections"): Promise<number> {
  return runInDurableObject(stubFor(namespace), (_instance, state) =>
    state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).one().count,
  );
}

function localEpoch(namespace: string): Promise<string> {
  return runInDurableObject(stubFor(namespace), (_instance, state) =>
    state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").one().value,
  );
}

describe("ControlDO", () => {
  it("starts a namespace at epoch 1 and bumps it", async () => {
    const control = controlPlane(env);
    expect(await control.epochOf("control-a")).toBe(1);
    expect(await control.epochOf("control-a")).toBe(1);
    expect(await control.bumpEpoch("control-a")).toBe(2);
    expect(await control.bumpEpoch("control-a")).toBe(3);
    expect(await control.epochOf("control-a")).toBe(3);
    // A namespace never seen before bumps from 1.
    expect(await control.bumpEpoch("control-b")).toBe(2);
  });
});

describe("hello frame", () => {
  it("is sent on open with the epoch and head seq", async () => {
    const first = await connect("epoch-1");
    expect(await first.hello).toEqual({ op: "hello", epoch: 1, head_seq: 0 });
    await first.commit({ ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }] });
    const second = await connect("epoch-1");
    expect(await second.hello).toEqual({ op: "hello", epoch: 1, head_seq: 1 });
    expect(await second.list("")).toMatchObject({ head_seq: 1, epoch: 1 });
    first.close();
    second.close();
  });
});

describe("POST /v1/ns/:ns/_admin/bump-epoch", () => {
  it("needs a static admin token for the namespace", async () => {
    await ensureNamespace("epoch-2");
    expect((await bumpRequest("epoch-2")).status).toBe(401);
    // Not a static token: operator routes never look up issued tokens.
    expect((await bumpRequest("epoch-2", "not-a-token")).status).toBe(403);
    const notAdmin = await bumpRequest("epoch-2", HUMAN_TOKEN);
    expect(notAdmin.status).toBe(403);
    expect(await notAdmin.json()).toMatchObject({ status: "forbidden" });
    expect((await bumpRequest("other", ADMIN_TOKEN)).status).toBe(403);
    expect((await bumpRequest("Bad_Name", ADMIN_TOKEN)).status).toBe(400);
    expect((await bumpRequest("epoch-2", ADMIN_TOKEN, "GET")).status).toBe(404);
  });

  it("moves the namespace to the next epoch immediately", async () => {
    expect(await bump("epoch-2")).toBe(2);
    expect(await localEpoch("epoch-2")).toBe("2");
    const info: { epoch: number } = await (await SELF.fetch(`${BASE_URL}/v1/ns/epoch-2/_info`)).json();
    expect(info.epoch).toBe(2);
    expect(await bump("epoch-2")).toBe(3);
  });
});

describe("adopting a new epoch", () => {
  it("sends epoch_changed to every connected socket, then closes it with 4001", async () => {
    const agent = await connect("epoch-3");
    const human = await connect("epoch-3", HUMAN_TOKEN);
    expect(await tableCount("epoch-3", "connections")).toBe(2);

    expect(await bump("epoch-3")).toBe(2);
    for (const client of [agent, human]) {
      expect(await client.closed).toEqual({ code: EPOCH_CHANGED_CLOSE_CODE, reason: "epoch_changed" });
      expect(client.events.at(-1)).toEqual({ op: "epoch_changed", epoch: 2 });
    }
    expect(await tableCount("epoch-3", "connections")).toBe(0);

    const reconnected = await connect("epoch-3");
    expect(await reconnected.hello).toMatchObject({ epoch: 2 });
    reconnected.close();
  });

  it("clears idempotency keys, so a key from the old epoch commits again", async () => {
    const before = await connect("epoch-4");
    const args = { ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }], idempotency_key: newKey() };
    const first = await before.commit(args);
    expect(first.epoch).toBe(1);
    expect(await tableCount("epoch-4", "idempotency")).toBe(1);

    await bump("epoch-4");
    expect(await tableCount("epoch-4", "idempotency")).toBe(0);

    const after = await connect("epoch-4");
    // Not replayed: evaluated again in the new epoch, where a.md now exists.
    expect((await after.fails("commit", args)).status).toBe("conflict");
    after.close();
  });

  it("answers a request made in an old epoch with epoch_changed", async () => {
    await bump("epoch-5");
    const client = await connect("epoch-5");
    const path = `${uniqueFolder("old")}/a.md`;

    expect(await client.fails("read", { paths: [path], epoch: 1 })).toEqual({ status: "epoch_changed", epoch: 2 });
    expect(await client.fails("list", { prefix: "", epoch: 1 })).toEqual({ status: "epoch_changed", epoch: 2 });
    expect(
      await client.fails("commit", { ops: [{ op: "write", path, content: "x", expect: "absent" }], epoch: 1 }),
    ).toEqual({ status: "epoch_changed", epoch: 2 });
    expect((await client.read(path)).files).toEqual([{ path, status: "not_found" }]);

    const batch = await client.ok("batch", {
      requests: [
        { op: "read", paths: [path], epoch: 1 },
        { op: "read", paths: [path], epoch: 2 },
      ],
    });
    expect(batch).toMatchObject({
      results: [{ error: { status: "epoch_changed", epoch: 2 } }, { result: { epoch: 2 } }],
    });
    expect((await client.fails("read", { paths: [path], epoch: "2" })).status).toBe("invalid");
    expect((await client.ok("read", { paths: [path], epoch: 2 })) as object).toMatchObject({ epoch: 2 });
    client.close();
  });

  it("is noticed by an evicted object woken by a WebSocket message", async () => {
    const namespace = "epoch-6";
    const client = await connect(namespace, AGENT_TOKEN);
    await client.read("a.md");

    // Hibernate the object (its socket stays open), then change the epoch
    // in the control plane only, as a restore would: nobody pokes the namespace.
    await evictDurableObject(stubFor(namespace));
    expect(await controlPlane(env).bumpEpoch(namespace)).toBe(2);

    client.socket.send(JSON.stringify({ id: 99, op: "read", paths: ["a.md"] }));
    expect(await client.closed).toEqual({ code: EPOCH_CHANGED_CLOSE_CODE, reason: "epoch_changed" });
    expect(client.events.at(-1)).toEqual({ op: "epoch_changed", epoch: 2 });
    expect(client.received.some((reply) => reply.id === 99)).toBe(false);
    expect(await localEpoch(namespace)).toBe("2");
  });

  it("checks the epoch only once per instance, unless poked", async () => {
    const namespace = "epoch-7";
    const client = await connect(namespace);
    expect(await controlPlane(env).bumpEpoch(namespace)).toBe(2);

    // The running instance already checked; it keeps serving its epoch.
    expect(await client.ok("read", { paths: ["a.md"] })).toMatchObject({ epoch: 1 });

    // The admin route pokes it, and it adopts the next epoch.
    expect(await bump(namespace)).toBe(3);
    expect(await client.closed).toMatchObject({ code: EPOCH_CHANGED_CLOSE_CODE });
    expect(await localEpoch(namespace)).toBe("3");
  });
});

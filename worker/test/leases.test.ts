// Leases (CP10): advisory editing intent. `lease`, `release`, `leases`,
// the lease shown by `read`, expiry on the alarm, leases bound to a
// connection, epoch changes, and the frames subscribers get.

import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import type { LeaseResult, LeasesResult, ReleaseResult } from "../src/leases/ops";
import {
  ADMIN_TOKEN,
  AGENT_TOKEN,
  BASE_URL,
  type Client,
  connect,
  HUMAN_TOKEN,
  issueToken,
  put,
  READER_TOKEN,
  stubFor,
} from "./helpers";

type Frame = Record<string, unknown> & { op?: string };

/** Records every frame the socket receives from now on, in order. */
function record(client: Client): Frame[] {
  const frames: Frame[] = [];
  client.socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)));
  });
  return frames;
}

function leaseFrames(frames: Frame[]): Frame[] {
  return frames.filter((frame) => frame.op === "lease" || frame.op === "lease_released");
}

/** Waits until every frame sent to `client` before this call has arrived. */
async function barrier(client: Client): Promise<void> {
  await client.ok("list", { prefix: "" });
}

async function lease(client: Client, args: Record<string, unknown>): Promise<LeaseResult> {
  return (await client.ok("lease", args)) as LeaseResult;
}

async function leasesUnder(client: Client, prefix: string): Promise<LeasesResult> {
  return (await client.ok("leases", { prefix })) as LeasesResult;
}

/** Makes a lease look expired, as if its ttl had passed. */
function expireLease(namespace: string, path: string): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("UPDATE leases SET expires_at = ? WHERE path = ?", Date.now() - 1, path);
  });
}

function leaseRows(namespace: string): Promise<{ path: string; holder: string }[]> {
  return runInDurableObject(stubFor(namespace), (_instance, state) =>
    state.storage.sql.exec<{ path: string; holder: string }>("SELECT path, holder FROM leases ORDER BY path").toArray(),
  );
}

function alarmOf(namespace: string): Promise<number | null> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => state.storage.getAlarm());
}

describe("lease", () => {
  it("grants a free path, renews for the same holder, and answers another holder without an error", async () => {
    const namespace = "cp10-1";
    const agent = await connect(namespace, AGENT_TOKEN);
    const human = await connect(namespace, HUMAN_TOKEN);
    const before = Date.now();

    const granted = await lease(agent, { path: "talks/a.md", ttl_seconds: 60 });
    expect(granted).toMatchObject({ granted: true, path: "talks/a.md", holder: "test-agent", bound: false });
    if (!granted.granted) throw new Error("unreachable");
    expect(granted.expires_at).toBeGreaterThanOrEqual(before + 60_000);

    const renewed = await lease(agent, { path: "talks/a.md", ttl_seconds: 600 });
    expect(renewed.granted).toBe(true);
    expect(renewed.expires_at).toBeGreaterThan(granted.expires_at);

    const denied = await lease(human, { path: "talks/a.md" });
    expect(denied).toEqual({
      granted: false,
      path: "talks/a.md",
      holder: "test-agent",
      expires_at: renewed.expires_at,
    });
    agent.close();
    human.close();
  });

  it("defaults to 300 seconds and refuses a ttl above 3600 or a bad path", async () => {
    const agent = await connect("cp10-2", AGENT_TOKEN);
    const before = Date.now();
    const granted = await lease(agent, { path: "a.md" });
    expect(granted.expires_at).toBeGreaterThanOrEqual(before + 300_000);
    expect(granted.expires_at).toBeLessThan(before + 301_000);
    expect(await agent.fails("lease", { path: "a.md", ttl_seconds: 3601 })).toMatchObject({ status: "invalid" });
    expect(await agent.fails("lease", { path: "a.md", ttl_seconds: 0 })).toMatchObject({ status: "invalid" });
    expect(await agent.fails("lease", { path: "../a.md" })).toMatchObject({ status: "invalid" });
    expect(await agent.fails("lease", {})).toMatchObject({ status: "invalid" });
    agent.close();
  });

  it("needs write access to the path", async () => {
    const namespace = "cp10-3";
    const reader = await connect(namespace, READER_TOKEN);
    expect(await reader.fails("lease", { path: "a.md" })).toMatchObject({ status: "forbidden" });
    reader.close();

    const agent = await connect(namespace, AGENT_TOKEN);
    expect(await agent.fails("lease", { path: ".follia/rules.json" })).toMatchObject({ status: "forbidden" });
    agent.close();

    const scoped = await issueToken(namespace, { name: "talks-bot", kind: "agent", paths: ["talks/**"] });
    const bot = await connect(namespace, scoped.token);
    expect((await lease(bot, { path: "talks/a.md" })).granted).toBe(true);
    expect(await bot.fails("lease", { path: "deck/index.html" })).toMatchObject({ status: "forbidden" });
    bot.close();

    const admin = await connect(namespace, ADMIN_TOKEN);
    expect((await lease(admin, { path: ".follia/rules.json" })).granted).toBe(true);
    admin.close();
  });

  it("never blocks a commit", async () => {
    const namespace = "cp10-4";
    await put(namespace, { "a.md": "one" });
    const agent = await connect(namespace, AGENT_TOKEN);
    await lease(agent, { path: "a.md" });
    const human = await connect(namespace, HUMAN_TOKEN);
    const result = await human.commit({ ops: [{ op: "write", path: "a.md", content: "two", expect: 1 }] });
    expect(result.files[0].version).toBe(2);
    agent.close();
    human.close();
  });
});

describe("release", () => {
  it("lets the holder or an admin release, and nobody else", async () => {
    const namespace = "cp10-5";
    const agent = await connect(namespace, AGENT_TOKEN);
    const human = await connect(namespace, HUMAN_TOKEN);
    const admin = await connect(namespace, ADMIN_TOKEN);
    await lease(agent, { path: "a.md" });
    await lease(agent, { path: "b.md" });

    expect(await human.fails("release", { path: "a.md" })).toMatchObject({ status: "forbidden" });
    expect((await agent.ok("release", { path: "a.md" })) as ReleaseResult).toEqual({ path: "a.md", released: true });
    expect((await agent.ok("release", { path: "a.md" })) as ReleaseResult).toEqual({ path: "a.md", released: false });
    expect((await admin.ok("release", { path: "b.md" })) as ReleaseResult).toEqual({ path: "b.md", released: true });
    expect(await leaseRows(namespace)).toEqual([]);

    // Once released, someone else may take it.
    expect((await lease(human, { path: "a.md" })).granted).toBe(true);
    agent.close();
    human.close();
    admin.close();
  });
});

describe("leases and read", () => {
  it("lists live leases under a prefix, limited to the token's globs", async () => {
    const namespace = "cp10-6";
    const agent = await connect(namespace, AGENT_TOKEN);
    await lease(agent, { path: "talks/a.md" });
    await lease(agent, { path: "talks/b.md" });
    await lease(agent, { path: "deck/index.html" });

    const all = await leasesUnder(agent, "");
    expect(all.leases.map((entry) => entry.path)).toEqual(["deck/index.html", "talks/a.md", "talks/b.md"]);
    const talks = await leasesUnder(agent, "talks");
    expect(talks).toMatchObject({ prefix: "talks/" });
    expect(talks.leases.map((entry) => entry.path)).toEqual(["talks/a.md", "talks/b.md"]);
    expect(talks.leases[0]).toEqual({ path: "talks/a.md", holder: "test-agent", expires_at: expect.any(Number) });

    const scoped = await issueToken(namespace, { name: "deck-reader", kind: "agent", paths: ["deck/**"], access: "read" });
    const reader = await connect(namespace, scoped.token);
    expect((await leasesUnder(reader, "")).leases.map((entry) => entry.path)).toEqual(["deck/index.html"]);

    // An expired lease is no longer listed, even before the alarm deletes it.
    await expireLease(namespace, "talks/b.md");
    expect((await leasesUnder(agent, "talks/")).leases.map((entry) => entry.path)).toEqual(["talks/a.md"]);
    agent.close();
    reader.close();
  });

  it("shows the lease on files a current read returns, not on snapshots", async () => {
    const namespace = "cp10-7";
    const { seq } = await put(namespace, { "a.md": "one", "b.md": "two" });
    const agent = await connect(namespace, AGENT_TOKEN);
    const granted = await lease(agent, { path: "a.md" });
    await lease(agent, { path: "new.md" });

    const human = await connect(namespace, HUMAN_TOKEN);
    const { files } = await human.read("a.md", "b.md", "new.md");
    expect(files[0]).toMatchObject({ path: "a.md", version: 1, lease: { holder: "test-agent", expires_at: granted.expires_at } });
    expect(files[1]).not.toHaveProperty("lease");
    expect(files[2]).toMatchObject({ path: "new.md", status: "not_found", lease: { holder: "test-agent" } });

    const snapshot = (await human.ok("read", { paths: ["a.md"], at_seq: seq })) as { files: object[] };
    expect(snapshot.files[0]).not.toHaveProperty("lease");
    agent.close();
    human.close();
  });
});

describe("expiry", () => {
  it("is armed only while leases exist, and deletes expired leases on the alarm", async () => {
    const namespace = "cp10-8";
    const agent = await connect(namespace, AGENT_TOKEN);
    // No commits and no keys: nothing to do, no alarm.
    expect(await alarmOf(namespace)).toBeNull();

    const granted = await lease(agent, { path: "a.md", ttl_seconds: 120 });
    expect(await alarmOf(namespace)).toBe(granted.expires_at);

    await expireLease(namespace, "a.md");
    expect(await runDurableObjectAlarm(stubFor(namespace))).toBe(true);
    expect(await leaseRows(namespace)).toEqual([]);
    expect(await alarmOf(namespace)).toBeNull();
    agent.close();
  });

  it("releases a lease bound to its connection when the socket closes", async () => {
    const namespace = "cp10-9";
    const watcher = await connect(namespace, HUMAN_TOKEN);
    const frames = record(watcher);
    await watcher.ok("subscribe", { prefix: "" });

    const harness = await connect(namespace, AGENT_TOKEN);
    expect(await lease(harness, { path: "a.md", bind_to_connection: true })).toMatchObject({ granted: true, bound: true });
    await lease(harness, { path: "b.md" });
    harness.close();

    await vi.waitFor(async () => expect(await leaseRows(namespace)).toEqual([{ path: "b.md", holder: "test-agent" }]));
    await barrier(watcher);
    expect(leaseFrames(frames).map((frame) => [frame.op, frame.path])).toEqual([
      ["lease", "a.md"],
      ["lease", "b.md"],
      ["lease_released", "a.md"],
    ]);
    watcher.close();
  });

  it("clears every lease on an epoch change", async () => {
    const namespace = "epoch-12";
    const agent = await connect(namespace, AGENT_TOKEN);
    await lease(agent, { path: "a.md" });
    expect((await leaseRows(namespace)).length).toBe(1);

    const response = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/bump-epoch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(response.status).toBe(200);
    await agent.closed;
    expect(await leaseRows(namespace)).toEqual([]);
  });
});

describe("lease frames", () => {
  it("tell subscribers of matching prefixes about leases taken, released and expired", async () => {
    const namespace = "cp10-10";
    const watcher = await connect(namespace, HUMAN_TOKEN);
    const frames = record(watcher);
    const talks = (await watcher.ok("subscribe", { prefix: "talks/" })) as { subscription_id: string };
    await watcher.ok("subscribe", { prefix: "deck/" });

    const agent = await connect(namespace, AGENT_TOKEN);
    const granted = await lease(agent, { path: "talks/a.md" });
    await lease(agent, { path: "data/x.json" });
    await agent.ok("release", { path: "talks/a.md" });
    await lease(agent, { path: "talks/b.md" });
    await expireLease(namespace, "talks/b.md");
    expect(await runDurableObjectAlarm(stubFor(namespace))).toBe(true);

    await barrier(watcher);
    expect(leaseFrames(frames)).toEqual([
      {
        op: "lease",
        subscriptions: [talks.subscription_id],
        path: "talks/a.md",
        holder: "test-agent",
        expires_at: granted.expires_at,
      },
      { op: "lease_released", subscriptions: [talks.subscription_id], path: "talks/a.md" },
      { op: "lease", subscriptions: [talks.subscription_id], path: "talks/b.md", holder: "test-agent", expires_at: expect.any(Number) },
      { op: "lease_released", subscriptions: [talks.subscription_id], path: "talks/b.md" },
    ]);
    agent.close();
    watcher.close();
  });

  it("are limited to the subscriber's globs", async () => {
    const namespace = "cp10-11";
    const scoped = await issueToken(namespace, { name: "talks-watcher", kind: "agent", paths: ["talks/**"], access: "read" });
    const watcher = await connect(namespace, scoped.token);
    const frames = record(watcher);
    await watcher.ok("subscribe", { prefix: "" });

    const agent = await connect(namespace, AGENT_TOKEN);
    await lease(agent, { path: "secret/plan.md" });
    await lease(agent, { path: "talks/a.md" });
    await barrier(watcher);
    expect(leaseFrames(frames).map((frame) => frame.path)).toEqual(["talks/a.md"]);
    agent.close();
    watcher.close();
  });
});

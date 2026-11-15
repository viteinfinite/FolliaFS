// History pruning (CP10): the floor, what pruning keeps and removes, blob
// GC in batches, the budget, the minimum floor age, the alarm, and what
// every history-reading op does below a real (pruned) floor.
//
// Retention, budget and minimum floor age are shrunk per namespace through
// their `meta` keys; commits are made to look old by moving their
// `created_at` back.

import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { historyPruningTask } from "../src/history/task";
import { pruneBatch } from "../src/history/prune";
import type { NamespaceInfo } from "../src/namespace-do";
import type { ResyncFrame } from "../src/subscriptions/frames";
import {
  ADMIN_TOKEN,
  AGENT_TOKEN,
  asFileConflict,
  BASE_URL,
  type Client,
  connect,
  HUMAN_TOKEN,
  put,
  stubFor,
} from "./helpers";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface Settings {
  retention_ms?: number;
  budget_bytes?: number;
  min_floor_age_ms?: number;
  prune_interval_ms?: number;
}

/** Sets history settings of a namespace (absent keys keep their defaults). */
function configure(namespace: string, settings: Settings): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    for (const [key, value] of Object.entries(settings)) {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `history_${key}`, String(value));
    }
  });
}

/** Moves the time of every commit up to `seq` back by `ms`. */
function age(namespace: string, seq: number, ms: number): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("UPDATE commits SET created_at = created_at - ? WHERE seq <= ?", ms, seq);
  });
}

/** Runs the alarm until no pruning work is due right now (at most `runs` times). */
async function prune(namespace: string, runs = 50): Promise<void> {
  for (let run = 0; run < runs; run++) {
    const due = await runInDurableObject(stubFor(namespace), (_instance, state) =>
      historyPruningTask.nextDue(state.storage.sql, Date.now()),
    );
    if (due === null || due > Date.now()) {
      return;
    }
    await runDurableObjectAlarm(stubFor(namespace));
  }
  throw new Error("pruning did not finish");
}

function query<T extends Record<string, SqlStorageValue>>(namespace: string, sql: string, ...params: SqlStorageValue[]): Promise<T[]> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => state.storage.sql.exec<T>(sql, ...params).toArray());
}

async function info(namespace: string): Promise<NamespaceInfo> {
  const response = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_info`);
  return (await response.json()) as NamespaceInfo;
}

async function edit(client: Client, path: string, content: string): Promise<number> {
  const [file] = (await client.read(path)).files;
  const expect = "content" in file ? file.version : "absent";
  return (await client.commit({ ops: [{ op: "write", path, content, expect }] })).seq;
}

describe("the history floor", () => {
  it("follows the retention, keeps the state at the floor and prunes what is below", async () => {
    const ns = "cp10-20";
    const writer = await connect(ns, ADMIN_TOKEN);
    const s1 = await edit(writer, "a.md", "a1");
    const s2 = await edit(writer, "a.md", "a2");
    const s3 = await edit(writer, "b.md", "b1");
    const s4 = await edit(writer, "a.md", "a3");
    await age(ns, s3, 31 * DAY_MS);
    await prune(ns);

    expect((await info(ns)).history_floor_seq).toBe(s3);
    // a.md: v1 is gone, v2 (the state at the floor) and v3 stay.
    const versions = await query<{ path: string; version: number }>(ns, "SELECT path, version FROM file_versions ORDER BY path, version");
    expect(versions).toEqual([
      { path: "a.md", version: 2 },
      { path: "a.md", version: 3 },
      { path: "b.md", version: 1 },
    ]);
    // Commit s1 is no longer referenced; s2 is (by a.md v2).
    const commits = await query<{ seq: number }>(ns, "SELECT seq FROM commits ORDER BY seq");
    expect(commits.map((row) => row.seq)).toEqual([s2, s3, s4]);
    // The blob of "a1" is gone; the others stay.
    const blobs = await query<{ size: number }>(ns, "SELECT size FROM blobs");
    expect(blobs.length).toBe(3);

    expect(await writer.fails("read", { paths: ["a.md"], at_seq: s2 })).toMatchObject({ status: "snapshot_expired" });
    const atFloor = (await writer.ok("read", { paths: ["a.md", "b.md"], at_seq: s3 })) as { files: { content: string }[] };
    expect(atFloor.files.map((file) => file.content)).toEqual(["a2", "b1"]);
    expect(await writer.content("a.md")).toBe("a3");
    writer.close();
  });

  it("never moves backwards, and the minimum floor age caps a short retention", async () => {
    const ns = "cp10-21";
    const writer = await connect(ns, ADMIN_TOKEN);
    const s1 = await edit(writer, "a.md", "1");
    await edit(writer, "a.md", "2");
    await age(ns, s1, 2 * HOUR_MS);
    // Retention of one second, but nothing younger than an hour may fall below.
    await configure(ns, { retention_ms: 1000 });
    await prune(ns);
    expect((await info(ns)).history_floor_seq).toBe(s1);

    // A longer retention later does not bring history back.
    await configure(ns, { retention_ms: 30 * DAY_MS });
    await prune(ns);
    expect((await info(ns)).history_floor_seq).toBe(s1);
    writer.close();
  });
});

describe("tombstones below the floor", () => {
  it("are removed without ever reusing a version", async () => {
    const ns = "cp10-22";
    const human = await connect(ns, HUMAN_TOKEN);
    await human.commit({ ops: [{ op: "write", path: "talks/x.md", content: "one", expect: "absent" }] });
    const listed = await human.list("talks/");
    const deleted = await human.commit({ ops: [{ op: "delete", path: "talks/x.md", expect: 1 }] });
    const other = await human.commit({ ops: [{ op: "write", path: "notes.md", content: "n", expect: "absent" }] });
    await age(ns, other.seq, 31 * DAY_MS);
    await prune(ns);

    expect(await query(ns, "SELECT path FROM files WHERE path = 'talks/x.md'")).toEqual([]);
    expect(await query(ns, "SELECT path FROM file_versions WHERE path = 'talks/x.md'")).toEqual([]);
    expect(await query(ns, "SELECT prefix, max_seq, max_child_version FROM pruned_folders ORDER BY prefix")).toEqual([
      { prefix: "", max_seq: deleted.seq, max_child_version: 0 },
      { prefix: "talks/", max_seq: deleted.seq, max_child_version: 2 },
    ]);

    // A writer still holding v1 conflicts; a create continues after the tombstone's v2.
    const stale = asFileConflict(
      await human.fails("commit", { ops: [{ op: "write", path: "talks/x.md", content: "stale", expect: 1 }] }),
    );
    expect(stale.current_version).toBeNull();

    // A listing from before the delete still sees the folder as changed.
    const folderConflict = await human.fails("commit", {
      ops: [{ op: "write", path: "talks/y.md", content: "y", expect: "absent" }],
      folders: [{ prefix: "talks/", membership_seq: listed.membership_seq }],
    });
    expect(folderConflict).toMatchObject({ status: "conflict", scope: "folder", current_seq: deleted.seq });
    expect((await human.list("talks/")).membership_seq).toBe(deleted.seq);

    const recreated = await human.commit({ ops: [{ op: "write", path: "talks/x.md", content: "two", expect: "absent" }] });
    expect(recreated.files[0].version).toBe(3);
    human.close();
  });
});

describe("blob GC", () => {
  it("deletes unreferenced blobs in bounded, repeatable batches", async () => {
    const ns = "cp10-23";
    const writer = await connect(ns, ADMIN_TOKEN);
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = await edit(writer, "a.md", `version ${i}`);
    }
    // "version 0" is also the content of b.md: its blob must stay.
    await edit(writer, "b.md", "version 0");
    writer.close();

    const outcome = await runInDurableObject(stubFor(ns), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE meta SET value = ? WHERE key = 'history_floor_seq'", String(last));
      const batches: boolean[] = [];
      for (let i = 0; i < 20; i++) {
        const batch = state.storage.transactionSync(() => pruneBatch(sql, last, 5));
        batches.push(batch.done);
        if (batch.done) {
          break;
        }
      }
      // Running again once done changes nothing.
      const again = pruneBatch(sql, last, 5);
      return {
        batches,
        again,
        versions: sql.exec<{ version: number }>("SELECT version FROM file_versions WHERE path = 'a.md'").toArray(),
        blobs: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM blobs").one().count,
        candidates: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM blob_gc_candidates").one().count,
      };
    });
    expect(outcome.batches.length).toBeGreaterThan(2);
    expect(outcome.batches.at(-1)).toBe(true);
    expect(outcome.again).toEqual({ deleted: 0, done: true });
    expect(outcome.versions).toEqual([{ version: 12 }]);
    // "version 11" (a.md) and "version 0" (b.md).
    expect(outcome.blobs).toBe(2);
    expect(outcome.candidates).toBe(0);
  });
});

describe("the history budget", () => {
  it("is outranked by the minimum floor age, then refuses only new content", async () => {
    const ns = "cp10-24";
    const writer = await connect(ns, ADMIN_TOKEN);
    await edit(writer, "a.md", "a1");
    const s2 = await edit(writer, "a.md", "a2");
    await edit(writer, "b.md", "b1");
    // Any size is over a 1-byte budget; every commit is younger than an hour.
    await configure(ns, { budget_bytes: 1 });
    await prune(ns);

    const full = await info(ns);
    expect(full).toMatchObject({ history_floor_seq: 0, history_budget_full: true, history_budget_bytes: 1 });

    const refused = await writer.fails("commit", { ops: [{ op: "write", path: "c.md", content: "new bytes", expect: "absent" }] });
    expect(refused).toMatchObject({ status: "too_large" });
    expect((refused as { message: string }).message).toMatch(/history budget is full/);

    // Content that is already stored, deletes and reverts still commit.
    await writer.commit({ ops: [{ op: "write", path: "copy.md", content: "b1", expect: "absent" }] });
    await writer.commit({ ops: [{ op: "delete", path: "b.md", expect: 1 }] });
    const reverted = (await writer.ok("revert", { seq: s2, idempotency_key: crypto.randomUUID() })) as { seq: number };
    expect(await writer.content("a.md")).toBe("a1");

    // An hour later the floor may move: all the way, since the budget is still exceeded.
    await age(ns, reverted.seq, 2 * HOUR_MS);
    await prune(ns);
    expect(await info(ns)).toMatchObject({ history_floor_seq: reverted.seq, history_budget_full: true });

    // Back under budget: the mark is cleared on the next run, and writes pass.
    await configure(ns, { budget_bytes: 2 * 1024 * 1024 * 1024 });
    await prune(ns);
    expect((await info(ns)).history_budget_full).toBe(false);
    await writer.commit({ ops: [{ op: "write", path: "c.md", content: "new bytes", expect: "absent" }] });
    writer.close();
  });
});

describe("the pruning alarm", () => {
  it("is due only when there is work", async () => {
    const ns = "cp10-25";
    const writer = await connect(ns, ADMIN_TOKEN);
    const nextDue = (now: number) =>
      runInDurableObject(stubFor(ns), (_instance, state) => historyPruningTask.nextDue(state.storage.sql, now));

    // No commits: nothing to prune, ever.
    expect(await nextDue(Date.now())).toBeNull();

    const s1 = await edit(writer, "a.md", "1");
    const [{ created_at }] = await query<{ created_at: number }>(ns, "SELECT created_at FROM commits WHERE seq = ?", s1);
    expect(await nextDue(Date.now())).toBe(created_at + 30 * DAY_MS);

    // A floor ahead of what was pruned is a batch to run now.
    await runInDurableObject(stubFor(ns), (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'history_floor_seq'", String(s1));
    });
    const now = Date.now();
    expect(await nextDue(now)).toBe(now);
    await prune(ns);
    // Pruned up to the head: nothing above the floor, nothing to do.
    expect(await nextDue(Date.now())).toBeNull();
    writer.close();
  });

  it("waits the prune interval after the floor moved", async () => {
    const ns = "cp10-26";
    const writer = await connect(ns, ADMIN_TOKEN);
    const s1 = await edit(writer, "a.md", "1");
    await edit(writer, "a.md", "2");
    await age(ns, s1, 31 * DAY_MS);
    await prune(ns);
    const [{ value }] = await query<{ value: string }>(ns, "SELECT value FROM meta WHERE key = 'history_advanced_at'");
    // The next commit is young: due at its retention line, or an hour after the move.
    await age(ns, s1 + 1, 31 * DAY_MS);
    const due = await runInDurableObject(stubFor(ns), (_instance, state) =>
      historyPruningTask.nextDue(state.storage.sql, Date.now()),
    );
    expect(due).toBe(Number(value) + HOUR_MS);
    writer.close();
  });
});

describe("below a pruned floor", () => {
  it("conflicts carry the full file, revert and snapshots expire, log and blame stop at the floor", async () => {
    const ns = "cp10-27";
    const agent = await connect(ns, AGENT_TOKEN);
    const s1 = await edit(agent, "a.md", "line 1\n");
    const s2 = await edit(agent, "a.md", "line 1\nline 2\n");
    const s3 = await edit(agent, "a.md", "line 1\nline 2\nline 3\n");
    await age(ns, s2, 31 * DAY_MS);
    await prune(ns);
    expect((await info(ns)).history_floor_seq).toBe(s2);

    // A writer based on v1 (pruned): the full current content, no diff.
    const conflict = asFileConflict(
      await agent.fails("commit", { ops: [{ op: "write", path: "a.md", content: "x", expect: 1 }] }),
    );
    expect(conflict.diff).toBeNull();
    expect(conflict.content).toBe("line 1\nline 2\nline 3\n");

    // A rebase based on v1 cannot know who changed the file since.
    const rebase = asFileConflict(
      await agent.fails("commit", { ops: [{ op: "edit", path: "a.md", old: "line 3", new: "LINE 3", expect: 1, rebase: true }] }),
    );
    expect(rebase.rebase_refused).toMatch(/history floor/);

    // Reverting s2 needs the state at s1, below the floor; s3 works.
    expect(await agent.fails("revert", { seq: s2, idempotency_key: crypto.randomUUID() })).toMatchObject({
      status: "snapshot_expired",
    });
    expect(await agent.ok("revert", { seq: s3, idempotency_key: crypto.randomUUID() })).toMatchObject({ reverts_seq: s3 });

    const log = (await agent.ok("log", { path: "a.md" })) as { commits: { seq: number }[]; history_floor_seq: number };
    expect(log.history_floor_seq).toBe(s2);
    expect(log.commits.map((commit) => commit.seq)).not.toContain(s1);

    const blame = (await agent.ok("blame", { path: "a.md" })) as { lines: { seq: number }[]; truncated: boolean };
    expect(blame.truncated).toBe(true);
    expect(blame.lines.every((line) => line.seq >= s2)).toBe(true);
    agent.close();
  });

  it("resyncs a subscription from below the floor", async () => {
    const ns = "cp10-28";
    const writer = await connect(ns, ADMIN_TOKEN);
    const s1 = await edit(writer, "a.md", "1");
    const s2 = await edit(writer, "a.md", "2");
    await edit(writer, "a.md", "3");
    await age(ns, s2, 31 * DAY_MS);
    await prune(ns);

    const frames: Record<string, unknown>[] = [];
    writer.socket.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)));
    });
    await writer.ok("subscribe", { prefix: "", since_seq: s1 });
    await writer.ok("list", { prefix: "" });
    const resync = frames.find((frame) => frame.op === "resync") as unknown as ResyncFrame;
    expect(resync).toMatchObject({ reason: "below_history_floor" });
    writer.close();
  });

  it("serves an unchanged asset's old snapshot and 410s a changed one", async () => {
    const ns = "cp10-29";
    const first = await put(ns, { "changing.json": "1", "stable.json": "s" });
    await put(ns, { "changing.json": "2" });
    const third = await put(ns, { "other.json": "o" });
    await age(ns, third.seq, 31 * DAY_MS);
    await prune(ns);
    expect((await info(ns)).history_floor_seq).toBe(third.seq);

    const site = (path: string) => SELF.fetch(`https://${ns}.localhost${path}`, { redirect: "manual" });
    const gone = await site(`/_s/1-${first.seq}/changing.json`);
    expect(gone.status).toBe(410);
    const stable = await site(`/_s/1-${first.seq}/stable.json`);
    expect(stable.status).toBe(200);
    expect(await stable.text()).toBe("s");
  });
});

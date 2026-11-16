// Live pages (CP15; spec "Web serving" → live pages): the public
// `_follia/live` socket, its one `watch` frame, and the `changed` frames
// it gets: no token, no content, coalesced, only for watched paths.
// Namespaces `site-13` and up (vitest.config.ts).

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { COALESCE_MS, MAX_WATCHED } from "../src/site/live";
import { connect, ensureNamespace, put } from "./helpers";

type Frame = Record<string, unknown>;

/** A page's live socket, in host mode (or path mode with `pathMode`). */
async function openLive(namespace: string, pathMode = false): Promise<{ socket: WebSocket; frames: Frame[]; closed: Promise<number> }> {
  const url = pathMode ? `https://follia.test/site/${namespace}/_follia/live` : `https://${namespace}.localhost/_follia/live`;
  const response = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error("no WebSocket");
  }
  const frames: Frame[] = [];
  socket.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  socket.accept();
  return { socket, frames, closed };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) {
      return;
    }
    await sleep(20);
  }
  throw new Error(`timed out: ${label}`);
}

async function headSeq(namespace: string): Promise<{ epoch: number; seq: number }> {
  const client = await connect(namespace);
  const hello = await client.hello;
  client.close();
  return { epoch: hello.epoch, seq: hello.head_seq ?? 0 };
}

function watch(socket: WebSocket, frame: Frame): void {
  socket.send(JSON.stringify({ op: "watch", ...frame }));
}

describe("live pages", () => {
  it("serve live.js publicly, next to follia.js", async () => {
    const namespace = "site-13";
    await ensureNamespace(namespace);
    const response = await SELF.fetch(`https://${namespace}.localhost/_follia/live.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(await response.text()).toContain("/_follia/live");
    const plain = await SELF.fetch(`https://${namespace}.localhost/_follia/live`);
    expect(plain.status).toBe(426);
  });

  it("open without a token and get only `changed` frames, for watched paths, with no content", async () => {
    const namespace = "site-14";
    await put(namespace, { "index.html": "<p>v1</p>", "style.css": "p {}", "other.txt": "x" });
    const { epoch, seq } = await headSeq(namespace);
    const { socket, frames } = await openLive(namespace);
    watch(socket, { epoch, seq, paths: ["index.html", "style.css"] });

    await put(namespace, { "other.txt": "unwatched" });
    await sleep(COALESCE_MS + 200);
    expect(frames).toEqual([]);

    const changed = await put(namespace, { "style.css": "p { color: red }" });
    await until(() => frames.length > 0, "a changed frame");
    expect(frames).toEqual([{ op: "changed", epoch, seq: changed.seq }]);
    socket.close();
  });

  it("coalesce commits: one frame per window, with the newest seq", async () => {
    const namespace = "site-15";
    await put(namespace, { "index.html": "<p>0</p>" });
    const { epoch, seq } = await headSeq(namespace);
    const { socket, frames } = await openLive(namespace, true);
    watch(socket, { epoch, seq, paths: ["index.html"] });
    // Let the watch frame land before committing.
    await sleep(50);

    let last = 0;
    for (let i = 1; i <= 4; i++) {
      last = (await put(namespace, { "index.html": `<p>${i}</p>` })).seq;
    }
    await sleep(COALESCE_MS + 300);
    expect(frames.length).toBeLessThanOrEqual(2);
    expect(frames.at(-1)).toEqual({ op: "changed", epoch, seq: last });
    socket.close();
  });

  it("tell a page served before its last change at once, and reload on any commit with `all`", async () => {
    const namespace = "site-16";
    await put(namespace, { "index.html": "<p>old</p>" });
    const before = await headSeq(namespace);
    const changed = await put(namespace, { "index.html": "<p>new</p>" });
    const { socket, frames } = await openLive(namespace);
    watch(socket, { epoch: before.epoch, seq: before.seq, paths: ["index.html"] });
    await until(() => frames.length > 0, "a stale page is told");
    expect(frames).toEqual([{ op: "changed", epoch: before.epoch, seq: changed.seq }]);

    const fresh = await openLive(namespace);
    watch(fresh.socket, { epoch: before.epoch, seq: changed.seq, paths: [], all: true });
    await sleep(50);
    await put(namespace, { "unrelated.json": "{}" });
    await until(() => fresh.frames.length > 0, "`all` hears every commit");
    socket.close();
    fresh.socket.close();
  });

  it("close sockets that send anything but one valid watch frame", async () => {
    const namespace = "site-17";
    await ensureNamespace(namespace);
    const { epoch, seq } = await headSeq(namespace);
    const bad = [
      "not json",
      JSON.stringify({ op: "commit", ops: [] }),
      JSON.stringify({ op: "watch", epoch, seq: -1, paths: [] }),
      JSON.stringify({ op: "watch", epoch, seq, paths: Array.from({ length: MAX_WATCHED + 1 }, (_, i) => `p${i}.html`) }),
      JSON.stringify({ op: "watch", epoch, seq, paths: [42] }),
      JSON.stringify({ op: "watch", epoch, seq, paths: ["x".repeat(9000)] }),
    ];
    for (const frame of bad) {
      const { socket, closed } = await openLive(namespace);
      socket.send(frame);
      expect(await closed).toBe(1008);
    }
    const { socket, closed } = await openLive(namespace);
    watch(socket, { epoch, seq, paths: ["index.html"] });
    watch(socket, { epoch, seq, paths: ["index.html"] });
    expect(await closed).toBe(1008);
  });

  it("are refused for a namespace that does not exist", async () => {
    const response = await SELF.fetch("https://site-18.localhost/_follia/live", { headers: { Upgrade: "websocket" } });
    expect(response.status).toBe(404);
  });
});

// Live co-editing test helpers: "browsers" made of a socket and a real
// `yjs` document, as in the editing UI, so every update the server merges
// was made by the npm package; plus readers of the live tables.
//
// Ordering: frames on one socket arrive in the order they were sent, so
// once a later request on a socket has been answered (`barrier`), every
// earlier frame to it has arrived.

import { runInDurableObject } from "cloudflare:test";
import * as Y from "yjs";

import type { LiveOpenResult } from "../src/live/ops";
import type { LogResult } from "../src/ops/log";
import { ADMIN_TOKEN, type Client, connect, HUMAN_TOKEN, put, stubFor } from "./helpers";

export type Frame = Record<string, unknown> & { op?: string };

export const PATH = "talks/2026-12-my-talk.md";
export const ABSTRACT = "# La Follia\n\nCaffè ☕ e 🎻: variazioni.\n";

/** Records every frame the socket receives from now on, in order. */
export function record(client: Client): Frame[] {
  const frames: Frame[] = [];
  client.socket.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
  return frames;
}

export function framesOf(frames: Frame[], op: string): Frame[] {
  return frames.filter((frame) => frame.op === op);
}

/** Waits until every frame sent to `client` before this call has arrived. */
export async function barrier(client: Client): Promise<void> {
  await client.ok("list", { prefix: "" });
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** A browser editing one file: a socket and, while live, a Yjs document like the UI's. */
export class Peer {
  doc = new Y.Doc();
  sessionId: string | null = null;
  readonly frames: Frame[];
  private relayed = 0;

  private constructor(
    readonly client: Client,
    readonly path: string,
  ) {
    this.frames = record(client);
  }

  /** Connects with `token` and opens `path` for editing. */
  static async open(namespace: string, token: string, path = PATH): Promise<{ peer: Peer; reply: LiveOpenResult }> {
    const peer = new Peer(await connect(namespace, token), path);
    const reply = await peer.reopen();
    return { peer, reply };
  }

  async reopen(): Promise<LiveOpenResult> {
    const reply = (await this.client.ok("live_open", { path: this.path })) as LiveOpenResult;
    if (reply.session !== null) {
      this.join(reply.session.session_id, reply.session.state);
    }
    return reply;
  }

  /** Joins a session from its document, as the UI does on `live_start` or a live reply. */
  join(sessionId: string, state: string): void {
    this.doc = new Y.Doc();
    Y.applyUpdate(this.doc, fromBase64(state));
    this.sessionId = sessionId;
    this.relayed = this.frames.length;
  }

  /** Joins the session announced by the last `live_start` frame. */
  joinAnnounced(): void {
    const start = framesOf(this.frames, "live_start").at(-1);
    if (start === undefined) {
      throw new Error("no live_start frame");
    }
    this.join(String(start.session_id), String(start.state));
  }

  text(): string {
    return this.doc.getText("content").toString();
  }

  /** Replaces `remove` UTF-16 units at `index` with `insert`, and sends the update. */
  edit(index: number, remove: number, insert: string) {
    const before = Y.encodeStateVector(this.doc);
    const content = this.doc.getText("content");
    this.doc.transact(() => {
      if (remove > 0) {
        content.delete(index, remove);
      }
      if (insert !== "") {
        content.insert(index, insert);
      }
    });
    return this.send(Y.encodeStateAsUpdate(this.doc, before));
  }

  send(update: Uint8Array, sessionId = this.sessionId) {
    return this.client.send("live_update", { path: this.path, session_id: sessionId, update: toBase64(update) });
  }

  /** Applies the other editors' updates received since the last call. */
  async applyRelayed(): Promise<void> {
    await barrier(this.client);
    for (const frame of this.frames.slice(this.relayed)) {
      if (frame.op === "live_update" && frame.session_id === this.sessionId) {
        Y.applyUpdate(this.doc, fromBase64(String(frame.update)));
      }
    }
    this.relayed = this.frames.length;
  }

  close(): void {
    this.client.close();
  }
}

/** Creates the talk (or other files) as the admin. */
export async function seedTalk(namespace: string, files: Record<string, string> = { [PATH]: ABSTRACT }): Promise<void> {
  await put(namespace, files);
}

export function setSaveInterval(namespace: string, ms: number): Promise<void> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('live_save_interval_ms', ?)", String(ms));
  });
}

export interface LiveRows {
  sessions: { path: string; session_id: string; base_version: number; dirty_since: number | null; contributors: string }[];
  updates: number;
  editors: number;
}

export function liveRows(namespace: string): Promise<LiveRows> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => {
    const sql = state.storage.sql;
    return {
      sessions: sql
        .exec<LiveRows["sessions"][number]>(
          "SELECT path, session_id, base_version, dirty_since, contributors FROM ydoc_sessions ORDER BY path",
        )
        .toArray(),
      updates: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM ydoc_updates").one().count,
      editors: sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM live_editors").one().count,
    };
  });
}

export function alarmOf(namespace: string): Promise<number | null> {
  return runInDurableObject(stubFor(namespace), (_instance, state) => state.storage.getAlarm());
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fileOf(client: Client, path = PATH): Promise<{ version: number; content: string }> {
  const [file] = (await client.read(path)).files;
  if (!("content" in file)) {
    throw new Error(`${path} is not live`);
  }
  return { version: file.version, content: file.content };
}

export async function logOf(client: Client, path = PATH): Promise<LogResult> {
  return (await client.ok("log", { path })) as LogResult;
}

/** Two editors in a session on the talk: `first` opened it alone, `second` started the session. */
export async function twoEditors(
  namespace: string,
  firstToken = HUMAN_TOKEN,
  secondToken = ADMIN_TOKEN,
  files: Record<string, string> = { [PATH]: ABSTRACT },
  path = PATH,
) {
  await seedTalk(namespace, files);
  const { peer: first } = await Peer.open(namespace, firstToken, path);
  const { peer: second, reply } = await Peer.open(namespace, secondToken, path);
  await barrier(first.client);
  // A file with a schema never gets a session.
  if (reply.session !== null) {
    first.joinAnnounced();
  }
  return { first, second, reply };
}

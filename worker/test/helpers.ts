// Test helpers: real WebSockets through the Worker (SELF.fetch with an
// Upgrade), so every test exercises auth, routing, hibernation handlers and
// the real Durable Object with SQLite.

import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";

import type { CommitResult } from "../src/ops/commit";
import type { ListResult } from "../src/ops/list";
import type { ReadResult } from "../src/ops/read";
import type { EnrichedFileConflict, EnrichedFolderConflict, ErrorBody } from "../src/protocol";

// Tokens configured in vitest.config.ts.
export const AGENT_TOKEN = "test-agent-token";
export const HUMAN_TOKEN = "test-human-token";
export const READER_TOKEN = "test-reader-token";
export const OTHER_TOKEN = "test-other-token";

export const BASE_URL = "https://follia.test";

/** A JSON response frame. */
export interface Reply {
  id: string | number | null;
  result?: unknown;
  error?: ErrorBody;
}

export function stubFor(namespace: string) {
  return env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
}

/** Opens a socket to a namespace; the HTTP response is returned when it is not a 101. */
export async function upgrade(namespace: string, headers: Record<string, string>): Promise<Response> {
  return SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/ws`, { headers: { Upgrade: "websocket", ...headers } });
}

/** A connected protocol client with request ids and a queue of replies. */
export class Client {
  private nextId = 1;
  private readonly waiting = new Map<string | number | null, (reply: Reply) => void>();
  /** Every reply, in arrival order. */
  readonly received: Reply[] = [];

  constructor(readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const reply: Reply = JSON.parse(String(event.data));
      this.received.push(reply);
      const resolve = this.waiting.get(reply.id);
      if (resolve !== undefined) {
        this.waiting.delete(reply.id);
        resolve(reply);
      }
    });
  }

  /** Sends a request and waits for the reply with the same id. */
  send(op: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.nextId++;
    const reply = this.waitFor(id);
    this.socket.send(JSON.stringify({ id, op, ...args }));
    return reply;
  }

  /** Sends a raw frame and waits for the reply with `id` (null for unparseable frames). */
  sendRaw(frame: string | ArrayBuffer, id: string | number | null = null): Promise<Reply> {
    const reply = this.waitFor(id);
    this.socket.send(frame);
    return reply;
  }

  waitFor(id: string | number | null): Promise<Reply> {
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }

  /** Sends a request that must succeed and returns its result. */
  async ok(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const reply = await this.send(op, args);
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    return reply.result;
  }

  /** Sends a request that must fail and returns its error. */
  async fails(op: string, args: Record<string, unknown> = {}): Promise<ErrorBody> {
    const reply = await this.send(op, args);
    expect(reply.result, "expected an error").toBeUndefined();
    if (reply.error === undefined) {
      throw new Error("reply has neither result nor error");
    }
    return reply.error;
  }

  // Typed shortcuts. The casts state what the server's reply to each op is;
  // the tests then check the values.

  async read(...paths: string[]): Promise<ReadResult> {
    return (await this.ok("read", { paths })) as ReadResult;
  }

  async list(prefix: string): Promise<ListResult> {
    return (await this.ok("list", { prefix })) as ListResult;
  }

  async commit(args: Record<string, unknown>): Promise<CommitResult> {
    return (await this.ok("commit", args)) as CommitResult;
  }

  /** The content of a live file, failing the test if it is not live. */
  async content(path: string): Promise<string> {
    const [file] = (await this.read(path)).files;
    if (!("content" in file)) {
      throw new Error(`${path} is not live`);
    }
    return file.content;
  }

  close(): void {
    this.socket.close(1000, "done");
  }
}

/** Connects with a bearer token and returns a client. */
export async function connect(namespace = "test", token = AGENT_TOKEN): Promise<Client> {
  const response = await upgrade(namespace, { Authorization: `Bearer ${token}` });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error("no WebSocket in the 101 response");
  }
  socket.accept();
  return new Client(socket);
}

let counter = 0;

/** A path prefix unique to one test, so tests sharing a namespace never collide. */
export function uniqueFolder(label: string): string {
  counter++;
  return `${label}-${Date.now().toString(36)}-${counter}`;
}

/** Narrows an error to an enriched file conflict, failing the test otherwise. */
export function asFileConflict(error: ErrorBody): EnrichedFileConflict {
  if (error.status !== "conflict" || error.scope !== "file" || !("commits" in error)) {
    throw new Error(`expected a file conflict, got ${JSON.stringify(error)}`);
  }
  return error;
}

/** Narrows an error to an enriched folder conflict, failing the test otherwise. */
export function asFolderConflict(error: ErrorBody): EnrichedFolderConflict {
  if (error.status !== "conflict" || error.scope !== "folder" || !("changes" in error)) {
    throw new Error(`expected a folder conflict, got ${JSON.stringify(error)}`);
  }
  return error;
}

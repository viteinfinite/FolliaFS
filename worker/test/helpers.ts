// Test helpers: real WebSockets through the Worker (SELF.fetch with an
// Upgrade), so every test exercises auth, routing, hibernation handlers and
// the real Durable Object with SQLite.

import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";

import type { CommitResult } from "../src/ops/commit";
import type { CreatedToken } from "../src/tokens/ops";
import type { ListResult } from "../src/ops/list";
import type { ReadResult } from "../src/ops/read";
import type { EnrichedFileConflict, EnrichedFolderConflict, ErrorBody } from "../src/protocol";

// Tokens configured in vitest.config.ts.
export const AGENT_TOKEN = "test-agent-token";
export const HUMAN_TOKEN = "test-human-token";
export const READER_TOKEN = "test-reader-token";
export const OTHER_TOKEN = "test-other-token";
export const ADMIN_TOKEN = "test-admin-token";

export const BASE_URL = "https://follia.test";

/** A JSON response frame. */
export interface Reply {
  id: string | number | null;
  result?: unknown;
  error?: ErrorBody;
}

/** A frame the server sends on its own: `hello` on open, `epoch_changed` before closing. */
export interface ServerEvent {
  op: string;
  epoch: number;
  head_seq?: number;
}

export function stubFor(namespace: string) {
  return env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
}

/**
 * Creates a namespace if it does not exist yet (namespaces must be created
 * before use). Calls the Durable Object directly; the HTTP route is tested
 * in namespaces.test.ts.
 */
export async function ensureNamespace(namespace: string): Promise<void> {
  await stubFor(namespace).create(namespace);
}

/**
 * Opens a socket to a namespace, creating the namespace first; the HTTP
 * response is returned when it is not a 101.
 */
export async function upgrade(namespace: string, headers: Record<string, string>): Promise<Response> {
  await ensureNamespace(namespace);
  return rawUpgrade(namespace, headers);
}

/** Opens a socket to a namespace as it is, without creating it. */
export async function rawUpgrade(namespace: string, headers: Record<string, string>): Promise<Response> {
  return SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/ws`, { headers: { Upgrade: "websocket", ...headers } });
}

/** A connected protocol client with request ids and a queue of replies. */
export class Client {
  private nextId = 1;
  private readonly waiting = new Map<string | number | null, (reply: Reply) => void>();
  /** Every reply, in arrival order. */
  readonly received: Reply[] = [];
  /** Every server event (frames with an `op` and no `id`), in arrival order. */
  readonly events: ServerEvent[] = [];
  /** The `hello` frame, the first frame the server sends. */
  readonly hello: Promise<ServerEvent>;
  /** The close code and reason, once the server closes the socket. */
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(readonly socket: WebSocket) {
    let resolveHello: (hello: ServerEvent) => void = () => {};
    this.hello = new Promise((resolve) => {
      resolveHello = resolve;
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
    });
    socket.addEventListener("message", (event) => {
      const frame: Reply | ServerEvent = JSON.parse(String(event.data));
      if (isEvent(frame)) {
        this.events.push(frame);
        if (frame.op === "hello") {
          resolveHello(frame);
        }
        return;
      }
      this.received.push(frame);
      const resolve = this.waiting.get(frame.id);
      if (resolve !== undefined) {
        this.waiting.delete(frame.id);
        resolve(frame);
      }
    });
  }

  /**
   * Sends a request and waits for the reply with the same id. A commit
   * without an `idempotency_key` gets a fresh one.
   */
  send(op: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.nextId++;
    const reply = this.waitFor(id);
    const request = op === "commit" && !("idempotency_key" in args) ? { idempotency_key: newKey(), ...args } : args;
    this.socket.send(JSON.stringify({ id, op, ...request }));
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

/**
 * Connects with a bearer token (creating the namespace if needed) and
 * returns a client, once its `hello` frame arrived.
 */
export async function connect(namespace = "test", token = AGENT_TOKEN): Promise<Client> {
  const response = await upgrade(namespace, { Authorization: `Bearer ${token}` });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) {
    throw new Error("no WebSocket in the 101 response");
  }
  const client = new Client(socket);
  socket.accept();
  await client.hello;
  return client;
}

/**
 * Issues a token in a namespace with the static admin token (one hour
 * unless `expires_in` is given) and returns it with its secret.
 */
export async function issueToken(namespace: string, args: Record<string, unknown>): Promise<CreatedToken> {
  const admin = await connect(namespace, ADMIN_TOKEN);
  const created = (await admin.ok("token_create", { expires_in: 3600, ...args })) as CreatedToken;
  admin.close();
  return created;
}

/** Creates files (or overwrites them at their current version) in one commit, as `token`. */
export async function put(namespace: string, files: Record<string, string>, token = ADMIN_TOKEN): Promise<CommitResult> {
  const client = await connect(namespace, token);
  const paths = Object.keys(files);
  const current = (await client.read(...paths)).files;
  const ops = current.map((file) => ({
    op: "write",
    path: file.path,
    content: files[file.path],
    expect: "content" in file ? file.version : "absent",
  }));
  const result = await client.commit({ ops });
  client.close();
  return result;
}

/** A fresh idempotency key. */
export function newKey(): string {
  return crypto.randomUUID();
}

function isEvent(frame: Reply | ServerEvent): frame is ServerEvent {
  return "op" in frame && !("id" in frame);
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

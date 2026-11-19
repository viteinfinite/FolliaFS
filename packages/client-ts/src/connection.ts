// One WebSocket to a namespace: request ids, pipelining, server events.
//
// Requests are pipelined: each gets an id and its own promise, and replies
// may come back in any order. Frames without an id are server events:
// `hello` on open, `change` and `resync` for subscriptions, and
// `epoch_changed` or `forbidden` just before the server closes the socket.
//
// A Connection never reconnects; the client (src/client.ts) opens a new one.

import { ClientClosedError, EpochChangedError, errorFromBody, ForbiddenError, TransportError } from "./errors.js";
import type { Hello } from "./types.js";

/** The protocol version every connection offers. */
const PROTOCOL = "follia.v1";
/** Browsers and Node's WebSocket cannot set headers: the token travels as a subprotocol. */
const TOKEN_PROTOCOL_PREFIX = "follia.token.";

/** How long to wait for the server's `hello` before giving up on an attempt. */
const HELLO_TIMEOUT_MS = 10_000;

/** A frame the server sends on its own (no `id`). */
export interface ServerEvent {
  op: string;
  [key: string]: unknown;
}

/** Why a connection ended, as far as the client can tell. */
export type CloseReason =
  | { type: "transport" }
  | { type: "closed_by_client" }
  /** The namespace moved to another epoch; reconnecting is fine. */
  | { type: "epoch_changed"; epoch: number }
  /** The token expired or was revoked; reconnecting cannot help. */
  | { type: "forbidden"; message: string };

export interface ConnectionHandlers {
  onEvent(event: ServerEvent): void;
  onClose(connection: Connection, reason: CloseReason): void;
}

/** The WebSocket constructor to use: the global one by default (Node 22+, browsers). */
export type WebSocketConstructor = new (url: string, protocols: string[]) => WebSocket;

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  /** Runs with the result before any later frame is handled (see `request`). */
  onResult?: (result: unknown) => void;
}

export class Connection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closeReason: CloseReason = { type: "transport" };
  private ended = false;

  private constructor(
    private readonly socket: WebSocket,
    private readonly handlers: ConnectionHandlers,
    readonly hello: Hello,
  ) {}

  /**
   * Opens `<url>/v1/ns/<namespace>/ws` and waits for the server's `hello`.
   * Fails with a TransportError when the socket errors or closes first (a
   * refused handshake, 401 or 404 included: browsers do not expose the
   * status), or when no `hello` comes within HELLO_TIMEOUT_MS.
   *
   * Both `error` and `close` count: Node's WebSocket reports a failed
   * handshake with `error` only, and never closes.
   */
  static open(
    url: string,
    namespace: string,
    token: string,
    handlers: ConnectionHandlers,
    WebSocketImpl: WebSocketConstructor = globalThis.WebSocket,
  ): Promise<Connection> {
    const endpoint = `${socketBase(url)}/v1/ns/${encodeURIComponent(namespace)}/ws`;
    const socket = new WebSocketImpl(endpoint, [PROTOCOL, TOKEN_PROTOCOL_PREFIX + token, "follia.auth-close"]);
    return new Promise((resolve, reject) => {
      const stopWaiting = () => {
        clearTimeout(timer);
        socket.removeEventListener("message", onFirstFrame);
        socket.removeEventListener("close", closeBeforeHello);
        socket.removeEventListener("error", failBeforeHello);
      };
      const failBeforeHello = () => {
        stopWaiting();
        socket.close();
        reject(new TransportError(`could not connect to ${endpoint}`));
      };
      const closeBeforeHello = (event: CloseEvent) => {
        if (event.code === 4003) {
          stopWaiting();
          reject(new ForbiddenError({ status: "forbidden", message: event.reason || "token refused" }));
          return;
        }
        failBeforeHello();
      };
      const onFirstFrame = (event: MessageEvent) => {
        const frame = parseFrame(event.data);
        if (frame?.op !== "hello") {
          return;
        }
        stopWaiting();
        const connection = new Connection(socket, handlers, {
          epoch: Number(frame.epoch),
          head_seq: Number(frame.head_seq),
        });
        connection.listen();
        resolve(connection);
      };
      const timer = setTimeout(failBeforeHello, HELLO_TIMEOUT_MS);
      socket.addEventListener("message", onFirstFrame);
      socket.addEventListener("close", closeBeforeHello);
      socket.addEventListener("error", failBeforeHello);
    });
  }

  /**
   * Sends one request and resolves with its result, or rejects with the
   * server's typed error. `onResult` runs synchronously when the reply
   * arrives, before the next frame: `subscribe` uses it so the backlog
   * that follows its reply finds the subscription already known.
   */
  request(op: string, args: Record<string, unknown>, onResult?: (result: unknown) => void): Promise<unknown> {
    if (this.ended) {
      return Promise.reject(this.closedError());
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onResult });
      this.socket.send(JSON.stringify({ ...args, id, op }));
    });
  }

  /** Closes the socket normally; pending requests fail with ClientClosedError. */
  close(): void {
    this.closeReason = { type: "closed_by_client" };
    this.socket.close(1000, "client closed");
    this.end();
  }

  private listen(): void {
    this.socket.addEventListener("message", (event) => this.handleFrame(event.data));
    // An error may come without a close (see `open`): either ends the connection.
    this.socket.addEventListener("close", () => this.end());
    this.socket.addEventListener("error", () => {
      this.socket.close();
      this.end();
    });
  }

  private handleFrame(data: unknown): void {
    const frame = parseFrame(data);
    if (frame === undefined) {
      return;
    }
    if (frame.id === undefined) {
      this.handleEvent(frame as ServerEvent);
      return;
    }
    const pending = typeof frame.id === "number" ? this.pending.get(frame.id) : undefined;
    if (pending === undefined) {
      return;
    }
    this.pending.delete(frame.id as number);
    if (frame.error !== undefined) {
      pending.reject(errorFromBody(frame.error));
      return;
    }
    pending.onResult?.(frame.result);
    pending.resolve(frame.result);
  }

  private handleEvent(event: ServerEvent): void {
    if (event.op === "epoch_changed") {
      this.closeReason = { type: "epoch_changed", epoch: Number(event.epoch) };
      return;
    }
    if (event.op === "forbidden") {
      this.closeReason = { type: "forbidden", message: String(event.message ?? "forbidden") };
      return;
    }
    this.handlers.onEvent(event);
  }

  /** Fails every pending request and tells the client, once. */
  private end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    const error = this.closedError();
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.handlers.onClose(this, this.closeReason);
  }

  private closedError(): Error {
    switch (this.closeReason.type) {
      case "closed_by_client":
        return new ClientClosedError();
      case "epoch_changed":
        return new EpochChangedError({ status: "epoch_changed", epoch: this.closeReason.epoch });
      case "forbidden":
        return new ForbiddenError({ status: "forbidden", message: this.closeReason.message });
      case "transport":
        return new TransportError("the connection was lost");
    }
  }
}

/** `http(s)://` becomes `ws(s)://`; a trailing slash is dropped. */
function socketBase(url: string): string {
  return url.replace(/^http/, "ws").replace(/\/+$/, "");
}

function parseFrame(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== "string") {
    return undefined;
  }
  try {
    const frame: unknown = JSON.parse(data);
    return typeof frame === "object" && frame !== null && !Array.isArray(frame)
      ? (frame as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

// A small scripted stand-in for the Follia server: it accepts WebSockets,
// sends `hello`, and lets each test read the client's requests and answer
// them (or drop the connection) one by one.

import type { AddressInfo } from "node:net";

import { type WebSocket, WebSocketServer } from "ws";

export type Frame = Record<string, unknown>;

/** Values of type T in arrival order, awaited one at a time. */
class Queue<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((item: T) => void)[] = [];

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter === undefined) {
      this.items.push(item);
    } else {
      waiter(item);
    }
  }

  next(): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) {
      return Promise.resolve(item);
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

/** One client connection, as the server sees it. */
export class FakeConnection {
  private readonly requests = new Queue<Frame>();

  constructor(
    private readonly socket: WebSocket,
    /** The subprotocols the client offered. */
    readonly protocols: string[],
  ) {
    socket.on("message", (data) => this.requests.push(JSON.parse(String(data))));
  }

  /** The client's next request frame. */
  nextRequest(): Promise<Frame> {
    return this.requests.next();
  }

  send(frame: Frame): void {
    this.socket.send(JSON.stringify(frame));
  }

  reply(request: Frame, result: unknown): void {
    this.send({ id: request.id, result });
  }

  fail(request: Frame, error: Frame): void {
    this.send({ id: request.id, error });
  }

  /** Loses the connection without a close frame, like a crashed server or a cut network. */
  drop(): void {
    this.socket.terminate();
  }

  close(code: number, reason: string): void {
    this.socket.close(code, reason);
  }
}

export class FakeServer {
  /** What the next connections are told in `hello`. */
  hello = { epoch: 1, head_seq: 0 };
  refuseToken = false;
  private readonly connections = new Queue<FakeConnection>();

  private constructor(
    private readonly server: WebSocketServer,
    readonly url: string,
  ) {
    server.on("connection", (socket, request) => {
      if (this.refuseToken) {
        socket.close(4003, "token refused");
        return;
      }
      const offered = String(request.headers["sec-websocket-protocol"] ?? "")
        .split(",")
        .map((protocol) => protocol.trim());
      const connection = new FakeConnection(socket, offered);
      socket.send(JSON.stringify({ op: "hello", ...this.hello }));
      this.connections.push(connection);
    });
  }

  /** Listens on `port` (default: any free port). */
  static start(port = 0): Promise<FakeServer> {
    const server = new WebSocketServer({ port, host: "127.0.0.1" });
    return new Promise((resolve) => {
      server.on("listening", () => {
        const { port } = server.address() as AddressInfo;
        resolve(new FakeServer(server, `ws://127.0.0.1:${port}`));
      });
    });
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  /** The next connection the client opens. */
  nextConnection(): Promise<FakeConnection> {
    return this.connections.next();
  }

  stop(): Promise<void> {
    for (const client of this.server.clients) {
      client.terminate();
    }
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

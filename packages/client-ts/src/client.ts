// The client: typed operations over one connection that comes back on its
// own.
//
// When the connection is lost, the client reconnects with backoff.
// Requests made meanwhile wait for the new connection. Every subscription
// is sent again with the last seq it delivered, so the server replays the
// commits it missed. The client stops for good only when closed, or when
// the server refuses its token (`forbidden`), and then calls `onClose`.

import { Backoff, type BackoffOptions, sleep } from "./backoff.js";
import { type CloseReason, Connection, type ServerEvent, type WebSocketConstructor } from "./connection.js";
import { ClientClosedError, ForbiddenError, TransportError } from "./errors.js";
import { ClientSubscription, type SubscribeOptions } from "./subscription.js";
import type {
  BatchRequest,
  BatchResult,
  Change,
  CommitRequest,
  CommitResult,
  Hello,
  LeaseEvent,
  LeaseOptions,
  LeaseResult,
  LeasesResult,
  ListResult,
  LiveCloseResult,
  LiveFrame,
  LiveOpenResult,
  LiveUpdateResult,
  LogRequest,
  LogResult,
  ReadOptions,
  ReadPath,
  ReadResult,
  ReleaseResult,
  ResyncReason,
  RevertRequest,
  SubscribeReply,
} from "./types.js";

export interface ConnectOptions {
  /** The server, `ws(s)://` or `http(s)://` (for instance `ws://localhost:8787`). */
  url: string;
  namespace: string;
  /** Sent as a WebSocket subprotocol; never logged. */
  token: string;
  /** Delays between reconnect attempts. */
  reconnect?: BackoffOptions;
  /** Called once when the client stops for good: closed, or its token refused. */
  onClose?: (error: Error) => void;
  /**
   * Called when a connection opens (`true`) or is lost (`false`), for
   * instance to show "offline" in a UI. Not called for the first
   * connection `connect` waits for, nor after the client stopped.
   */
  onConnectionChange?: (connected: boolean) => void;
  /** A WebSocket constructor, if the global one is missing or must be replaced. */
  WebSocket?: WebSocketConstructor;
}

/** A live subscription. */
export interface SubscriptionHandle {
  readonly prefix: string;
  /** The last seq delivered (or the head it is known to be caught up to). */
  readonly lastSeq: number | undefined;
  /** Stops the subscription; no callback runs after this resolves. */
  unsubscribe(): Promise<void>;
}

/** Opens a client and waits for its first connection. */
export async function connect(options: ConnectOptions): Promise<FolliaClient> {
  const client = new FolliaClient(options);
  await client.start();
  return client;
}

export class FolliaClient {
  private connection: Connection | null = null;
  /** Settled when the next connection opens (or the client stops). */
  private nextConnection = new Deferred<Connection>();
  private readonly subscriptions = new Set<ClientSubscription>();
  /** Subscriptions still waiting for their first reply. */
  private readonly firstReplies = new Map<ClientSubscription, Deferred<void>>();
  private readonly backoff: Backoff;
  /** Why the client stopped for good; null while it is running. */
  private stopped: Error | null = null;
  private latestHello: Hello | null = null;
  private readonly liveListeners = new Set<(frame: LiveFrame) => void>();

  constructor(private readonly options: ConnectOptions) {
    this.backoff = new Backoff(options.reconnect);
  }

  /** Opens the first connection; fails (and stops) if it cannot be opened. */
  async start(): Promise<void> {
    try {
      this.attach(await this.open());
    } catch (error) {
      this.stop(error instanceof Error ? error : new TransportError(String(error)));
      throw error;
    }
  }

  /** The `hello` of the current (or last) connection: its epoch and head seq. */
  get hello(): Hello | null {
    return this.latestHello;
  }

  // -- operations ------------------------------------------------------------

  read(paths: ReadPath[], options: ReadOptions = {}): Promise<ReadResult> {
    return this.request("read", { paths, ...options }) as Promise<ReadResult>;
  }

  list(prefix = ""): Promise<ListResult> {
    return this.request("list", { prefix }) as Promise<ListResult>;
  }

  batch(requests: BatchRequest[]): Promise<BatchResult> {
    return this.request("batch", { requests }) as Promise<BatchResult>;
  }

  log(request: LogRequest = {}): Promise<LogResult> {
    return this.request("log", { ...request }) as Promise<LogResult>;
  }

  /**
   * Commits atomically. Without an `idempotency_key`, one is generated. If
   * the connection drops before the reply, the commit is sent once more
   * with the same key on the next connection: the server either commits
   * it or returns the first result (`replayed: true`), never both.
   */
  commit(request: CommitRequest): Promise<CommitResult> {
    return this.sendOnceMore("commit", { ...request, idempotency_key: request.idempotency_key ?? crypto.randomUUID() });
  }

  /**
   * Undoes commit `seq` (or only its changes to `paths`) with a new commit.
   * Sent like `commit`: with an idempotency key (generated when absent),
   * once more on the next connection if the reply is lost.
   */
  revert(request: RevertRequest): Promise<CommitResult> {
    return this.sendOnceMore("revert", { ...request, idempotency_key: request.idempotency_key ?? crypto.randomUUID() });
  }

  /**
   * Takes or renews an advisory lease ("I am editing this path"). It never
   * blocks a commit. When someone else holds it, resolves with `granted:
   * false` and their name: that is not an error.
   */
  lease(path: string, options: LeaseOptions = {}): Promise<LeaseResult> {
    return this.request("lease", { path, ...options }) as Promise<LeaseResult>;
  }

  /** Releases a lease (its holder, or an admin); `released: false` when there was none. */
  release(path: string): Promise<ReleaseResult> {
    return this.request("release", { path }) as Promise<ReleaseResult>;
  }

  /** The live leases under a prefix ("" for all) that the token can see. */
  leases(prefix = ""): Promise<LeasesResult> {
    return this.request("leases", { prefix }) as Promise<LeasesResult>;
  }

  // -- live co-editing ------------------------------------------------------
  //
  // Registrations live on the server with this connection: after a
  // reconnect, open the files again (`onConnectionChange(true)`).

  /** Starts editing `path`: joins its live session when another editor has it open. */
  liveOpen(path: string): Promise<LiveOpenResult> {
    return this.request("live_open", { path }) as Promise<LiveOpenResult>;
  }

  /** Stops editing `path`. */
  liveClose(path: string): Promise<LiveCloseResult> {
    return this.request("live_close", { path }) as Promise<LiveCloseResult>;
  }

  /** Sends one Yjs update (format v1, base64) made in `sessionId`; resolves once it is stored. */
  liveUpdate(path: string, sessionId: string, update: string): Promise<LiveUpdateResult> {
    return this.request("live_update", { path, session_id: sessionId, update }) as Promise<LiveUpdateResult>;
  }

  /** Receives every live frame of this client's connections; returns a function that stops it. */
  onLive(listener: (frame: LiveFrame) => void): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }

  /**
   * Watches a prefix ("" for the whole namespace). Resolves once the server
   * accepted it; `onChange` then runs once per commit, in order, across
   * reconnects.
   */
  async subscribe(prefix: string, options: SubscribeOptions): Promise<SubscriptionHandle> {
    this.throwIfStopped();
    const subscription = new ClientSubscription(prefix, options);
    const firstReply = new Deferred<void>();
    this.subscriptions.add(subscription);
    this.firstReplies.set(subscription, firstReply);
    // While disconnected, `attach` sends it on the next connection.
    if (this.connection !== null) {
      this.sendSubscribe(this.connection, subscription);
    }
    await firstReply.promise;
    return {
      prefix,
      get lastSeq() {
        return subscription.lastSeq;
      },
      unsubscribe: () => this.unsubscribe(subscription),
    };
  }

  /**
   * Sends any request and resolves with its result, waiting for a
   * connection if needed. Rejects with the server's typed error, or a
   * TransportError when the connection drops before the reply.
   */
  async request(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const connection = await this.currentConnection();
    return connection.request(op, args);
  }

  /** Sends a request carrying an idempotency key; after a transport failure, sends it once more. */
  private async sendOnceMore(op: string, args: Record<string, unknown>): Promise<CommitResult> {
    try {
      return (await this.request(op, args)) as CommitResult;
    } catch (error) {
      if (!(error instanceof TransportError)) {
        throw error;
      }
      return (await this.request(op, args)) as CommitResult;
    }
  }

  /** Closes the connection; no reconnect, no callback after this. */
  close(): void {
    if (this.stopped !== null) {
      return;
    }
    this.stop(new ClientClosedError());
    this.connection?.close();
  }

  // -- connections -----------------------------------------------------------

  private open(): Promise<Connection> {
    const { url, namespace, token } = this.options;
    const handlers = {
      onEvent: (event: ServerEvent) => this.handleEvent(event),
      onClose: (connection: Connection, reason: CloseReason) => this.handleClose(connection, reason),
    };
    return Connection.open(url, namespace, token, handlers, this.options.WebSocket);
  }

  /** A connection is up: requests may go, subscriptions are sent again. */
  private attach(connection: Connection, isReconnect = false): void {
    if (this.stopped !== null) {
      connection.close();
      return;
    }
    if (isReconnect) {
      this.options.onConnectionChange?.(true);
    }
    this.connection = connection;
    this.latestHello = connection.hello;
    this.backoff.reset();
    this.nextConnection.resolve(connection);
    for (const subscription of this.subscriptions) {
      this.sendSubscribe(connection, subscription);
    }
  }

  private handleClose(connection: Connection, reason: CloseReason): void {
    if (this.connection !== connection) {
      return;
    }
    this.connection = null;
    this.nextConnection = new Deferred();
    for (const subscription of this.subscriptions) {
      subscription.disconnected();
    }
    if (reason.type === "forbidden") {
      this.stop(new ForbiddenError({ status: "forbidden", message: reason.message }));
      return;
    }
    if (reason.type !== "closed_by_client") {
      this.options.onConnectionChange?.(false);
      // An epoch change is no reason to stop: the subscriptions come back
      // with their old epoch and each gets a `resync`.
      void this.reconnect();
    }
  }

  private async reconnect(): Promise<void> {
    while (this.stopped === null) {
      await sleep(this.backoff.next());
      if (this.stopped !== null) {
        return;
      }
      try {
        this.attach(await this.open(), true);
        return;
      } catch (error) {
        if (error instanceof ForbiddenError) {
          this.stop(error);
          return;
        }
        // Still unreachable: wait longer and try again.
      }
    }
  }

  private async currentConnection(): Promise<Connection> {
    this.throwIfStopped();
    return this.connection ?? this.nextConnection.promise;
  }

  /** Stops for good: fails whatever waits, tells the application once. */
  private stop(error: Error): void {
    if (this.stopped !== null) {
      return;
    }
    this.stopped = error;
    this.nextConnection.reject(error);
    for (const firstReply of this.firstReplies.values()) {
      firstReply.reject(error);
    }
    this.firstReplies.clear();
    this.subscriptions.clear();
    this.options.onClose?.(error);
  }

  private throwIfStopped(): void {
    if (this.stopped !== null) {
      throw this.stopped;
    }
  }

  // -- subscriptions ---------------------------------------------------------

  private sendSubscribe(connection: Connection, subscription: ClientSubscription): void {
    connection
      .request("subscribe", subscription.request(), (reply) => subscription.subscribed(reply as SubscribeReply))
      .then(() => this.settleFirstReply(subscription))
      .catch((error: unknown) => {
        // The connection dropped first: the next one sends it again.
        if (this.connection !== connection) {
          return;
        }
        // The server refused it (a bad prefix, too many subscriptions).
        this.subscriptions.delete(subscription);
        this.settleFirstReply(subscription, error instanceof Error ? error : new Error(String(error)));
      });
  }

  private settleFirstReply(subscription: ClientSubscription, error?: Error): void {
    const firstReply = this.firstReplies.get(subscription);
    if (firstReply === undefined) {
      return;
    }
    this.firstReplies.delete(subscription);
    if (error === undefined) {
      firstReply.resolve();
    } else {
      firstReply.reject(error);
    }
  }

  private async unsubscribe(subscription: ClientSubscription): Promise<void> {
    const serverId = subscription.serverId;
    this.subscriptions.delete(subscription);
    subscription.disconnected();
    if (this.connection === null || serverId === null) {
      return;
    }
    try {
      await this.connection.request("unsubscribe", { subscription_id: serverId });
    } catch {
      // Gone with its connection already: nothing left to stop.
    }
  }

  /** Routes a change or lease frame to every subscription it names, a resync to its one subscription, live frames to their listeners. */
  private handleEvent(event: ServerEvent): void {
    if (event.op.startsWith("live_")) {
      for (const listener of this.liveListeners) {
        listener(event as unknown as LiveFrame);
      }
      return;
    }
    if (event.op === "lease" || event.op === "lease_released") {
      const lease = event as unknown as LeaseEvent;
      for (const subscription of this.subscriptions) {
        if (subscription.serverId !== null && lease.subscriptions.includes(subscription.serverId)) {
          subscription.deliverLease(lease);
        }
      }
      return;
    }
    if (event.op === "change") {
      const change = event as unknown as Change;
      for (const subscription of this.subscriptions) {
        if (subscription.serverId !== null && change.subscriptions.includes(subscription.serverId)) {
          subscription.deliverChange(change);
        }
      }
      return;
    }
    if (event.op === "resync") {
      for (const subscription of this.subscriptions) {
        if (subscription.serverId === event.subscription_id) {
          subscription.deliverResync(event as unknown as { reason: ResyncReason; epoch: number; head_seq: number });
        }
      }
    }
  }
}

/** A promise with its resolve and reject at hand. */
class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: Error) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // Nobody may be waiting when it is rejected; that is not an error.
    this.promise.catch(() => {});
  }
}

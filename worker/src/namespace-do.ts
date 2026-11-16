// The namespace Durable Object: the single writer and source of truth for one
// namespace (spec "Architecture"). Clients talk to it over hibernatable
// WebSockets; the operations live in src/ops/ and src/tokens/.
//
// Creation: a namespace exists once an operator creates it (`create`, from
// the Worker's `_admin/create` route). Until then the object writes nothing
// to storage, not even its schema, and every entry point answers "not
// found" (404 for the site, `_info` and the socket). Once created, its
// SQLite schema is upgraded before any request is handled.
//
// Tokens: a socket is opened with a static token (the Worker resolved the
// caller) or an issued one (the Worker passes the token's hash and this
// object resolves it from its `tokens` table). Expiry is checked on every
// frame; revoking a token closes its sockets. A refused socket gets a
// `{"op":"forbidden","message"}` frame, then close code 4003.
//
// Change stream (src/subscriptions/): a socket may subscribe to prefixes;
// after each commit, every subscribed socket gets one `change` frame
// listing the files it may see. Subscriptions live in SQLite, so they
// survive hibernation; heartbeats (`{"op":"ping"}`) are answered by the
// runtime without waking the object.
//
// Leases (src/leases/) are advisory and live in SQLite; subscribers hear
// about them with `lease` and `lease_released` frames. A lease bound to a
// connection ends with its socket; the others end at their expiry, on the
// alarm.
//
// Live co-editing (src/live/): while two or more sockets edit the same
// file, it has a Yjs session; updates are stored on receipt and the alarm
// saves the merged text every 15 s. Editors and sessions live in SQLite.
// After a restart (sockets gone), sessions left with fewer than two
// editors are saved and ended; after hibernation they simply go on.
//
// Live pages (src/site/live.ts): public, read-only sockets opened by site
// pages, tagged apart from the API sockets; they watch a few paths and are
// told (coalesced, no content) when a commit changes one of them.
//
// The alarm (src/alarm.ts) is shared by idempotency expiry, lease expiry,
// history pruning (src/history/) and live session saves, and is armed only
// when one of them has work.
//
// Epochs (contract point 11): once per instance, before handling anything,
// the object asks the control plane for its namespace's epoch and adopts it
// if it differs from `meta.epoch`. The constructor does it when the
// namespace name is already recorded, which covers an object woken from
// hibernation by a WebSocket message or by its alarm; otherwise the first
// RPC or upgrade (which carries the name) does it.

import { DurableObject } from "cloudflare:workers";

import { armAlarm, runDueTasks } from "./alarm";
import { CALLER_HEADER, errorResponse, NAMESPACE_HEADER, TOKEN_HASH_HEADER, unauthorized } from "./auth";
import {
  attachmentOf,
  closeConnection,
  findConnection,
  openConnection,
  parseAccess,
  parseKind,
  type SocketAttachment,
} from "./connections";
import { ContentCache } from "./content-cache";
import { controlPlane } from "./control-do";
import { coreVersion } from "./core";
import { onEpochChanged } from "./epoch";
import { readHistorySettings, readHistoryState } from "./history/settings";
import { type LeaseEvent, publishLeaseEvents, released } from "./leases/events";
import { takeConnectionLeases } from "./leases/store";
import { LiveDocs } from "./live/docs";
import { closeEditorConnection } from "./live/ops";
import { type LiveContext, recoverSessions } from "./live/sessions";
import { removeConnection as removeEditorConnection } from "./live/store";
import { handleFrame, type MessageContext } from "./messages";
import type { Outgoing } from "./outbox";
import { ALL_PATHS, type AuthenticatedCaller, isObject } from "./protocol";
import { hasSchema, migrate } from "./schema";
import { newSiteLiveAttachment, SITE_LIVE_ROUTE, SITE_LIVE_TAG, SiteLiveHub } from "./site/live";
import { assetSeqs, type AssetSeqs, currentSiteFile, type CurrentSiteFile, snapshotFile, type SnapshotFile } from "./site/queries";
import { NamespaceStore } from "./storage";
import { publishCommit } from "./subscriptions/publish";
import { SubscriptionRegistry } from "./subscriptions/registry";
import { resolveIssuedToken } from "./tokens/resolve";

/** What `GET /v1/ns/:ns/_info` reports about a namespace. */
export interface NamespaceInfo {
  namespace: string;
  schema_version: number;
  epoch: number;
  head_seq: number;
  core_version: string;
  /** Live files only; tombstones are not counted. */
  file_count: number;
  /** Commits below this seq may have been pruned. */
  history_floor_seq: number;
  /** The SQLite database size in bytes, compared with the budget. */
  database_size: number;
  history_budget_bytes: number;
  /** True while commits that store new content are refused (src/history/budget.ts). */
  history_budget_full: boolean;
}

/** Heartbeats are answered by the runtime without waking the object. */
const PING = '{"op":"ping"}';
const PONG = '{"op":"pong"}';

/** The close code sent to every socket when the namespace adopts a new epoch. */
export const EPOCH_CHANGED_CLOSE_CODE = 4001;

/**
 * The close code sent when a socket's token expired or was revoked (4000 +
 * HTTP 403), after a `{"op":"forbidden"}` frame. Reconnecting with the same
 * token fails with 401.
 */
export const TOKEN_REFUSED_CLOSE_CODE = 4003;

/** What `create` reports: whether this call created the namespace, and its epoch. */
export interface CreateResult {
  created: boolean;
  epoch: number;
}

export class NamespaceDO extends DurableObject<Env> {
  private readonly store: NamespaceStore;
  /** Subscriptions of the open sockets: SQLite, with an index loaded on first use. */
  private readonly subscriptions: SubscriptionRegistry;
  /** The merged documents of live sessions, rebuilt from SQLite on first use. */
  private readonly docs: LiveDocs;
  /** The sockets of live site pages. */
  private readonly siteLive: SiteLiveHub;
  /** True once this instance has compared its epoch with the control plane's. */
  private epochChecked = false;
  /** True once the namespace has been created: its database has a schema. */
  private created = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new NamespaceStore(ctx.storage.sql, new ContentCache());
    this.subscriptions = new SubscriptionRegistry(ctx.storage.sql);
    this.docs = new LiveDocs(ctx.storage.sql);
    this.siteLive = new SiteLiveHub(ctx, this.store);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    ctx.blockConcurrencyWhile(async () => {
      // Reading sqlite_master writes nothing: an object that was never
      // created stays empty.
      this.created = hasSchema(ctx.storage.sql);
      if (!this.created) {
        return;
      }
      migrate(ctx.storage);
      const namespace = this.recordedNamespace();
      if (namespace !== undefined) {
        await this.syncEpoch(namespace);
      }
      await this.recoverLiveSessions();
    });
  }

  /**
   * Live sessions after a (re)start: editors whose socket is gone are
   * dropped, and sessions left with fewer than two editors saved and
   * ended (src/live/sessions.ts). Woken from hibernation, every socket is
   * still there and nothing changes.
   */
  private async recoverLiveSessions(): Promise<void> {
    const liveConnIds = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = attachmentOf(ws);
      if (attachment !== undefined) {
        liveConnIds.add(attachment.conn_id);
      }
    }
    const ctx = this.liveContext();
    recoverSessions(ctx, liveConnIds);
    this.deliver(ctx.outbox);
    await armAlarm(this.ctx.storage);
  }

  private liveContext(): LiveContext {
    return { storage: this.ctx.storage, store: this.store, docs: this.docs, outbox: [], now: Date.now() };
  }

  /**
   * Creates the namespace: its schema, its name, its epoch from the control
   * plane. Does nothing but report the epoch when it already exists.
   */
  async create(namespace: string): Promise<CreateResult> {
    // Synchronous, so no other request runs between the check and the migration.
    const createdNow = !this.created;
    if (createdNow) {
      migrate(this.ctx.storage);
      this.created = true;
    }
    await this.ensureEpoch(namespace);
    return { created: createdNow, epoch: this.store.epoch() };
  }

  /**
   * Describes the namespace, or null when it was never created. Like every
   * entry point, it receives the name the Worker derived this object's id
   * from.
   */
  async info(namespace: string): Promise<NamespaceInfo | null> {
    if (!this.created) {
      return null;
    }
    await this.ensureEpoch(namespace);
    const { file_count } = this.ctx.storage.sql
      .exec<{ file_count: number }>("SELECT COUNT(*) AS file_count FROM files WHERE deleted = 0")
      .one();

    const sql = this.ctx.storage.sql;
    return {
      namespace: this.readMeta("namespace"),
      schema_version: Number(this.readMeta("schema_version")),
      epoch: this.store.epoch(),
      head_seq: this.store.headSeq(),
      core_version: coreVersion(),
      file_count,
      history_floor_seq: readHistoryState(sql).floorSeq,
      database_size: sql.databaseSize,
      history_budget_bytes: readHistorySettings(sql).budgetBytes,
      history_budget_full: readHistoryState(sql).budgetFull,
    };
  }

  /**
   * Re-reads the epoch from the control plane and adopts it if it changed.
   * Called by the Worker right after it bumps the epoch. Returns the epoch,
   * or null when the namespace was never created.
   */
  async checkEpoch(namespace: string): Promise<number | null> {
    if (!this.created) {
      return null;
    }
    this.recordNamespace(namespace);
    await this.ctx.blockConcurrencyWhile(() => this.syncEpoch(namespace));
    return this.store.epoch();
  }

  /** True once the namespace was created. */
  async exists(): Promise<boolean> {
    return this.created;
  }

  /**
   * The caller of an issued token, from the hash the Worker computed, or
   * null when the token is unknown, expired or revoked (or the namespace
   * was never created). Used by `GET /v1/ns/:ns/_whoami`.
   */
  async resolveToken(tokenHash: string): Promise<AuthenticatedCaller | null> {
    if (!this.created) {
      return null;
    }
    const resolution = resolveIssuedToken(this.ctx.storage.sql, tokenHash, Date.now());
    return resolution.ok ? resolution.caller : null;
  }

  // -- web serving (src/site/): public, read-only lookups ------------------

  /**
   * The first live file among `candidates` (normalized paths), with the
   * epoch and head seq; null when the namespace was never created.
   */
  async siteFile(namespace: string, candidates: string[]): Promise<CurrentSiteFile | null> {
    if (!this.created) {
      return null;
    }
    await this.ensureEpoch(namespace);
    return currentSiteFile(this.store, candidates);
  }

  /** The seq that last changed each live path at or before `atSeq`, for the HTML rewriter. */
  async siteAssetSeqs(namespace: string, epoch: number, atSeq: number, paths: string[]): Promise<AssetSeqs> {
    if (!this.created) {
      return { status: "gone" };
    }
    await this.ensureEpoch(namespace);
    return assetSeqs(this.store, epoch, atSeq, paths);
  }

  /** The content of `path` as of `seq`, for `/_s/<epoch>-<seq>/<path>`. */
  async siteSnapshot(namespace: string, epoch: number, seq: number, path: string): Promise<SnapshotFile> {
    if (!this.created) {
      return { status: "gone" };
    }
    await this.ensureEpoch(namespace);
    return snapshotFile(this.store, epoch, seq, path);
  }

  /**
   * Accepts a WebSocket upgrade forwarded by the Worker, which has put the
   * namespace name in the namespace header and either a static caller in
   * the caller header or an issued token's hash in the token-hash header.
   * The first frame on the socket is `{"op":"hello","epoch","head_seq"}`.
   */
  async fetch(request: Request): Promise<Response> {
    const namespace = request.headers.get(NAMESPACE_HEADER);
    if (request.headers.get("Upgrade") !== "websocket" || namespace === null) {
      return new Response(null, { status: 400 });
    }
    if (!this.created) {
      return errorResponse(404, "not_found", `namespace ${namespace} does not exist; an admin creates it first`);
    }
    await this.ensureEpoch(namespace);
    if (new URL(request.url).pathname === SITE_LIVE_ROUTE) {
      return this.openSiteLive();
    }
    const caller = this.callerOf(request.headers);
    if (caller === undefined) {
      return unauthorized();
    }

    const { 0: client, 1: server } = new WebSocketPair();
    const attachment: SocketAttachment = openConnection(this.ctx.storage.sql, caller);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    server.send(JSON.stringify({ op: "hello", epoch: this.store.epoch(), head_seq: this.store.headSeq() }));

    const headers = new Headers();
    const protocol = request.headers.get("Sec-WebSocket-Protocol");
    if (protocol !== null) {
      headers.set("Sec-WebSocket-Protocol", protocol);
    }
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  /** A live site page's socket: public, read-only, no connection row (src/site/live.ts). */
  private openSiteLive(): Response {
    if (!this.siteLive.hasRoom()) {
      return new Response("Too many live pages are open\n", { status: 503, headers: { "Cache-Control": "no-store" } });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [SITE_LIVE_TAG]);
    server.serializeAttachment(newSiteLiveAttachment());
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Closed by an epoch change or a revocation while this message was queued.
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (this.siteLive.isSiteLive(ws)) {
      this.siteLive.onMessage(ws, message);
      return;
    }
    const attachment = attachmentOf(ws);
    if (attachment === undefined) {
      ws.close(1008, "unknown connection; reconnect");
      return;
    }
    if (attachment.expires_at !== null && attachment.expires_at <= Date.now()) {
      this.refuse(ws, "this token has expired");
      return;
    }
    const connection = findConnection(this.ctx.storage.sql, attachment.conn_id);
    if (connection.status === "revoked") {
      this.refuse(ws, "this token was revoked");
      return;
    }
    if (connection.status === "unknown") {
      ws.close(1008, "unknown connection; reconnect");
      return;
    }
    const context: MessageContext = {
      env: this.env,
      storage: this.ctx.storage,
      store: this.store,
      caller: connection.caller,
      connId: attachment.conn_id,
      subscriptions: this.subscriptions,
      docs: this.docs,
      revokedTokenIds: [],
      outbox: [],
      followUps: [],
      leaseEvents: [],
    };
    const response = handleFrame(message, context);
    // Everything up to the `await` below runs in one synchronous turn: the
    // reply, a subscription's backlog, then the change frames of a commit,
    // with no other message or commit in between.
    ws.send(JSON.stringify(response));
    for (const frame of context.followUps) {
      ws.send(JSON.stringify(frame));
    }
    this.deliver(context.outbox);
    this.publishLeases(context.leaseEvents);
    for (const tokenId of context.revokedTokenIds) {
      this.closeSocketsOf(tokenId);
    }
    await armAlarm(this.ctx.storage);
  }

  /** Sends what an operation left to send, in order (src/outbox.ts). */
  private deliver(outbox: Outgoing[]): void {
    for (const item of outbox) {
      if (item.type === "change") {
        this.publish(item.seq);
      } else {
        this.sendTo(item.connIds, item.frame);
      }
    }
  }

  /** Sends one frame to the open sockets of these connections. */
  private sendTo(connIds: string[], frame: unknown): void {
    const wanted = new Set(connIds);
    const text = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets()) {
      const connId = attachmentOf(ws)?.conn_id;
      if (connId !== undefined && wanted.has(connId) && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(text);
        } catch {
          // Closing under us: its close handler forgets it.
        }
      }
    }
  }

  /** Sends the change frame of commit `seq` to every subscribed socket, and tells live pages. */
  private publish(seq: number): void {
    this.siteLive.onCommit(seq);
    const outcome = publishCommit(this.store, this.subscriptions, this.ctx.getWebSockets(), seq, Date.now());
    for (const ws of outcome.expired) {
      this.refuse(ws, "this token has expired");
    }
  }

  /** Tells subscribers about leases taken, renewed or released. */
  private publishLeases(events: LeaseEvent[]): void {
    publishLeaseEvents(this.subscriptions, this.ctx.getWebSockets(), events, Date.now());
  }

  /** Runs the alarm tasks that are due, then sets the alarm for the next one. */
  async alarm(): Promise<void> {
    const effects = runDueTasks({ storage: this.ctx.storage, store: this.store, docs: this.docs }, Date.now());
    this.publishLeases(released(effects.releasedLeases));
    this.deliver(effects.outbox);
    await armAlarm(this.ctx.storage);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.forget(ws);
    // Complete the closing handshake. 1005 ("no status") and 1006
    // ("abnormal") are reserved and cannot be sent back.
    const reply = code === 1005 || code === 1006 ? 1000 : code;
    ws.close(reply, reason);
    await armAlarm(this.ctx.storage);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.forget(ws);
    await armAlarm(this.ctx.storage);
  }

  /**
   * Forgets a socket's connection and, with it, its subscriptions, the
   * leases bound to it (subscribers are told those are released) and the
   * files it was editing (a session left with one editor saves and ends).
   * The callers arm the alarm: a session whose save failed must retry.
   */
  private forget(ws: WebSocket): void {
    const attachment = attachmentOf(ws);
    if (attachment !== undefined) {
      const sql = this.ctx.storage.sql;
      closeConnection(sql, attachment.conn_id);
      this.subscriptions.removeConnection(attachment.conn_id);
      const paths = takeConnectionLeases(sql, attachment.conn_id, Date.now());
      this.publishLeases(released(paths));
      const ctx = this.liveContext();
      closeEditorConnection(ctx, removeEditorConnection(sql, attachment.conn_id));
      this.deliver(ctx.outbox);
    }
  }

  /**
   * The caller of an upgrade: the static caller the Worker resolved, or the
   * issued token whose hash it passed, if that token is known, unexpired
   * and not revoked. Undefined otherwise.
   */
  private callerOf(headers: Headers): AuthenticatedCaller | undefined {
    const tokenHash = headers.get(TOKEN_HASH_HEADER);
    if (tokenHash !== null) {
      const resolution = resolveIssuedToken(this.ctx.storage.sql, tokenHash, Date.now());
      return resolution.ok ? resolution.caller : undefined;
    }
    return parseCallerHeader(headers.get(CALLER_HEADER));
  }

  /** Tells the client why, then closes the socket and forgets its connection. */
  private refuse(ws: WebSocket, message: string): void {
    this.forget(ws);
    ws.send(JSON.stringify({ op: "forbidden", message }));
    ws.close(TOKEN_REFUSED_CLOSE_CODE, "forbidden");
    // A session it left may need its save retried.
    void armAlarm(this.ctx.storage);
  }

  /** Closes every socket opened with a token that was just revoked. */
  private closeSocketsOf(tokenId: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (attachmentOf(ws)?.token_id === tokenId && ws.readyState === WebSocket.OPEN) {
        this.refuse(ws, "this token was revoked");
      }
    }
  }

  /** Records the namespace name and makes sure this instance has checked its epoch. */
  private async ensureEpoch(namespace: string): Promise<void> {
    this.recordNamespace(namespace);
    if (this.epochChecked) {
      return;
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      // Another request may have checked while this one waited.
      if (!this.epochChecked) {
        await this.syncEpoch(namespace);
      }
    });
  }

  /** Asks the control plane for the namespace's epoch and adopts it if it differs. */
  private async syncEpoch(namespace: string): Promise<void> {
    const authoritative = await controlPlane(this.env).epochOf(namespace);
    if (authoritative !== this.store.epoch()) {
      this.adoptEpoch(authoritative);
    }
    this.epochChecked = true;
  }

  /**
   * Moves to a new epoch (the namespace was restored): clears what belonged
   * to the old one, then tells every connected client and closes its socket.
   */
  private adoptEpoch(epoch: number): void {
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'epoch'", String(epoch));
      onEpochChanged(storage.sql);
      storage.sql.exec("DELETE FROM connections");
    });
    // onEpochChanged cleared the subscriptions and live tables under these.
    this.subscriptions.invalidate();
    this.docs.clear();
    const notice = JSON.stringify({ op: "epoch_changed", epoch });
    for (const ws of this.ctx.getWebSockets()) {
      ws.send(notice);
      ws.close(EPOCH_CHANGED_CLOSE_CODE, "epoch_changed");
    }
  }

  /** The namespace name, recorded the first time the Worker passes it. */
  private recordNamespace(namespace: string): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('namespace', ?)", namespace);
  }

  private recordedNamespace(): string | undefined {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'namespace'")
      .toArray();
    return rows.length === 0 ? undefined : rows[0].value;
  }

  private readMeta(key: string): string {
    return this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .one().value;
  }
}

/**
 * Parses the static caller the Worker resolved; undefined when absent or
 * malformed. Static tokens cover every path and never expire.
 */
function parseCallerHeader(header: string | null): AuthenticatedCaller | undefined {
  if (header === null) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(header);
    if (!isObject(value) || typeof value.identity !== "string" || typeof value.admin !== "boolean") {
      return undefined;
    }
    return {
      identity: value.identity,
      kind: parseKind(value.kind),
      admin: value.admin,
      access: parseAccess(value.access),
      paths: ALL_PATHS,
      tokenId: null,
      expiresAt: null,
    };
  } catch {
    return undefined;
  }
}

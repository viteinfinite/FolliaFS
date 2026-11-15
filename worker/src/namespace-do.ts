// The namespace Durable Object: the single writer and source of truth for one
// namespace (spec "Architecture"). Its SQLite schema is created or upgraded
// before any request is handled. Clients talk to it over hibernatable
// WebSockets; the operations live in src/ops/.
//
// Epochs (contract point 11): once per instance, before handling anything,
// the object asks the control plane for its namespace's epoch and adopts it
// if it differs from `meta.epoch`. The constructor does it when the
// namespace name is already recorded, which covers an object woken from
// hibernation by a WebSocket message or by its alarm; otherwise the first
// RPC or upgrade (which carries the name) does it.

import { DurableObject } from "cloudflare:workers";

import { armAlarm, runDueTasks } from "./alarm";
import { CALLER_HEADER, NAMESPACE_HEADER } from "./auth";
import { closeConnection, findConnection, openConnection, parseAccess, parseKind, type SocketAttachment } from "./connections";
import { ContentCache } from "./content-cache";
import { controlPlane } from "./control-do";
import { coreVersion } from "./core";
import { onEpochChanged } from "./epoch";
import { handleFrame } from "./messages";
import { type AuthenticatedCaller, isObject } from "./protocol";
import { migrate } from "./schema";
import { assetSeqs, type AssetSeqs, currentSiteFile, type CurrentSiteFile, snapshotFile, type SnapshotFile } from "./site/queries";
import { NamespaceStore } from "./storage";

/** What `GET /v1/ns/:ns/_info` reports about a namespace. */
export interface NamespaceInfo {
  namespace: string;
  schema_version: number;
  epoch: number;
  head_seq: number;
  core_version: string;
  /** Live files only; tombstones are not counted. */
  file_count: number;
}

/** Heartbeats are answered by the runtime without waking the object. */
const PING = '{"op":"ping"}';
const PONG = '{"op":"pong"}';

/** The close code sent to every socket when the namespace adopts a new epoch. */
export const EPOCH_CHANGED_CLOSE_CODE = 4001;

export class NamespaceDO extends DurableObject<Env> {
  private readonly store: NamespaceStore;
  /** True once this instance has compared its epoch with the control plane's. */
  private epochChecked = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new NamespaceStore(ctx.storage.sql, new ContentCache());
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage);
      const namespace = this.recordedNamespace();
      if (namespace !== undefined) {
        await this.syncEpoch(namespace);
      }
    });
  }

  /**
   * Describes the namespace. Like every entry point, it receives the name the
   * Worker derived this object's id from.
   */
  async info(namespace: string): Promise<NamespaceInfo> {
    await this.ensureEpoch(namespace);
    const { file_count } = this.ctx.storage.sql
      .exec<{ file_count: number }>("SELECT COUNT(*) AS file_count FROM files WHERE deleted = 0")
      .one();

    return {
      namespace: this.readMeta("namespace"),
      schema_version: Number(this.readMeta("schema_version")),
      epoch: this.store.epoch(),
      head_seq: this.store.headSeq(),
      core_version: coreVersion(),
      file_count,
    };
  }

  /**
   * Re-reads the epoch from the control plane and adopts it if it changed.
   * Called by the Worker right after it bumps the epoch. Returns the epoch.
   */
  async checkEpoch(namespace: string): Promise<number> {
    this.recordNamespace(namespace);
    await this.ctx.blockConcurrencyWhile(() => this.syncEpoch(namespace));
    return this.store.epoch();
  }

  // -- web serving (src/site/): public, read-only lookups ------------------

  /** The first live file among `candidates` (normalized paths), with the epoch and head seq. */
  async siteFile(namespace: string, candidates: string[]): Promise<CurrentSiteFile> {
    await this.ensureEpoch(namespace);
    return currentSiteFile(this.store, candidates);
  }

  /** The seq that last changed each live path at or before `atSeq`, for the HTML rewriter. */
  async siteAssetSeqs(namespace: string, epoch: number, atSeq: number, paths: string[]): Promise<AssetSeqs> {
    await this.ensureEpoch(namespace);
    return assetSeqs(this.store, epoch, atSeq, paths);
  }

  /** The content of `path` as of `seq`, for `/_s/<epoch>-<seq>/<path>`. */
  async siteSnapshot(namespace: string, epoch: number, seq: number, path: string): Promise<SnapshotFile> {
    await this.ensureEpoch(namespace);
    return snapshotFile(this.store, epoch, seq, path);
  }

  /**
   * Accepts a WebSocket upgrade forwarded by the Worker, which has already
   * authenticated the caller and put it in the internal caller header, and
   * the namespace name in the namespace header. The first frame on the
   * socket is `{"op":"hello","epoch","head_seq"}`.
   */
  async fetch(request: Request): Promise<Response> {
    const caller = parseCallerHeader(request.headers.get(CALLER_HEADER));
    const namespace = request.headers.get(NAMESPACE_HEADER);
    if (request.headers.get("Upgrade") !== "websocket" || caller === undefined || namespace === null) {
      return new Response(null, { status: 400 });
    }
    await this.ensureEpoch(namespace);

    const { 0: client, 1: server } = new WebSocketPair();
    const attachment: SocketAttachment = { conn_id: openConnection(this.ctx.storage.sql, caller) };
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

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Closed by an epoch change while this message was queued.
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const connId = connIdOf(ws);
    const caller = connId === undefined ? undefined : findConnection(this.ctx.storage.sql, connId);
    if (caller === undefined) {
      ws.close(1008, "unknown connection; reconnect");
      return;
    }
    const response = handleFrame(message, { storage: this.ctx.storage, store: this.store, caller });
    ws.send(JSON.stringify(response));
    await armAlarm(this.ctx.storage);
  }

  /** Runs the alarm tasks that are due, then sets the alarm for the next one. */
  async alarm(): Promise<void> {
    runDueTasks(this.ctx.storage, Date.now());
    await armAlarm(this.ctx.storage);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.forget(ws);
    // Complete the closing handshake. 1005 ("no status") and 1006
    // ("abnormal") are reserved and cannot be sent back.
    const reply = code === 1005 || code === 1006 ? 1000 : code;
    ws.close(reply, reason);
  }

  webSocketError(ws: WebSocket): void {
    this.forget(ws);
  }

  private forget(ws: WebSocket): void {
    const connId = connIdOf(ws);
    if (connId !== undefined) {
      closeConnection(this.ctx.storage.sql, connId);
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

function connIdOf(ws: WebSocket): string | undefined {
  const attachment: unknown = ws.deserializeAttachment();
  return isObject(attachment) && typeof attachment.conn_id === "string" ? attachment.conn_id : undefined;
}

/** Parses the caller the Worker resolved; undefined when absent or malformed. */
function parseCallerHeader(header: string | null): AuthenticatedCaller | undefined {
  if (header === null) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(header);
    if (!isObject(value) || typeof value.identity !== "string" || typeof value.admin !== "boolean") {
      return undefined;
    }
    return { identity: value.identity, kind: parseKind(value.kind), admin: value.admin, access: parseAccess(value.access) };
  } catch {
    return undefined;
  }
}

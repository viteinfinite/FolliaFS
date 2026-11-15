// The namespace Durable Object: the single writer and source of truth for one
// namespace (spec "Architecture"). Its SQLite schema is created or upgraded
// before any request is handled. Clients talk to it over hibernatable
// WebSockets; the operations live in src/ops/.

import { DurableObject } from "cloudflare:workers";

import { CALLER_HEADER } from "./auth";
import { closeConnection, findConnection, openConnection, parseAccess, parseKind, type SocketAttachment } from "./connections";
import { ContentCache } from "./content-cache";
import { coreVersion } from "./core";
import { handleFrame } from "./messages";
import { type AuthenticatedCaller, isObject } from "./protocol";
import { migrate } from "./schema";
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

export class NamespaceDO extends DurableObject<Env> {
  private readonly store: NamespaceStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new NamespaceStore(ctx.storage.sql, new ContentCache());
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage);
    });
  }

  /**
   * Describes the namespace. `namespace` is the name the Worker derived this
   * object's id from; it is recorded on the first call.
   */
  info(namespace: string): NamespaceInfo {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('namespace', ?)", namespace);

    const { file_count } = sql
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
   * Accepts a WebSocket upgrade forwarded by the Worker, which has already
   * authenticated the caller and put it in the internal caller header.
   */
  fetch(request: Request): Response {
    const caller = parseCallerHeader(request.headers.get(CALLER_HEADER));
    if (request.headers.get("Upgrade") !== "websocket" || caller === undefined) {
      return new Response(null, { status: 400 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    const attachment: SocketAttachment = { conn_id: openConnection(this.ctx.storage.sql, caller) };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    const headers = new Headers();
    const protocol = request.headers.get("Sec-WebSocket-Protocol");
    if (protocol !== null) {
      headers.set("Sec-WebSocket-Protocol", protocol);
    }
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const connId = connIdOf(ws);
    const caller = connId === undefined ? undefined : findConnection(this.ctx.storage.sql, connId);
    if (caller === undefined) {
      ws.close(1008, "unknown connection; reconnect");
      return;
    }
    const response = handleFrame(message, { storage: this.ctx.storage, store: this.store, caller });
    ws.send(JSON.stringify(response));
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

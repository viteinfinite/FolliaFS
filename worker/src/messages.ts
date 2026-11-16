// The WebSocket message protocol (spec "Operations and protocol"): JSON text
// frames `{ "id", "op", ...args }`, answered with `{ "id", "result" }` or
// `{ "id", "error" }`. Handling is synchronous, so frames are answered in
// arrival order and clients may pipeline.
//
// A request may carry the `epoch` it was made in; it is checked before the
// operation runs (and before a commit's transaction starts), see src/epoch.ts.

import { staticIdentities } from "./auth";
import { checkRequestEpoch } from "./epoch";
import type { LeaseEvent } from "./leases/events";
import { lease, type LeaseCaller, leases, release } from "./leases/ops";
import type { LiveDocs } from "./live/docs";
import { runOutsideWrite, touchedByCommit, touchedByRevert } from "./live/outside-writes";
import { liveClose, liveOpen, liveUpdate } from "./live/ops";
import type { LiveContext } from "./live/sessions";
import type { Outgoing } from "./outbox";
import { batch } from "./ops/batch";
import { blame } from "./ops/blame";
import { commit, type CommitResult } from "./ops/commit";
import { list } from "./ops/list";
import { log } from "./ops/log";
import { read } from "./ops/read";
import { revert } from "./ops/revert";
import { subscribe, unsubscribe } from "./subscriptions/ops";
import type { SubscriptionRegistry } from "./subscriptions/registry";
import { tokenCreate, tokenList, tokenRevoke } from "./tokens/ops";
import { type AuthenticatedCaller, type ErrorBody, invalid, isObject, OpError, tooLarge } from "./protocol";
import type { NamespaceStore } from "./storage";

/** 8 MiB of commit content plus room for JSON overhead. */
export const MAX_FRAME_BYTES = 9 * 1024 * 1024;

export type RequestId = string | number | null;

export type Response = { id: RequestId; result: unknown } | { id: RequestId; error: ErrorBody };

export interface MessageContext {
  env: Env;
  storage: DurableObjectStorage;
  store: NamespaceStore;
  caller: AuthenticatedCaller;
  /** The connection the frame arrived on. */
  connId: string;
  subscriptions: SubscriptionRegistry;
  /**
   * Filled by `token_revoke`: the tokens whose sockets the namespace closes
   * once the reply has been sent.
   */
  revokedTokenIds: string[];
  /** The live session documents (src/live/docs.ts). */
  docs: LiveDocs;
  /**
   * Filled by `commit` and `revert` (not by a replayed retry), live session
   * saves and the live ops: the commits announced to subscribers and the
   * frames sent to live editors once the reply has been sent, in order.
   */
  outbox: Outgoing[];
  /**
   * Filled by `subscribe`: frames (backlog, resync) sent on this socket
   * right after the reply, before anything else.
   */
  followUps: unknown[];
  /**
   * Filled by `lease` and `release`: what subscribers are told once the
   * reply has been sent.
   */
  leaseEvents: LeaseEvent[];
}

/** Answers one frame. Never throws: unexpected failures become an `internal` error. */
export function handleFrame(frame: string | ArrayBuffer, context: MessageContext): Response {
  let id: RequestId = null;
  try {
    const request = parseFrame(frame);
    id = request.id;
    const { op, ...args } = request.body;
    if (typeof op !== "string") {
      throw invalid("request has no `op`");
    }
    checkRequestEpoch(request.body, context.store);
    return { id, result: runOp(op, args, context) };
  } catch (error) {
    if (error instanceof OpError) {
      return { id, error: error.error };
    }
    // Never echo the exception: it could quote file contents.
    console.error("follia: request failed", error instanceof Error ? error.name : typeof error);
    return { id, error: { status: "internal", message: "internal error" } };
  }
}

function runOp(op: string, args: Record<string, unknown>, context: MessageContext): unknown {
  switch (op) {
    case "read":
      return read(context.store, context.caller, args);
    case "list":
      return list(context.store, context.caller, args);
    case "batch":
      return batch(context.store, context.caller, args);
    case "commit":
      return runOutsideWrite(liveContext(context), context.caller, args, {
        kind: "commit",
        touched: touchedByCommit(args),
        run: (live) => commit(context.storage, context.store, context.caller, args, live),
        announce: (result) => announce(result, context),
      });
    case "log":
      return log(context.store, context.caller, args);
    case "blame":
      return blame(context.store, context.caller, args);
    case "revert":
      return runOutsideWrite(liveContext(context), context.caller, args, {
        kind: "revert",
        touched: touchedByRevert(context.store, args),
        run: (live) => revert(context.storage, context.store, context.caller, args, live),
        announce: (result) => announce(result, context),
      });
    case "subscribe": {
      const subscriber = { connId: context.connId, caller: context.caller };
      const outcome = subscribe(context.store, context.subscriptions, subscriber, args);
      context.followUps.push(...outcome.frames);
      return outcome.result;
    }
    case "unsubscribe":
      return unsubscribe(context.subscriptions, context.connId, args);
    case "lease": {
      const outcome = lease(context.storage.sql, leaseCaller(context), args);
      context.leaseEvents.push(...outcome.events);
      return outcome.result;
    }
    case "release": {
      const outcome = release(context.storage.sql, leaseCaller(context), args);
      context.leaseEvents.push(...outcome.events);
      return outcome.result;
    }
    case "leases":
      return leases(context.storage.sql, leaseCaller(context), args);
    case "live_open":
      return liveOpen(liveContext(context), editorOf(context), args);
    case "live_close":
      return liveClose(liveContext(context), editorOf(context), args);
    case "live_update":
      return liveUpdate(liveContext(context), editorOf(context), args);
    case "token_create":
      return tokenCreate(context.storage.sql, context.caller, args, Date.now(), staticIdentities(context.env));
    case "token_list":
      return tokenList(context.storage.sql, context.caller, Date.now());
    case "token_revoke": {
      const revoked = tokenRevoke(context.storage.sql, context.caller, args, Date.now());
      context.revokedTokenIds.push(revoked.id);
      return revoked;
    }
    default:
      throw invalid(`unknown op ${JSON.stringify(op)}`);
  }
}

function leaseCaller(context: MessageContext): LeaseCaller {
  return { caller: context.caller, connId: context.connId, now: Date.now() };
}

/** Records a new commit for the change stream; a replayed retry announces nothing. */
function announce(result: CommitResult, context: MessageContext): void {
  if (result.replayed !== true) {
    context.outbox.push({ type: "change", seq: result.seq });
  }
}

function liveContext(context: MessageContext): LiveContext {
  return { storage: context.storage, store: context.store, docs: context.docs, outbox: context.outbox, now: Date.now() };
}

function editorOf(context: MessageContext): { caller: AuthenticatedCaller; connId: string } {
  return { caller: context.caller, connId: context.connId };
}

/** Parses a frame into its id and the rest of the request. */
function parseFrame(frame: string | ArrayBuffer): { id: string | number; body: Record<string, unknown> } {
  if (typeof frame !== "string") {
    throw invalid("binary frames are not supported; send JSON text frames");
  }
  if (exceedsFrameLimit(frame)) {
    throw tooLarge(`frames are limited to ${MAX_FRAME_BYTES} bytes`);
  }
  let message: unknown;
  try {
    message = JSON.parse(frame);
  } catch {
    throw invalid("frame is not valid JSON");
  }
  if (!isObject(message) || (typeof message.id !== "string" && typeof message.id !== "number")) {
    throw invalid("a request is a JSON object with an `id` (string or number) and an `op`");
  }
  const { id, ...body } = message;
  return { id, body };
}

/** True when the frame is more than MAX_FRAME_BYTES of UTF-8. */
function exceedsFrameLimit(text: string): boolean {
  // A UTF-16 code unit takes at most 3 UTF-8 bytes, so most frames need no count.
  if (text.length * 3 <= MAX_FRAME_BYTES) {
    return false;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800 || (unit >= 0xd800 && unit <= 0xdfff)) {
      // Each half of a surrogate pair counts 2: 4 bytes for the pair.
      bytes += 2;
    } else {
      bytes += 3;
    }
  }
  return bytes > MAX_FRAME_BYTES;
}

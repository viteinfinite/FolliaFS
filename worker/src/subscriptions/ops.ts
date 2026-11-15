// `subscribe { prefix, since_seq?, epoch? }` and `unsubscribe
// { subscription_id }` (spec "Operations and protocol" → change stream).
//
// A subscription watches a prefix ("" for the whole namespace) on the
// socket that made it. The reply `{subscription_id, prefix, epoch,
// head_seq, backlog}` is followed, on the same socket, by:
//
// - with `since_seq`: one change frame per commit in (since_seq, head_seq]
//   that touched a visible path under the prefix (`backlog` of them),
//   oldest first;
// - or a `resync` frame when that backlog cannot be served: `epoch` is not
//   the current one, `since_seq` is below the history floor or past the
//   head, or the backlog is longer than MAX_BACKLOG_COMMITS.
//
// Either way the subscription is live from `head_seq`: every later commit
// produces a change frame (src/subscriptions/publish.ts). The backlog is
// built and the subscription recorded in the same synchronous turn, so no
// commit can land in between: backlog and live frames never overlap or
// leave a gap.
//
// Read-only tokens may subscribe. Frames only list paths inside the
// token's globs, as `list` does; a prefix outside them is not an error, it
// just never produces a frame.

import { parseEpochArg } from "../epoch";
import { normalizedPrefix } from "../ops/args";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, invalid, OpError } from "../protocol";
import type { NamespaceStore, PathFilter } from "../storage";
import { type ChangeFrame, changeFrameFor, loadChange, type ResyncFrame, type ResyncReason } from "./frames";
import type { Subscription, SubscriptionRegistry } from "./registry";

/** Most subscriptions one socket may hold. */
export const MAX_SUBSCRIPTIONS_PER_CONNECTION = 32;

/** Most commits replayed as a backlog; beyond that the client re-reads instead. */
export const MAX_BACKLOG_COMMITS = 1000;

export interface SubscribeResult {
  subscription_id: string;
  prefix: string;
  epoch: number;
  head_seq: number;
  /** How many change frames of the backlog follow this reply. */
  backlog: number;
}

export interface UnsubscribeResult {
  subscription_id: string;
  unsubscribed: true;
}

/** The reply, and the frames to send right after it on the same socket. */
export interface SubscribeOutcome {
  result: SubscribeResult;
  frames: (ChangeFrame | ResyncFrame)[];
}

/** Who is subscribing: the socket's connection and its caller. */
export interface Subscriber {
  connId: string;
  caller: AuthenticatedCaller;
}

export function subscribe(
  store: NamespaceStore,
  registry: SubscriptionRegistry,
  subscriber: Subscriber,
  args: Record<string, unknown>,
): SubscribeOutcome {
  const request = parseSubscribeArgs(args);
  if (registry.count(subscriber.connId) >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
    throw invalid(`a connection may hold at most ${MAX_SUBSCRIPTIONS_PER_CONNECTION} subscriptions`);
  }

  const subscription: Subscription = { id: crypto.randomUUID(), prefix: request.prefix };
  const epoch = store.epoch();
  const head = store.headSeq();
  const backlog = planBacklog(store, request, head);
  const frames: (ChangeFrame | ResyncFrame)[] = [];
  if (backlog.type === "resync") {
    frames.push({ op: "resync", subscription_id: subscription.id, reason: backlog.reason, epoch, head_seq: head });
  } else {
    const scope = PathScope.of(subscriber.caller);
    for (const seq of backlog.seqs) {
      const frame = backlogFrame(store, seq, subscription, scope);
      if (frame !== undefined) {
        frames.push(frame);
      }
    }
  }

  // Recorded last: nothing above may fail after the row exists.
  registry.add(subscriber.connId, subscriber.caller.paths, subscription);
  const changeCount = frames.filter((frame) => frame.op === "change").length;
  return {
    result: { subscription_id: subscription.id, prefix: request.prefix, epoch, head_seq: head, backlog: changeCount },
    frames,
  };
}

export function unsubscribe(
  registry: SubscriptionRegistry,
  connId: string,
  args: Record<string, unknown>,
): UnsubscribeResult {
  const id = args.subscription_id;
  if (typeof id !== "string") {
    throw invalid("unsubscribe needs `subscription_id`: the id `subscribe` returned");
  }
  if (!registry.remove(connId, id)) {
    throw new OpError({
      status: "not_found",
      message: "this connection has no such subscription",
      subscription_id: id,
    });
  }
  return { subscription_id: id, unsubscribed: true };
}

interface SubscribeRequest {
  prefix: string;
  sinceSeq: number | undefined;
  epoch: number | undefined;
}

function parseSubscribeArgs(args: Record<string, unknown>): SubscribeRequest {
  const { prefix, since_seq: sinceSeq, epoch } = args;
  if (typeof prefix !== "string") {
    throw invalid('subscribe needs `prefix`: a string ("" for the whole namespace)');
  }
  if (sinceSeq !== undefined && (typeof sinceSeq !== "number" || !Number.isSafeInteger(sinceSeq) || sinceSeq < 0)) {
    throw invalid("`since_seq` must be a non-negative integer");
  }
  return {
    prefix: normalizedPrefix(prefix),
    sinceSeq,
    epoch: parseEpochArg(epoch),
  };
}

type Backlog = { type: "resync"; reason: ResyncReason } | { type: "commits"; seqs: number[] };

/**
 * The commits to replay, oldest first, or why they cannot be: the client's
 * view is from another epoch, from history that is gone, from the future,
 * or too far behind to be worth replaying.
 */
function planBacklog(store: NamespaceStore, request: SubscribeRequest, head: number): Backlog {
  if (request.epoch !== undefined && request.epoch !== store.epoch()) {
    return { type: "resync", reason: "epoch_changed" };
  }
  const since = request.sinceSeq;
  if (since === undefined) {
    return { type: "commits", seqs: [] };
  }
  if (since > head) {
    return { type: "resync", reason: "ahead_of_head" };
  }
  if (since < store.historyFloorSeq()) {
    return { type: "resync", reason: "below_history_floor" };
  }
  // One more than the cap tells "too many" from "exactly the cap". The
  // count includes commits the token cannot see: erring towards a resync
  // only costs the client a re-read.
  const newestFirst = store.commitSeqs(filterOf(request.prefix), since + 1, head + 1, MAX_BACKLOG_COMMITS + 1);
  if (newestFirst.length > MAX_BACKLOG_COMMITS) {
    return { type: "resync", reason: "backlog_too_large" };
  }
  return { type: "commits", seqs: newestFirst.reverse() };
}

function filterOf(prefix: string): PathFilter {
  return prefix === "" ? { type: "all" } : { type: "prefix", prefix };
}

function backlogFrame(
  store: NamespaceStore,
  seq: number,
  subscription: Subscription,
  scope: PathScope,
): ChangeFrame | undefined {
  const change = loadChange(store, seq);
  return change === undefined ? undefined : changeFrameFor(change, [subscription], scope);
}

// Fan-out: after a commit lands, every socket with a matching subscription
// gets one change frame (spec "Performance" → one frame per commit), even
// when several of its subscriptions match; the frame names them all.
//
// Runs right after the commit's transaction, in the same synchronous turn
// as the reply to the committer, so frames go out in commit order and
// after any backlog a subscribe already sent.
//
// A socket's token may have expired since its last request; expiry is
// otherwise only checked when a frame arrives, so a listening socket is
// checked here and refused instead of being told about the commit.

import { attachmentOf } from "../connections";
import { PathScope } from "../path-scope";
import type { NamespaceStore } from "../storage";
import { changeFrameFor, loadChange } from "./frames";
import type { SubscriptionRegistry } from "./registry";

export interface PublishOutcome {
  /** Subscribed sockets whose token has expired: the caller refuses them. */
  expired: WebSocket[];
}

export function publishCommit(
  store: NamespaceStore,
  registry: SubscriptionRegistry,
  sockets: WebSocket[],
  seq: number,
  now: number,
): PublishOutcome {
  const outcome: PublishOutcome = { expired: [] };
  if (registry.isEmpty()) {
    return outcome;
  }
  const change = loadChange(store, seq);
  if (change === undefined) {
    return outcome;
  }
  for (const ws of sockets) {
    if (ws.readyState !== WebSocket.OPEN) {
      continue;
    }
    const attachment = attachmentOf(ws);
    const entry = attachment === undefined ? undefined : registry.forConnection(attachment.conn_id);
    if (attachment === undefined || entry === undefined) {
      continue;
    }
    if (attachment.expires_at !== null && attachment.expires_at <= now) {
      outcome.expired.push(ws);
      continue;
    }
    const frame = changeFrameFor(change, [...entry.subscriptions.values()], new PathScope(entry.paths));
    if (frame !== undefined) {
      sendQuietly(ws, JSON.stringify(frame));
    }
  }
  return outcome;
}

/**
 * Sends a frame, ignoring a socket that closed under us: one dead socket
 * must not keep the others from hearing about the commit. Its close
 * handler cleans its subscriptions up.
 */
function sendQuietly(ws: WebSocket, text: string): void {
  try {
    ws.send(text);
  } catch {
    // The socket is closing; nothing to deliver to.
  }
}

// Lease frames on the change stream: every socket with a subscription whose
// prefix holds the path, and whose token's globs cover it, gets
//
//   {"op": "lease", "subscriptions": [...], "path", "holder", "expires_at"}
//   {"op": "lease_released", "subscriptions": [...], "path"}
//
// when a lease is taken or renewed, and when it is released, expires or
// goes with its connection. Like change frames, they name the socket's
// matching subscriptions, so a client routes them the same way.

import { attachmentOf } from "../connections";
import { PathScope } from "../path-scope";
import { isUnder } from "../subscriptions/frames";
import type { SubscriptionRegistry } from "../subscriptions/registry";
import type { Lease } from "./store";

/** Something that happened to a lease, to tell subscribers about. */
export type LeaseEvent = { type: "taken"; lease: Lease } | { type: "released"; path: string };

export interface LeaseFrame {
  op: "lease";
  subscriptions: string[];
  path: string;
  holder: string;
  expires_at: number;
}

export interface LeaseReleasedFrame {
  op: "lease_released";
  subscriptions: string[];
  path: string;
}

/** Sends each event to the subscribed sockets that may see its path. */
export function publishLeaseEvents(
  registry: SubscriptionRegistry,
  sockets: WebSocket[],
  events: LeaseEvent[],
  now: number,
): void {
  if (events.length === 0 || registry.isEmpty()) {
    return;
  }
  for (const ws of sockets) {
    for (const frame of framesFor(registry, ws, events, now)) {
      sendQuietly(ws, JSON.stringify(frame));
    }
  }
}

/** The frames one socket gets; none when it is closing, unsubscribed or its token expired. */
function framesFor(
  registry: SubscriptionRegistry,
  ws: WebSocket,
  events: LeaseEvent[],
  now: number,
): (LeaseFrame | LeaseReleasedFrame)[] {
  if (ws.readyState !== WebSocket.OPEN) {
    return [];
  }
  const attachment = attachmentOf(ws);
  const entry = attachment === undefined ? undefined : registry.forConnection(attachment.conn_id);
  // An expired token hears nothing more; its next request is refused.
  if (attachment === undefined || entry === undefined || (attachment.expires_at !== null && attachment.expires_at <= now)) {
    return [];
  }
  const scope = new PathScope(entry.paths);
  const frames: (LeaseFrame | LeaseReleasedFrame)[] = [];
  for (const event of events) {
    const path = event.type === "taken" ? event.lease.path : event.path;
    const matching = [...entry.subscriptions.values()].filter((sub) => isUnder(path, sub.prefix));
    if (matching.length === 0 || !scope.allows(path)) {
      continue;
    }
    frames.push(frameOf(event, matching.map((sub) => sub.id)));
  }
  return frames;
}

function frameOf(event: LeaseEvent, subscriptions: string[]): LeaseFrame | LeaseReleasedFrame {
  if (event.type === "taken") {
    const { path, holder, expires_at } = event.lease;
    return { op: "lease", subscriptions, path, holder, expires_at };
  }
  return { op: "lease_released", subscriptions, path: event.path };
}

/** Sends a frame, ignoring a socket that closed under us (see subscriptions/publish.ts). */
function sendQuietly(ws: WebSocket, text: string): void {
  try {
    ws.send(text);
  } catch {
    // The socket is closing; nothing to deliver to.
  }
}

/** Release events for paths. */
export function released(paths: string[]): LeaseEvent[] {
  return paths.map((path) => ({ type: "released", path }));
}

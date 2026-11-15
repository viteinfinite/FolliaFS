// One subscription as the application sees it: a prefix and callbacks that
// outlive connections. Each connection gives it a new server-side id; this
// object remembers how far delivery got, so that after a reconnect it
// subscribes again with `since_seq` and the server replays exactly what was
// missed: no gap, no duplicate.

import type { Change, LeaseEvent, Resync, ResyncReason, SubscribeReply } from "./types.js";

export interface SubscribeOptions {
  /**
   * Replay the commits after this seq first (for instance the `head_seq`
   * of the read the application started from). Default: only new commits.
   */
  sinceSeq?: number;
  /** Called once per commit, in commit order. */
  onChange(change: Change): void;
  /**
   * Called when changes could not be replayed (history pruned, the
   * namespace restored, too long a backlog): re-read what you watch. The
   * subscription goes on from `resync.head_seq`.
   */
  onResync?(resync: Resync): void;
  /**
   * Called when a lease under the prefix is taken, renewed (`lease`) or
   * ends (`lease_released`). Leases are advisory; they are not replayed
   * after a reconnect: `client.leases(prefix)` lists the live ones.
   */
  onLease?(event: LeaseEvent): void;
}

export class ClientSubscription {
  /** The id on the current connection; null while (re)subscribing. */
  serverId: string | null = null;
  /** Every matching commit up to this seq was delivered (or predates the subscription). */
  private resumeFrom: number | undefined;
  /** The epoch of the first subscription; a different one is a resync, never silent. */
  private epoch: number | undefined;
  private pendingBacklog = 0;
  private backlogHead = 0;

  constructor(
    readonly prefix: string,
    private readonly options: SubscribeOptions,
  ) {
    this.resumeFrom = options.sinceSeq;
  }

  /** The last seq delivered (or the head it was known to be caught up to). */
  get lastSeq(): number | undefined {
    return this.resumeFrom;
  }

  /** The arguments of `subscribe` on a new connection. */
  request(): Record<string, unknown> {
    const args: Record<string, unknown> = { prefix: this.prefix };
    if (this.resumeFrom !== undefined) {
      args.since_seq = this.resumeFrom;
    }
    if (this.epoch !== undefined) {
      args.epoch = this.epoch;
    }
    return args;
  }

  /** The server accepted the subscription; its backlog (if any) follows. */
  subscribed(reply: SubscribeReply): void {
    this.serverId = reply.subscription_id;
    this.epoch ??= reply.epoch;
    this.pendingBacklog = reply.backlog;
    this.backlogHead = reply.head_seq;
    if (reply.backlog === 0) {
      this.advance(reply.head_seq);
    }
  }

  /** The connection is gone: wait for the next one. */
  disconnected(): void {
    this.serverId = null;
  }

  deliverChange(change: Change): void {
    if (this.resumeFrom !== undefined && change.seq <= this.resumeFrom) {
      return; // Already delivered: the server never repeats one, this only guards.
    }
    this.advance(change.seq);
    if (this.pendingBacklog > 0) {
      this.pendingBacklog -= 1;
      if (this.pendingBacklog === 0) {
        this.advance(this.backlogHead);
      }
    }
    callSafely(() => this.options.onChange(change));
  }

  deliverLease(event: LeaseEvent): void {
    callSafely(() => this.options.onLease?.(event));
  }

  deliverResync(frame: { reason: ResyncReason; epoch: number; head_seq: number }): void {
    // Continue from the head, in the current epoch.
    this.resumeFrom = frame.head_seq;
    this.epoch = frame.epoch;
    this.pendingBacklog = 0;
    const resync: Resync = { reason: frame.reason, epoch: frame.epoch, head_seq: frame.head_seq };
    callSafely(() => this.options.onResync?.(resync));
  }

  private advance(seq: number): void {
    this.resumeFrom = this.resumeFrom === undefined ? seq : Math.max(this.resumeFrom, seq);
  }
}

/**
 * Runs an application callback. A callback that throws must not break
 * delivery to the others; its error is rethrown on its own, outside the
 * client's bookkeeping.
 */
function callSafely(callback: () => void): void {
  try {
    callback();
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}

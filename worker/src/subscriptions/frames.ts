// The frames of the change stream: `change` (one per commit per socket)
// and `resync` (the client must read again).
//
// A change frame says what changed, never the content: clients read the
// files they care about (with `if_hash` or `since_version` to keep it
// cheap), so frames stay small whatever the size of the files.
//
// A frame lists only the files under one of the socket's matching
// subscriptions AND inside its token's path globs; when nothing is left,
// no frame is sent, so a token never learns that something changed outside
// its globs.

import type { PathScope } from "../path-scope";
import type { ChangedFile, NamespaceStore } from "../storage";
import type { Subscription } from "./registry";

/** Most files listed in one frame; beyond that the frame says `files_truncated`. */
export const MAX_FRAME_FILES = 500;

/** One commit, as the stream describes it. */
export interface Change {
  seq: number;
  epoch: number;
  author: string;
  kind: string;
  message: string;
  created_at: number;
  reverts_seq: number | null;
  live_session?: true;
  co_authors?: string[];
  /** Every file the commit changed, in path order. */
  files: ChangedFile[];
}

export interface ChangeFrame {
  op: "change";
  /** The ids of this socket's subscriptions the commit matched. */
  subscriptions: string[];
  seq: number;
  epoch: number;
  author: string;
  kind: string;
  message: string;
  created_at: number;
  reverts_seq: number | null;
  /** Present on the save of a live co-editing session. */
  live_session?: true;
  /** Present on a session save several tokens contributed to: the identities after `author`. */
  co_authors?: string[];
  files: ChangedFile[];
  /** Present when more than MAX_FRAME_FILES files matched: list the prefix to see them all. */
  files_truncated?: true;
}

/** Why a subscription cannot be continued from where the client asked. */
export type ResyncReason = "epoch_changed" | "below_history_floor" | "ahead_of_head" | "backlog_too_large";

/**
 * The client must re-read what it watches: its `since_seq` cannot be
 * served. The subscription stays live from `head_seq`.
 */
export interface ResyncFrame {
  op: "resync";
  subscription_id: string;
  reason: ResyncReason;
  epoch: number;
  head_seq: number;
}

/** Commit `seq` with the files it changed; undefined when it does not exist. */
export function loadChange(store: NamespaceStore, seq: number): Change | undefined {
  const commit = store.getCommit(seq);
  if (commit === undefined) {
    return undefined;
  }
  return { ...commit, epoch: store.epoch(), files: store.changedFiles(seq) };
}

/**
 * The frame one socket gets for a change, given its subscriptions and its
 * token's scope; undefined when none of the changed files is both under a
 * subscription's prefix and visible to the token.
 */
export function changeFrameFor(change: Change, subscriptions: Subscription[], scope: PathScope): ChangeFrame | undefined {
  const watched = change.files.filter((file) => subscriptions.some((sub) => isUnder(file.path, sub.prefix)));
  const visible = scope.filter(watched);
  if (visible.length === 0) {
    return undefined;
  }
  const matched = subscriptions.filter((sub) => visible.some((file) => isUnder(file.path, sub.prefix)));
  const frame: ChangeFrame = {
    op: "change",
    subscriptions: matched.map((sub) => sub.id),
    seq: change.seq,
    epoch: change.epoch,
    author: change.author,
    kind: change.kind,
    message: change.message,
    created_at: change.created_at,
    reverts_seq: change.reverts_seq,
    files: visible.slice(0, MAX_FRAME_FILES),
  };
  if (change.live_session === true) {
    frame.live_session = true;
  }
  if (change.co_authors !== undefined) {
    frame.co_authors = change.co_authors;
  }
  if (visible.length > MAX_FRAME_FILES) {
    frame.files_truncated = true;
  }
  return frame;
}

/** True when `path` is under a normalized prefix ("" is the root, others end in "/"). */
export function isUnder(path: string, prefix: string): boolean {
  return path.startsWith(prefix);
}

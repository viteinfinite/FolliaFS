// The protocol's requests and results, mirroring the server's JSON
// (worker/src/ops/*.ts and worker/src/subscriptions/). Field names are the
// wire names (snake_case), so results can be passed on as they are.

/** The server's first frame on a connection. */
export interface Hello {
  epoch: number;
  head_seq: number;
}

/** A path to read, with optional conditions. */
export type ReadPath = string | { path: string; if_hash?: string; since_version?: number };

export interface ReadOptions {
  /** Epoch of the snapshot or file versions the caller is reading. */
  epoch?: number;
  /** Read every file as of this commit (a snapshot). */
  at_seq?: number;
}

/** Who holds the lease on a file, and until when (ms since the Unix epoch). */
export interface LeaseHolder {
  holder: string;
  expires_at: number;
}

export type ReadFile = (
  | { path: string; version: number; content_hash: string; content: string }
  /** `version` is the tombstone's version when the path was deleted. */
  | { path: string; status: "not_found"; version?: number }
  | { path: string; status: "not_modified"; version: number; content_hash: string }
  /** The change from `base_version` to `version`, as a unified diff. */
  | { path: string; version: number; content_hash: string; base_version: number; diff: string }
) & {
  /** On a current read: someone is editing this path (an advisory lease). */
  lease?: LeaseHolder;
};

export interface ReadResult {
  files: ReadFile[];
  epoch: number;
  /** The head when the files were read: subscribe with `sinceSeq: head_seq` to miss nothing after. */
  head_seq: number;
  at_seq?: number;
}

export interface ListEntry {
  path: string;
  version: number;
  size: number;
  content_hash: string;
}

export interface ListResult {
  prefix: string;
  entries: ListEntry[];
  membership_seq: number;
  content_seq: number;
  head_seq: number;
  epoch: number;
}

export type BatchRequest = ({ op: "read"; paths: ReadPath[] } & ReadOptions) | { op: "list"; prefix: string };

export interface BatchResult {
  results: ({ result: ReadResult | ListResult } | { error: { status: string; [key: string]: unknown } })[];
}

/** One operation of a commit (see the protocol docs for every field). */
export type CommitOp = { op: string; path?: string; [key: string]: unknown };

export interface CommitRequest {
  ops: CommitOp[];
  /** Files the commit relied on reading, with the versions read. */
  reads?: { path: string; version: number }[];
  /** Folders the commit relied on listing. */
  folders?: { prefix: string; membership_seq?: number; content_seq?: number }[];
  message?: string;
  /** Generated when absent; reuse the same key only to retry the same commit. */
  idempotency_key?: string;
  /**
   * The epoch the commit's base versions were read in. When the namespace
   * has moved to another epoch since (a restore), the commit fails with
   * `epoch_changed` instead of being checked against versions of the new one.
   */
  epoch?: number;
}

/** Undo one commit with a new commit (`revert`). */
export interface RevertRequest {
  seq: number;
  /** Only undo these paths of the commit (default: all it changed). */
  paths?: string[];
  message?: string;
  /** Generated when absent; reuse the same key only to retry the same revert. */
  idempotency_key?: string;
  /** As for a commit: fail with `epoch_changed` if the namespace moved to another epoch. */
  epoch?: number;
}

export interface CommittedFile {
  path: string;
  version: number;
  deleted: boolean;
  content_hash: string | null;
}

/** An `edit` with `rebase: true` applied over the caller's own commits. */
export interface Rebased {
  path: string;
  from_version: number;
  to_version: number;
  /** The seqs rebased over, oldest first. */
  over: number[];
}

export interface CommitResult {
  seq: number;
  epoch: number;
  files: CommittedFile[];
  reverts_seq?: number;
  /** Edits that were rebased: whoever made them has not seen those files' new content. */
  rebased?: Rebased[];
  /**
   * Edits merged into a live co-editing session over the humans' saves
   * since the version expected: as for `rebased`, whoever made them has not
   * seen those files' new content.
   */
  live_merged?: Rebased[];
  /** Present when this is the stored result of an earlier attempt with the same key. */
  replayed?: true;
}

export interface LogRequest {
  epoch?: number;
  path?: string;
  prefix?: string;
  before_seq?: number;
  limit?: number;
}

export interface LogCommit {
  seq: number;
  author: string;
  kind: string;
  message: string;
  created_at: number;
  reverts_seq: number | null;
  files: { path: string; version: number; deleted: boolean }[];
  files_truncated?: true;
}

export interface LogResult {
  commits: LogCommit[];
  next_before_seq: number | null;
  history_floor_seq: number;
  head_seq: number;
  epoch: number;
}

/** A file changed by a commit. No content: read it if you need it. */
export interface ChangedFile {
  path: string;
  version: number;
  deleted: boolean;
  /** Null for a tombstone. */
  content_hash: string | null;
}

/** One commit on the change stream, limited to the files the subscription may see. */
export interface Change {
  op: "change";
  /** Server-side subscription ids; they change on every reconnect. */
  subscriptions: string[];
  seq: number;
  epoch: number;
  author: string;
  kind: string;
  message: string;
  created_at: number;
  reverts_seq: number | null;
  files: ChangedFile[];
  /** More files matched than are listed: list the prefix to see them all. */
  files_truncated?: true;
}

/** Why a subscription could not continue from where it was. */
export type ResyncReason = "epoch_changed" | "below_history_floor" | "ahead_of_head" | "backlog_too_large";

/** The subscription could not be continued without a gap: re-read what you watch. */
export interface Resync {
  reason: ResyncReason;
  epoch: number;
  /** The subscription goes on from this seq. */
  head_seq: number;
}

/** A lease taken or renewed under a subscription's prefix. */
export interface LeaseFrame {
  op: "lease";
  subscriptions: string[];
  path: string;
  holder: string;
  expires_at: number;
}

/** A lease released, expired or gone with its connection. */
export interface LeaseReleasedFrame {
  op: "lease_released";
  subscriptions: string[];
  path: string;
}

export type LeaseEvent = LeaseFrame | LeaseReleasedFrame;

export interface LeaseOptions {
  /** Seconds until it expires unless renewed (default 300, at most 3600). */
  ttl_seconds?: number;
  /** Release it when this connection closes. */
  bind_to_connection?: boolean;
}

/** `granted: false` means someone else holds it: `holder` and `expires_at` are theirs. */
export type LeaseResult =
  | { granted: true; path: string; holder: string; expires_at: number; bound: boolean }
  | { granted: false; path: string; holder: string; expires_at: number };

export interface ReleaseResult {
  path: string;
  released: boolean;
}

export interface LeasesResult {
  prefix: string;
  leases: { path: string; holder: string; expires_at: number }[];
}

/** The server's reply to `subscribe`. */
export interface SubscribeReply {
  subscription_id: string;
  prefix: string;
  epoch: number;
  head_seq: number;
  /** How many backlog change frames follow the reply. */
  backlog: number;
}

// -- live co-editing (spec "Live co-editing (Yjs)") ---------------------------

/** A live session to join: its document is a Yjs v1 update, base64. */
export interface LiveSession {
  session_id: string;
  /** The file version the session was seeded from (or last saved as). */
  base_version: number;
  state: string;
}

/** The reply to `liveOpen`. */
export interface LiveOpenResult {
  path: string;
  /** False when the file never goes live (`.follia/`, or a JSON Schema covers it): stay in plain mode. */
  live: boolean;
  /** Sockets editing the file, this one included. */
  editors: number;
  /** The session to join; null while this is the only editor. */
  session: LiveSession | null;
}

export interface LiveCloseResult {
  path: string;
  closed: boolean;
}

export interface LiveUpdateResult {
  path: string;
  session_id: string;
}

/** A session started on a file this connection edits. */
export interface LiveStartFrame extends LiveSession {
  op: "live_start";
  path: string;
}

/** Another editor's update, as the server received it, or an outside write's, made by the server. */
export interface LiveUpdateFrame {
  op: "live_update";
  path: string;
  session_id: string;
  update: string;
}

/**
 * The session's text was saved as a new file version, or an outside write
 * (whose update came just before, as a `live_update`) became its new saved
 * version; `author` is then that writer.
 */
export interface LiveSavedFrame {
  op: "live_saved";
  path: string;
  session_id: string;
  seq: number;
  version: number;
  content_hash: string;
  author: string;
  co_authors: string[];
}

/** A save was refused; the session keeps its text and tries again. */
export interface LiveSaveFailedFrame {
  op: "live_save_failed";
  path: string;
  session_id: string;
  error: { status: string; message?: string; [key: string]: unknown };
}

/**
 * The session ended: back to plain mode on `version` (its last save). For
 * "deleted", "moved" and "reverted", the commit that did it is announced
 * right after this frame.
 */
export interface LiveEndFrame {
  op: "live_end";
  path: string;
  session_id: string;
  reason: "alone" | "deleted" | "moved" | "reverted" | "outside_write";
  version: number;
  content_hash: string | null;
}

export type LiveFrame = LiveStartFrame | LiveUpdateFrame | LiveSavedFrame | LiveSaveFailedFrame | LiveEndFrame;

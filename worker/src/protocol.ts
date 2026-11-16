// Types shared by the WebSocket protocol, the Worker's auth and the
// namespace operations (spec "Operations and protocol").

import type { FolderChange, PathCommit } from "./storage";
import type { FolliaError, Kind } from "./types";

export type Access = "read" | "write";

/**
 * Who is on the other end of a connection, resolved from a token: a static
 * token by the Worker, an issued token by the namespace (src/tokens/).
 */
export interface AuthenticatedCaller {
  identity: string;
  kind: Kind;
  admin: boolean;
  access: Access;
  /** Normalized path globs the token covers; `["**"]` for every path. */
  paths: string[];
  /** The issued token's id; null for a static token. */
  tokenId: string | null;
  /** When the token expires (ms since the Unix epoch); null for a static token. */
  expiresAt: number | null;
}

/** Every path: the scope of static tokens and the default of issued ones. */
export const ALL_PATHS = ["**"];

type FileConflict = Extract<FolliaError, { status: "conflict"; scope: "file" }>;
type FolderConflict = Extract<FolliaError, { status: "conflict"; scope: "folder" }>;

/**
 * A file conflict with what the caller needs to adapt (contract point 6):
 * the diff since the expected version, or the full current content when
 * that version is not in history, and the commits that changed the file.
 */
export type EnrichedFileConflict = FileConflict & {
  current_version: number | null;
  current_hash: string | null;
  diff: string | null;
  /** Present only when `diff` is null; null when the file is now a tombstone. */
  content?: string | null;
  /** Oldest first. */
  commits: PathCommit[];
  commits_truncated?: true;
};

/** A folder conflict with the rows that changed under the prefix. */
export type EnrichedFolderConflict = FolderConflict & {
  changes: FolderChange[];
  truncated?: true;
};

/** An unexpected failure on the server; details are logged, never sent. */
export interface InternalError {
  status: "internal";
  message: string;
}

/**
 * The request was made against an epoch the namespace has left (contract
 * point 11): the namespace was restored, so the client must read again.
 */
export interface EpochChanged {
  status: "epoch_changed";
  /** The namespace's current epoch. */
  epoch: number;
}

/**
 * A snapshot read (`at_seq`) asked for history that no longer exists: below
 * the history floor, or from an older epoch (contract point 8).
 */
export interface SnapshotExpired {
  status: "snapshot_expired";
  message: string;
  epoch: number;
  history_floor_seq: number;
}

/** An audit op named a commit seq that does not exist (yet). */
export interface CommitNotFound {
  status: "not_found";
  message: string;
  seq: number;
}

/** `token_revoke` named a token that does not exist. */
export interface TokenNotFound {
  status: "not_found";
  message: string;
  token_id: string;
}

/** `unsubscribe` named a subscription this connection does not hold. */
export interface SubscriptionNotFound {
  status: "not_found";
  message: string;
  subscription_id: string;
}

/**
 * An outside write to a file being co-edited live, refused because the
 * session's latest text could not be saved first (src/live/sessions.ts).
 */
export interface LiveSessionConflict {
  status: "conflict";
  scope: "live_session";
  path: string;
  message: string;
}

/**
 * A live update named a session that is not the file's current one (it
 * ended, the object restarted, the epoch changed), or came from a socket
 * that is not editing the file: the editor must reload from the current
 * version, never replay its old updates into another session.
 */
export interface StaleSession {
  status: "stale_session";
  message: string;
  path: string;
  /** The file's current session, or null when it has none. */
  session_id: string | null;
}

/** The `error` of a response: a core error, possibly enriched, or a protocol-level error. */
export type ErrorBody =
  | FolliaError
  | EnrichedFileConflict
  | EnrichedFolderConflict
  | EpochChanged
  | SnapshotExpired
  | CommitNotFound
  | TokenNotFound
  | SubscriptionNotFound
  | LiveSessionConflict
  | StaleSession
  | InternalError;

/**
 * An operation failed with a structured error. Thrown by the operations and
 * turned into `{ id, error }` by the message handler.
 */
export class OpError extends Error {
  constructor(readonly error: ErrorBody) {
    super(error.status);
    this.name = "OpError";
  }
}

/** Shorthand for an `invalid` error. */
export function invalid(message: string): OpError {
  return new OpError({ status: "invalid", message, details: [] });
}

/** Shorthand for a `too_large` error. */
export function tooLarge(message: string): OpError {
  return new OpError({ status: "too_large", message });
}

/** Shorthand for a `forbidden` error. */
export function forbidden(message: string): OpError {
  return new OpError({ status: "forbidden", message });
}

/** True for a plain JSON object (not null, not an array). */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

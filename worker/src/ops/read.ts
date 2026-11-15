// `read { paths, at_seq? }`: the content and version of each path.
//
// Each item of `paths` is a path, or `{ path, if_hash?, since_version? }`:
// - `if_hash`: when the current content has that hash, the file comes back
//   `not_modified`, without content (spec "Performance" → conditional reads);
// - `since_version`: when the file changed since that version and the diff
//   is under 40% of the current content, the file comes back as a diff
//   (spec "Performance" → delta reads); unchanged files are `not_modified`.
//
// With `at_seq`, every file is read as of that commit (contract point 8): a
// snapshot, which never falls back to current content. The epoch check for
// snapshots is done before the request gets here (src/epoch.ts).
//
// Every path must be inside the caller's globs; otherwise the whole read is
// `forbidden` (src/path-scope.ts).
//
// A current read shows the live lease on each path, if any (`lease:
// {holder, expires_at}`, src/leases/), so an agent sees that someone is
// editing the file before it starts. Snapshot reads show none: they are
// history.

import { unifiedDiff } from "../core";
import { snapshotExpired } from "../epoch";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, invalid, isObject } from "../protocol";
import type { NamespaceStore } from "../storage";
import { normalizedPath, parseAtSeq } from "./args";

/** Most paths one `read` may ask for. */
export const MAX_READ_PATHS = 100;

/** A delta is sent only when it is shorter than this share of the current content. */
export const MAX_DELTA_RATIO = 0.4;

/** Who holds the lease on a file, and until when. */
export interface LeaseInfo {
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
  /** Present on a current read when the path is leased. */
  lease?: LeaseInfo;
};

export interface ReadResult {
  files: ReadFile[];
  epoch: number;
  /**
   * The namespace's head seq when the files were read: a client that reads,
   * then subscribes with `since_seq: head_seq`, misses no change.
   */
  head_seq: number;
  /** Present for a snapshot read. */
  at_seq?: number;
}

/** One requested path with its conditions. */
interface PathRequest {
  path: string;
  if_hash?: string;
  since_version?: number;
}

export function read(store: NamespaceStore, caller: AuthenticatedCaller, args: Record<string, unknown>): ReadResult {
  const requests = parsePaths(args.paths);
  const scope = PathScope.of(caller);
  for (const request of requests) {
    scope.require(request.path);
  }
  const epoch = store.epoch();
  const headSeq = store.headSeq();
  if (args.at_seq === undefined) {
    const now = Date.now();
    const files = requests.map((request) => withLease(store, readCurrent(store, request), now));
    return { files, epoch, head_seq: headSeq };
  }

  const atSeq = parseAtSeq(store, args.at_seq);
  if (requests.some((request) => request.if_hash !== undefined || request.since_version !== undefined)) {
    throw invalid("`if_hash` and `since_version` cannot be combined with `at_seq`");
  }
  if (atSeq < store.historyFloorSeq()) {
    throw snapshotExpired(store, `at_seq ${atSeq} is below the history floor`);
  }
  return {
    files: requests.map((request) => readAtSeq(store, request.path, atSeq)),
    epoch,
    head_seq: headSeq,
    at_seq: atSeq,
  };
}

/** Adds the live lease on the file's path, if any. */
function withLease(store: NamespaceStore, file: ReadFile, now: number): ReadFile {
  const lease = store.liveLease(file.path, now);
  if (lease === undefined) {
    return file;
  }
  return { ...file, lease: { holder: lease.holder, expires_at: lease.expires_at } };
}

function readCurrent(store: NamespaceStore, request: PathRequest): ReadFile {
  const { path } = request;
  const row = store.getFile(path);
  if (row === undefined) {
    return { path, status: "not_found" };
  }
  if (row.deleted) {
    return { path, status: "not_found", version: row.version };
  }
  const { version, content_hash } = row;
  if (request.if_hash === content_hash || request.since_version === version) {
    return { path, status: "not_modified", version, content_hash };
  }
  const content = store.content(content_hash);
  if (request.since_version !== undefined) {
    const diff = deltaSince(store, path, request.since_version, version, content);
    if (diff !== undefined) {
      return { path, version, content_hash, base_version: request.since_version, diff };
    }
  }
  return { path, version, content_hash, content };
}

/**
 * The diff from `sinceVersion` to the current content, or undefined when
 * that version is not in history (or was a tombstone) or the diff is not
 * shorter than MAX_DELTA_RATIO of the content.
 */
function deltaSince(
  store: NamespaceStore,
  path: string,
  sinceVersion: number,
  version: number,
  content: string,
): string | undefined {
  const baseHash = store.versionHash(path, sinceVersion);
  if (typeof baseHash !== "string") {
    return undefined;
  }
  const diff = unifiedDiff(store.content(baseHash), content, `${path}@v${sinceVersion}`, `${path}@v${version}`);
  return utf8Length(diff) < MAX_DELTA_RATIO * utf8Length(content) ? diff : undefined;
}

function readAtSeq(store: NamespaceStore, path: string, atSeq: number): ReadFile {
  const row = store.versionAtSeq(path, atSeq);
  if (row === undefined) {
    return { path, status: "not_found" };
  }
  if (row.content_hash === null) {
    return { path, status: "not_found", version: row.version };
  }
  return { path, version: row.version, content_hash: row.content_hash, content: store.content(row.content_hash) };
}

/** Checks and normalizes the requested paths; any invalid item fails the whole request. */
function parsePaths(raw: unknown): PathRequest[] {
  if (!Array.isArray(raw)) {
    throw invalid("read needs `paths`: an array of paths or {path, if_hash?, since_version?} objects");
  }
  if (raw.length > MAX_READ_PATHS) {
    throw invalid(`read accepts at most ${MAX_READ_PATHS} paths`);
  }
  return raw.map(parsePathRequest);
}

function parsePathRequest(item: unknown): PathRequest {
  if (typeof item === "string") {
    return { path: normalizedPath(item) };
  }
  if (!isObject(item) || typeof item.path !== "string") {
    throw invalid("each item of `paths` is a path or {path, if_hash?, since_version?}");
  }
  const request: PathRequest = { path: normalizedPath(item.path) };
  if (item.if_hash !== undefined) {
    if (typeof item.if_hash !== "string") {
      throw invalid("`if_hash` must be a string");
    }
    request.if_hash = item.if_hash;
  }
  if (item.since_version !== undefined) {
    const since = item.since_version;
    if (typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) {
      throw invalid("`since_version` must be a non-negative integer");
    }
    request.since_version = since;
  }
  return request;
}

const encoder = new TextEncoder();

function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

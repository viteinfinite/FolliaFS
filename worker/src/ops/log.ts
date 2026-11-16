// `log { path?, prefix?, before_seq?, limit? }`: the audit log, newest
// first (spec "Operations and protocol" → `log` / `blame` / `revert`).
//
// Each commit comes with the files it changed. With `path` or `prefix`,
// only commits that changed a matching path are listed, each with only its
// matching files. Commits below the history floor may have lost their
// history (spec "Limits"), so they are never listed; the result carries
// `history_floor_seq` so a caller can tell "no older commits" from "older
// commits are no longer kept".
//
// Paging: pass `next_before_seq` back as `before_seq`. It is null when the
// page is not full, so the last page is known without an extra request.
//
// A token sees only its globs: `path` outside them is `forbidden`; other
// commits are listed only when they changed a path the token can see, with
// only those paths (src/path-scope.ts).

import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, invalid } from "../protocol";
import type { CommitFile, NamespaceStore, PathFilter } from "../storage";
import { integerArg, normalizedPath, normalizedPrefix } from "./args";

export const DEFAULT_LOG_LIMIT = 50;
export const MAX_LOG_LIMIT = 500;

/**
 * Most files listed per commit: a directory move can change thousands of
 * paths in one commit, and a page of 500 such commits must stay small.
 */
export const MAX_LOG_FILES_PER_COMMIT = 100;

export interface LogCommit {
  seq: number;
  author: string;
  /** The caller's kind: "agent", "human" or "system". */
  kind: string;
  message: string;
  created_at: number;
  /** The seq this commit reverted; null unless it was made by `revert`. */
  reverts_seq: number | null;
  /** Present on the save of a live co-editing session (always kind `human`). */
  live_session?: true;
  /** Present on a session save several tokens contributed to: the identities after `author`. */
  co_authors?: string[];
  /** The files this commit changed (matching the filter), in path order. */
  files: CommitFile[];
  /** Present when the commit changed more than MAX_LOG_FILES_PER_COMMIT matching files. */
  files_truncated?: true;
}

export interface LogResult {
  commits: LogCommit[];
  /** The `before_seq` of the next page; null when this page is the last. */
  next_before_seq: number | null;
  /** Commits below this seq are not listed. */
  history_floor_seq: number;
  head_seq: number;
  epoch: number;
  /** The filter, normalized, when one was given. */
  path?: string;
  prefix?: string;
}

/** How many commit seqs a scoped log reads per round while looking for visible ones. */
const SCAN_CHUNK = 200;

/** SQLite's "no limit". */
const NO_LIMIT = -1;

/** A page of commits, newest first, with the files to show for each. */
type Page = { seq: number; files: CommitFile[] }[];

export function log(store: NamespaceStore, caller: AuthenticatedCaller, args: Record<string, unknown>): LogResult {
  const filter = parseFilter(args);
  const head = store.headSeq();
  const beforeSeq = integerArg("before_seq", args.before_seq, 1, Number.MAX_SAFE_INTEGER, head + 1);
  const limit = integerArg("limit", args.limit, 1, MAX_LOG_LIMIT, DEFAULT_LOG_LIMIT);
  const floor = store.historyFloorSeq();

  const scope = PathScope.of(caller);
  if (filter.type === "path") {
    scope.require(filter.path);
  }
  const query = { filter, floor, beforeSeq, limit };
  const page = scopeCovers(scope, filter) ? fullPage(store, query) : visiblePage(store, scope, query);
  const commits = page.map(({ seq, files }) => describeCommit(store, seq, files));
  const result: LogResult = {
    commits,
    next_before_seq: page.length === limit ? page[page.length - 1].seq : null,
    history_floor_seq: floor,
    head_seq: head,
    epoch: store.epoch(),
  };
  if (filter.type === "path") {
    result.path = filter.path;
  } else if (filter.type === "prefix") {
    result.prefix = filter.prefix;
  }
  return result;
}

interface PageQuery {
  filter: PathFilter;
  floor: number;
  beforeSeq: number;
  limit: number;
}

/** True when every path the filter can match is inside the scope. */
function scopeCovers(scope: PathScope, filter: PathFilter): boolean {
  switch (filter.type) {
    case "all":
      return scope.coversPrefix("");
    case "prefix":
      return scope.coversPrefix(filter.prefix);
    case "path":
      return true; // already required
  }
}

/** The newest commits matching the filter, each with up to one file more than is shown. */
function fullPage(store: NamespaceStore, query: PageQuery): Page {
  const seqs = store.commitSeqs(query.filter, query.floor, query.beforeSeq, query.limit);
  return seqs.map((seq) => ({ seq, files: store.filesOfCommit(seq, query.filter, MAX_LOG_FILES_PER_COMMIT + 1) }));
}

/**
 * The newest commits that changed a path the scope covers, each with only
 * those paths. Reads matching commits in chunks until the page is full or
 * history runs out; fine at Phase 1 sizes, like the prefix filter.
 */
function visiblePage(store: NamespaceStore, scope: PathScope, query: PageQuery): Page {
  const page: Page = [];
  let before = query.beforeSeq;
  while (page.length < query.limit) {
    const seqs = store.commitSeqs(query.filter, query.floor, before, SCAN_CHUNK);
    for (const seq of seqs) {
      const files = scope.filter(store.filesOfCommit(seq, query.filter, NO_LIMIT));
      if (files.length > 0) {
        page.push({ seq, files });
      }
      if (page.length === query.limit) {
        break;
      }
    }
    if (seqs.length < SCAN_CHUNK) {
      break;
    }
    before = seqs[seqs.length - 1];
  }
  return page;
}

/** A commit with its files, capped at MAX_LOG_FILES_PER_COMMIT. */
function describeCommit(store: NamespaceStore, seq: number, files: CommitFile[]): LogCommit {
  const info = store.getCommit(seq);
  if (info === undefined) {
    // file_versions rows always come with their commit row.
    throw new Error("a listed commit seq has no commits row");
  }
  const commit: LogCommit = { ...info, files: files.slice(0, MAX_LOG_FILES_PER_COMMIT) };
  if (files.length > MAX_LOG_FILES_PER_COMMIT) {
    commit.files_truncated = true;
  }
  return commit;
}

/** `path` and `prefix` are exclusive; neither means the whole namespace. */
function parseFilter(args: Record<string, unknown>): PathFilter {
  const { path, prefix } = args;
  if (path !== undefined && prefix !== undefined) {
    throw invalid("log takes `path` or `prefix`, not both");
  }
  if (path !== undefined) {
    if (typeof path !== "string") {
      throw invalid("`path` must be a string");
    }
    return { type: "path", path: normalizedPath(path) };
  }
  if (prefix !== undefined) {
    if (typeof prefix !== "string") {
      throw invalid("`prefix` must be a string");
    }
    const normalized = normalizedPrefix(prefix);
    // The root prefix covers every path: no filter at all.
    return normalized === "" ? { type: "all" } : { type: "prefix", prefix: normalized };
  }
  return { type: "all" };
}

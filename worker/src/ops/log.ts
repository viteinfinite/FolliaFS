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

import { invalid } from "../protocol";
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

export function log(store: NamespaceStore, args: Record<string, unknown>): LogResult {
  const filter = parseFilter(args);
  const head = store.headSeq();
  const beforeSeq = integerArg("before_seq", args.before_seq, 1, Number.MAX_SAFE_INTEGER, head + 1);
  const limit = integerArg("limit", args.limit, 1, MAX_LOG_LIMIT, DEFAULT_LOG_LIMIT);
  const floor = store.historyFloorSeq();

  const seqs = store.commitSeqs(filter, floor, beforeSeq, limit);
  const commits = seqs.map((seq) => describeCommit(store, seq, filter));
  const result: LogResult = {
    commits,
    next_before_seq: seqs.length === limit ? seqs[seqs.length - 1] : null,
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

function describeCommit(store: NamespaceStore, seq: number, filter: PathFilter): LogCommit {
  const info = store.getCommit(seq);
  if (info === undefined) {
    // file_versions rows always come with their commit row.
    throw new Error("a listed commit seq has no commits row");
  }
  const files = store.filesOfCommit(seq, filter, MAX_LOG_FILES_PER_COMMIT + 1);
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

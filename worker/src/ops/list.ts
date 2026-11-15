// `list { prefix }`: live files under a prefix, plus the prefix's folder
// sequences for read-set preconditions (contract point 3).
//
// Only paths inside the caller's globs are listed, and the folder sequences
// are computed over those paths only, exactly as follia-core computes a
// folder precondition for that caller: a token never learns that something
// changed outside its globs, and its own preconditions stay consistent.

import { normalizePrefix } from "../core";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, invalid, OpError } from "../protocol";
import type { FileRow, ListEntry, NamespaceStore } from "../storage";

export interface ListResult {
  prefix: string;
  /** Live files only, in path order. */
  entries: ListEntry[];
  /** Over all rows under the prefix the caller can see, tombstones included. */
  membership_seq: number;
  content_seq: number;
  head_seq: number;
  epoch: number;
}

interface FolderSeqs {
  membership_seq: number;
  content_seq: number;
}

export function list(store: NamespaceStore, caller: AuthenticatedCaller, args: Record<string, unknown>): ListResult {
  if (typeof args.prefix !== "string") {
    throw invalid('list needs `prefix`: a string ("" for the root)');
  }
  const normalized = normalizePrefix(args.prefix);
  if ("err" in normalized) {
    throw new OpError(normalized.err);
  }
  const prefix = normalized.ok;
  const scope = PathScope.of(caller);
  const seqs = scope.coversPrefix(prefix) ? store.prefixSeqs(prefix) : visibleSeqs(scope.filter(store.filesUnder(prefix)));
  return {
    prefix,
    entries: scope.filter(store.listEntries(prefix)),
    membership_seq: seqs.membership_seq,
    content_seq: seqs.content_seq,
    head_seq: store.headSeq(),
    epoch: store.epoch(),
  };
}

/**
 * Folder sequences over some rows, with follia-core's semantics (see
 * `NamespaceStore.prefixSeqs`): a tombstone counts at its commit, a live
 * file at the seq it became live (membership) or last changed (content).
 */
function visibleSeqs(rows: FileRow[]): FolderSeqs {
  let membership = 0;
  let content = 0;
  for (const row of rows) {
    membership = Math.max(membership, row.deleted ? row.commit_seq : row.created_seq);
    content = Math.max(content, row.commit_seq);
  }
  return { membership_seq: membership, content_seq: content };
}

// `list { prefix }`: live files under a prefix, plus the prefix's folder
// sequences for read-set preconditions (contract point 3).

import { normalizePrefix } from "../core";
import { invalid, OpError } from "../protocol";
import type { ListEntry, NamespaceStore } from "../storage";

export interface ListResult {
  prefix: string;
  /** Live files only, in path order. */
  entries: ListEntry[];
  /** Over all rows under the prefix, tombstones included. */
  membership_seq: number;
  content_seq: number;
  head_seq: number;
  epoch: number;
}

export function list(store: NamespaceStore, args: Record<string, unknown>): ListResult {
  if (typeof args.prefix !== "string") {
    throw invalid('list needs `prefix`: a string ("" for the root)');
  }
  const normalized = normalizePrefix(args.prefix);
  if ("err" in normalized) {
    throw new OpError(normalized.err);
  }
  const prefix = normalized.ok;
  const seqs = store.prefixSeqs(prefix);
  return {
    prefix,
    entries: store.listEntries(prefix),
    membership_seq: seqs.membership_seq,
    content_seq: seqs.content_seq,
    head_seq: store.headSeq(),
    epoch: store.epoch(),
  };
}

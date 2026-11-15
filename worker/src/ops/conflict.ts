// Conflict enrichment (contract point 6). Runs inside the commit's
// transaction, from the same data the core just checked against.

import { unifiedDiff } from "../core";
import type { EnrichedFileConflict, EnrichedFolderConflict, ErrorBody } from "../protocol";
import type { NamespaceStore } from "../storage";
import type { FolliaError } from "../types";

/** Most commits or folder changes listed in one conflict. */
const MAX_LISTED = 100;

type FileConflict = Extract<FolliaError, { status: "conflict"; scope: "file" }>;
type FolderConflict = Extract<FolliaError, { status: "conflict"; scope: "folder" }>;

/** Adds diffs, contents and commit lists to file and folder conflicts; returns other errors as they are. */
export function enrichError(store: NamespaceStore, error: FolliaError): ErrorBody {
  if (error.status !== "conflict") {
    return error;
  }
  if (error.scope === "file") {
    return enrichFileConflict(store, error);
  }
  if (error.scope === "folder") {
    return enrichFolderConflict(store, error);
  }
  return error;
}

function enrichFileConflict(store: NamespaceStore, conflict: FileConflict): EnrichedFileConflict {
  const { path, expected, current } = conflict;
  const currentContent = current.content_hash === null ? null : store.content(current.content_hash);

  const expectedHash = typeof expected === "number" ? store.versionHash(path, expected) : undefined;
  const sinceVersion = typeof expected === "number" ? expected : store.lastTombstoneVersion(path);
  const newest = store.commitsAfterVersion(path, sinceVersion, MAX_LISTED + 1);
  const truncated = newest.length > MAX_LISTED;
  const commits = newest.slice(0, MAX_LISTED).reverse();

  const enriched: EnrichedFileConflict = {
    ...conflict,
    current_version: current.version,
    current_hash: current.content_hash,
    diff: null,
    commits,
  };
  if (typeof expectedHash === "string") {
    enriched.diff = unifiedDiff(
      store.content(expectedHash),
      currentContent ?? "",
      `${path}@v${expected}`,
      `${path}@v${current.version ?? 0}`,
    );
  } else {
    enriched.content = currentContent;
  }
  if (truncated) {
    enriched.commits_truncated = true;
  }
  return enriched;
}

function enrichFolderConflict(store: NamespaceStore, conflict: FolderConflict): EnrichedFolderConflict {
  const changes = store.changesUnder(conflict.prefix, conflict.expected_seq, MAX_LISTED + 1);
  const enriched: EnrichedFolderConflict = { ...conflict, changes: changes.slice(0, MAX_LISTED) };
  if (changes.length > MAX_LISTED) {
    enriched.truncated = true;
  }
  return enriched;
}

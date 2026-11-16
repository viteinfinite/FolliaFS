// An `edit` into a live co-editing session (spec "Live co-editing" point 6):
// "an `edit` whose anchor matches exactly once in the live text is applied
// as a Yjs update, without failing on the humans' typing".
//
// By the time an outside write is evaluated, the session's text has just
// been saved as the file's current version (point 5). An edit expecting an
// older version merges when:
//
// - every version since the one it expected was produced by a live
//   session's save (the humans' typing), contiguous in history, at most
//   MAX_MERGED_VERSIONS of them: a commit by anyone else in between (an
//   agent, the CLI, a plain-mode save, a revert) keeps the normal conflict,
//   so agents never merge over each other (spec non-goal: no automatic
//   merging of agent edits);
// - its anchor (`old`) matches exactly once in the current text, counted as
//   the `edit` operation counts.
//
// Then its `expect` is moved to the current version and the core applies
// it like any edit: the result is the humans' text with the agent's
// replacement, which reaches the editors as a Yjs update after the commit.
// Otherwise the op is left as it is, so a stale anchor still fails with
// the usual conflict and diff, and an anchor matching 0 or 2+ times in a
// current version with `match_count`.

import { editMatchCount, normalizePath } from "../core";
import type { NamespaceStore } from "../storage";
import type { Rebased } from "../types";

/** Most session saves an edit merges over (like an explicit rebase's cap). */
export const MAX_MERGED_VERSIONS = 100;

/**
 * Whether the `edit` op can merge into `path`'s live session: returns what
 * it merges over, or undefined to leave the op to the normal checks.
 */
export function mergeOverSessionSaves(store: NamespaceStore, path: string, op: Record<string, unknown>): Rebased | undefined {
  if (op.op !== "edit" || typeof op.old !== "string" || typeof op.path !== "string") {
    return undefined;
  }
  const expect = op.expect;
  if (typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 1) {
    return undefined;
  }
  const normalized = normalizePath(op.path);
  if (!("ok" in normalized) || normalized.ok !== path) {
    return undefined;
  }
  const file = store.getFile(path);
  if (file === undefined || file.deleted || file.version <= expect) {
    return undefined;
  }
  const over = sessionSavesSince(store, path, expect, file.version);
  if (over === undefined) {
    return undefined;
  }
  if (editMatchCount(store.content(file.content_hash), op.old) !== 1) {
    return undefined;
  }
  return { path, from_version: expect, to_version: file.version, over };
}

/**
 * The seqs of the commits that made versions `expect + 1` to `current`,
 * when all of them are in history and every one is a live session's save;
 * undefined otherwise.
 */
function sessionSavesSince(store: NamespaceStore, path: string, expect: number, current: number): number[] | undefined {
  const count = current - expect;
  if (count > MAX_MERGED_VERSIONS) {
    return undefined;
  }
  const versions = store.versionsAfter(path, expect, count + 1);
  if (versions.length !== count) {
    return undefined;
  }
  for (const [index, version] of versions.entries()) {
    if (version.version !== expect + 1 + index || version.deleted || !version.live_session) {
      return undefined;
    }
  }
  return versions.map((version) => version.seq);
}

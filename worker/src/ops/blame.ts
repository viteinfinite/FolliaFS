// `blame { path, at_seq? }`: each line of a file with the commit that
// introduced it (spec "Operations and protocol" → `log` / `blame` / `revert`).
//
// The line attribution itself is follia-core's (crates/follia-core/src/
// blame.rs); this module picks the versions to walk:
//
// - newest first from the live version (or the version at `at_seq`);
// - back to the file's most recent creation: a tombstone ends the walk, so
//   a recreated file is blamed from its recreation only;
// - at most MAX_BLAME_VERSIONS versions and MAX_BLAME_BYTES of content, and
//   no further back than the version that was live at the history floor.
//
// When the walk stops before the creation, lines older than the oldest
// walked version are attributed to it and the result says `truncated`.

import { blameLines } from "../core";
import { snapshotExpired } from "../epoch";
import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, invalid, OpError } from "../protocol";
import type { CommitInfo, HistoryVersion, NamespaceStore } from "../storage";
import type { BlameVersion } from "../types";
import { normalizedPath, parseAtSeq } from "./args";

/** Most versions walked for one blame. */
export const MAX_BLAME_VERSIONS = 200;

/** Most content (UTF-8 bytes, all walked versions together) handed to the core. */
export const MAX_BLAME_BYTES = 16 * 1024 * 1024;

export interface BlameResultLine {
  /** The seq of the commit that introduced the line. */
  seq: number;
  /** Null only if that commit's row is no longer kept. */
  author: string | null;
  created_at: number | null;
  /** The line, without its line ending. */
  line: string;
}

export interface BlameResult {
  path: string;
  /** The version blamed. */
  version: number;
  /** The seq the file was read at: `at_seq`, or the head seq. */
  at_seq: number;
  lines: BlameResultLine[];
  /** True when history was cut short: the oldest walked version is not the file's creation. */
  truncated: boolean;
  history_floor_seq: number;
  epoch: number;
}

/** The versions to attribute lines over, oldest first. */
interface Walk {
  versions: BlameVersion[];
  truncated: boolean;
}

export function blame(store: NamespaceStore, caller: AuthenticatedCaller, args: Record<string, unknown>): BlameResult {
  if (typeof args.path !== "string") {
    throw invalid("blame needs `path`: a file path");
  }
  const path = normalizedPath(args.path);
  PathScope.of(caller).require(path);
  const atSeq = args.at_seq === undefined ? store.headSeq() : parseAtSeq(store, args.at_seq);
  const floor = store.historyFloorSeq();
  if (atSeq < floor) {
    throw snapshotExpired(store, `at_seq ${atSeq} is below the history floor`);
  }

  const target = store.versionAtSeq(path, atSeq);
  if (target === undefined || target.content_hash === null) {
    throw new OpError({ status: "not_found", path });
  }

  // One row more than the walk may use: enough to see whether the version
  // before the last one walked is a tombstone (then nothing was cut).
  const rows = store.versionsDownFrom(path, target.version, MAX_BLAME_VERSIONS + 1);
  const walk = walkVersions(store, rows, floor);
  const attributed = blameLines(walk.versions);
  if ("err" in attributed) {
    throw new OpError(attributed.err);
  }

  const commits = new Map<number, CommitInfo | undefined>();
  const lines = attributed.ok.map(({ seq, line }): BlameResultLine => {
    if (!commits.has(seq)) {
      commits.set(seq, store.getCommit(seq));
    }
    const commit = commits.get(seq);
    return { seq, author: commit?.author ?? null, created_at: commit?.created_at ?? null, line };
  });

  return {
    path,
    version: target.version,
    at_seq: atSeq,
    lines,
    truncated: walk.truncated,
    history_floor_seq: floor,
    epoch: store.epoch(),
  };
}

/**
 * Walks `rows` (newest first, starting at the blamed version) and loads the
 * content of the versions to blame. Returns them oldest first.
 */
function walkVersions(store: NamespaceStore, rows: HistoryVersion[], floor: number): Walk {
  const walked: BlameVersion[] = [];
  let bytes = 0;
  let truncated = true;

  for (const row of rows) {
    if (row.content_hash === null) {
      // A tombstone: the version after it is the file's latest creation.
      truncated = false;
      break;
    }
    const previous = walked.length === 0 ? undefined : walked[walked.length - 1];
    if (previous !== undefined && !mayWalkPast(previous, walked.length, bytes + (row.size ?? 0), floor)) {
      break;
    }
    walked.push({ seq: row.commit_seq, content: store.content(row.content_hash) });
    bytes += row.size ?? 0;
    if (row.version === 1) {
      truncated = false;
      break;
    }
  }
  // When the rows run out without a tombstone or version 1, older versions
  // exist but were not loaded (limit) or are no longer kept: truncated.
  return { versions: walked.reverse(), truncated };
}

/**
 * Whether the walk may go one version further back than `previous`: within
 * the version and byte budgets, and not past the history floor: the version
 * live at the floor (committed at or below it) is the last one walked.
 */
function mayWalkPast(previous: BlameVersion, walkedCount: number, bytesWithNext: number, floor: number): boolean {
  return walkedCount < MAX_BLAME_VERSIONS && bytesWithNext <= MAX_BLAME_BYTES && previous.seq > floor;
}

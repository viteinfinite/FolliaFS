// The Durable Object side of web serving (spec "Web serving"): the three
// read-only lookups the Worker needs to serve a site. Each one is a few small
// synchronous SQL reads through NamespaceStore; nothing here writes.
//
// Paths arrive already normalized by the Worker. Reserved `.follia/` paths
// are refused here as well, so a site request can never read schemas or
// config even if the Worker's own check were bypassed.

import type { NamespaceStore } from "../storage";

/** Most asset paths one `assetSeqs` call looks up; the rest stay unrewritten. */
export const MAX_ASSET_PATHS = 500;

/** The current content of a file, as served at its normal URL. */
export interface SiteFile {
  path: string;
  /** The seq of the commit that last changed this file. */
  seq: number;
  content_hash: string;
  content: string;
}

/** What `currentSiteFile` returns: the namespace position, and the first live candidate. */
export interface CurrentSiteFile {
  epoch: number;
  head_seq: number;
  /** Undefined when none of the candidates is a live file. */
  file?: SiteFile;
}

/** The answer to an asset-seq lookup. */
export type AssetSeqs =
  /** `seqs[path]` is the commit that last changed `path` at or before `at_seq`; missing paths are omitted. */
  | { status: "ok"; seqs: Record<string, number> }
  /** The epoch moved on, or `at_seq` is past the head. */
  | { status: "gone" };

/** The answer to a snapshot lookup (`/_s/<epoch>-<seq>/<path>`). */
export type SnapshotFile =
  | { status: "ok"; content_hash: string; content: string }
  /** Old epoch, or seq past the head: never served (`404 no-store`). */
  | { status: "gone" }
  /** Below the history floor (`410 no-store`). */
  | { status: "expired" }
  /** The path did not exist at that seq. */
  | { status: "not_found" };

export function isReservedPath(path: string): boolean {
  return path === ".follia" || path.startsWith(".follia/");
}

/**
 * The first of `candidates` that is a live file, with the namespace's epoch
 * and head seq read in the same synchronous call, so the head and the file
 * are consistent with each other.
 *
 * The Worker passes several candidates so that index files, the `/deck` →
 * `/deck/` redirect and `404.html` cost a single call.
 */
export function currentSiteFile(store: NamespaceStore, candidates: string[]): CurrentSiteFile {
  const position = { epoch: store.epoch(), head_seq: store.headSeq() };
  for (const path of candidates) {
    if (isReservedPath(path)) {
      continue;
    }
    const row = store.getFile(path);
    if (row !== undefined && !row.deleted) {
      const file = { path, seq: row.commit_seq, content_hash: row.content_hash, content: store.content(row.content_hash) };
      return { ...position, file };
    }
  }
  return position;
}

/**
 * For each path live at `atSeq`, the seq of the commit that last changed it
 * at or before `atSeq`. Read from history at `atSeq` (not from `files`), so
 * a commit landing between the page read and this call does not leak a
 * newer asset into an older page.
 */
export function assetSeqs(store: NamespaceStore, epoch: number, atSeq: number, paths: string[]): AssetSeqs {
  if (epoch !== store.epoch() || atSeq > store.headSeq()) {
    return { status: "gone" };
  }
  const seqs: Record<string, number> = {};
  for (const path of paths.slice(0, MAX_ASSET_PATHS)) {
    if (isReservedPath(path)) {
      continue;
    }
    const version = store.versionAtSeq(path, atSeq);
    if (version !== undefined && version.content_hash !== null) {
      seqs[path] = version.commit_seq;
    }
  }
  return { status: "ok", seqs };
}

/** The content of `path` as of commit `seq` in `epoch`, under the rules of immutable snapshots. */
export function snapshotFile(store: NamespaceStore, epoch: number, seq: number, path: string): SnapshotFile {
  if (epoch !== store.epoch() || seq > store.headSeq()) {
    return { status: "gone" };
  }
  if (isReservedPath(path)) {
    return { status: "not_found" };
  }
  const floor = store.historyFloorSeq();
  if (seq < floor && !unchangedSince(store, path, seq, floor)) {
    return { status: "expired" };
  }
  const version = store.versionAtSeq(path, seq);
  if (version === undefined || version.content_hash === null) {
    return { status: "not_found" };
  }
  return { status: "ok", content_hash: version.content_hash, content: store.content(version.content_hash) };
}

/**
 * True when `path` was live at `seq` and did not change between `seq` and
 * the history floor. Below the floor, history may be pruned, so a snapshot
 * there is answered only when it provably equals the version kept at the
 * floor. This keeps an asset that has not changed for longer than the
 * history window servable at its (old) snapshot URL, which is the URL every
 * current page links to; anything else below the floor is `expired`.
 */
function unchangedSince(store: NamespaceStore, path: string, seq: number, floor: number): boolean {
  const atSeq = store.versionAtSeq(path, seq);
  const atFloor = store.versionAtSeq(path, floor);
  return (
    atSeq !== undefined &&
    atFloor !== undefined &&
    atSeq.content_hash !== null &&
    atSeq.commit_seq === atFloor.commit_seq
  );
}

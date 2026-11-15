// `read { paths }`: current content and version of each path.

import { normalizePath } from "../core";
import { invalid, OpError } from "../protocol";
import type { NamespaceStore } from "../storage";

/** Most paths one `read` may ask for. */
export const MAX_READ_PATHS = 100;

export type ReadFile =
  | { path: string; version: number; content_hash: string; content: string }
  /** `version` is the tombstone's version when the path was deleted. */
  | { path: string; status: "not_found"; version?: number };

export interface ReadResult {
  files: ReadFile[];
}

export function read(store: NamespaceStore, args: Record<string, unknown>): ReadResult {
  const paths = parsePaths(args.paths);
  return { files: paths.map((path) => readOne(store, path)) };
}

function readOne(store: NamespaceStore, path: string): ReadFile {
  const row = store.getFile(path);
  if (row === undefined) {
    return { path, status: "not_found" };
  }
  if (row.deleted) {
    return { path, status: "not_found", version: row.version };
  }
  return {
    path,
    version: row.version,
    content_hash: row.content_hash,
    content: store.content(row.content_hash),
  };
}

/** Checks and normalizes the paths; any invalid path fails the whole request. */
function parsePaths(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((path) => typeof path === "string")) {
    throw invalid("read needs `paths`: an array of strings");
  }
  if (raw.length > MAX_READ_PATHS) {
    throw invalid(`read accepts at most ${MAX_READ_PATHS} paths`);
  }
  return raw.map((path: string) => {
    const normalized = normalizePath(path);
    if ("err" in normalized) {
      throw new OpError(normalized.err);
    }
    return normalized.ok;
  });
}

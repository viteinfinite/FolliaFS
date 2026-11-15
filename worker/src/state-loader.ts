// Builds the StateView a commit is evaluated against.
//
// follia-core's `StateView` doc comment (crates/follia-core/src/commit.rs)
// lists the rows the caller must load. Missing one makes a precondition or
// the file/folder collision check pass silently, so this module loads, for a
// commit:
//
// - the row of every path an op touches (write, edit, regex_replace, patch,
//   delete, both ends of move) and every path in `reads`;
// - every row under each folder-precondition prefix and each move_dir
//   `from_prefix` and `to_prefix`, tombstones included;
// - the rows of all ancestors of each touched path (for `a/b/c.md`: `a` and
//   `a/b`), and of `to_prefix` itself and its ancestors (destinations of a
//   move_dir sit under `to_prefix`, so that covers their ancestors too);
// - live rows under `path + "/"` of each touched path (see `loadDescendants`);
// - the current content of live files that ops transform: edit,
//   regex_replace, patch and move sources, and every live file under a
//   move_dir `from_prefix`;
// - when `.follia/rules.json` is live or the commit touches `.follia/`,
//   every row and live content under `.follia/`: JSON Schema validation
//   reads the rules and the schemas they name, on the state after the
//   commit (contract point 9). Configuration is small and admin-only;
// - the history floor, and the marks of pruned tombstones (`pruned`) for
//   every folder-precondition and move_dir prefix and for the parent folder
//   of every touched path (crates/follia-core/src/pruned.rs);
// - for each `edit` with `rebase: true` whose `expect` is stale, the
//   commits since the expected version (`rebase`, see `loadRebaseHistory`).
//
// The request is not validated here: a path that does not normalize is
// skipped, and the core then rejects the commit as `invalid`.

import { normalizePath, normalizePrefix } from "./core";
import { isObject } from "./protocol";
import type { FileRow, NamespaceStore } from "./storage";
import type { FileState, InterveningCommit, Kind, PrunedFolder, RebaseHistory, StateView, UncheckedCommitInput } from "./types";

/** The paths and prefixes a commit needs, already normalized. */
interface Needs {
  /** Paths written by ops, sources of moves included. */
  touched: Set<string>;
  /** Paths whose current content an op transforms. */
  contentPaths: Set<string>;
  /** Paths listed in `reads`. */
  readPaths: Set<string>;
  /** Prefixes whose rows must all be loaded. */
  prefixes: Set<string>;
  /** move_dir sources: every live file under them needs its content. */
  moveDirSources: Set<string>;
  /** move_dir destinations: their own rows and ancestors are needed. */
  moveDirTargets: Set<string>;
  /** Both prefixes of every move_dir, the root included. */
  moveDirPrefixes: Set<string>;
  /** Edits with `rebase: true`: normalized path → the version they expect. */
  rebases: Map<string, number>;
}

/** Loads every row and content the core needs to evaluate `input`. */
export function loadCommitState(store: NamespaceStore, input: UncheckedCommitInput): StateView {
  const needs = collectNeeds(input);
  const files = new Map<string, FileState>();
  const contents = new Map<string, string>();

  const loadPath = (path: string): void => {
    if (!files.has(path)) {
      const row = store.getFile(path);
      if (row !== undefined) {
        files.set(path, stateOf(row));
      }
    }
  };
  const loadPrefix = (prefix: string): void => {
    for (const row of store.filesUnder(prefix)) {
      files.set(row.path, stateOf(row));
    }
  };
  const loadContent = (path: string): void => {
    const row = files.get(path);
    if (row !== undefined && !row.deleted && !contents.has(path)) {
      contents.set(path, store.content(row.content_hash));
    }
  };

  // Prefixes first: loadDescendants counts the move_dir sources among them.
  for (const prefix of needs.prefixes) {
    loadPrefix(prefix);
  }
  for (const path of needs.readPaths) {
    loadPath(path);
  }
  for (const path of needs.touched) {
    loadPath(path);
    for (const ancestor of ancestorsOf(path)) {
      loadPath(ancestor);
    }
    for (const row of loadDescendants(store, path, needs, files)) {
      files.set(row.path, stateOf(row));
    }
  }
  for (const toPrefix of needs.moveDirTargets) {
    const folder = toPrefix.slice(0, -1);
    loadPath(folder);
    for (const ancestor of ancestorsOf(folder)) {
      loadPath(ancestor);
    }
  }

  if (needsConfiguration(store, needs)) {
    loadPrefix(CONFIG_PREFIX);
    for (const path of files.keys()) {
      if (path.startsWith(CONFIG_PREFIX)) {
        loadContent(path);
      }
    }
  }

  for (const path of needs.contentPaths) {
    loadContent(path);
  }
  for (const path of files.keys()) {
    if (isUnderAny(path, needs.moveDirSources)) {
      loadContent(path);
    }
  }

  // Object.fromEntries defines own properties, so a path such as
  // "__proto__" stays an ordinary key.
  return {
    files: Object.fromEntries(files),
    contents: Object.fromEntries(contents),
    rebase: Object.fromEntries(loadRebaseHistories(store, needs, files)),
    history_floor_seq: store.historyFloorSeq(),
    pruned: Object.fromEntries(loadPrunedMarks(store, needs)),
  };
}

/**
 * Most intervening commits loaded per rebased edit: one more than
 * follia-core's MAX_REBASE_COMMITS, so it can tell "too many".
 */
const MAX_REBASE_LOAD = 101;

/** The history of each rebased edit whose expected version is stale. */
function loadRebaseHistories(
  store: NamespaceStore,
  needs: Needs,
  files: Map<string, FileState>,
): Map<string, RebaseHistory> {
  const histories = new Map<string, RebaseHistory>();
  for (const [path, expected] of needs.rebases) {
    const row = files.get(path);
    if (row !== undefined && !row.deleted && row.version > expected) {
      histories.set(path, loadRebaseHistory(store, path, expected));
    }
  }
  return histories;
}

/**
 * The commits that changed `path` after version `expected`, oldest first,
 * with the seq that produced `expected` (undefined when that version was
 * pruned). The core decides whether they allow a rebase.
 */
function loadRebaseHistory(store: NamespaceStore, path: string, expected: number): RebaseHistory {
  const commits: InterveningCommit[] = store.versionsAfter(path, expected, MAX_REBASE_LOAD).map((row) => ({
    seq: row.seq,
    version: row.version,
    author: row.author,
    kind: commitKind(row.kind),
    deleted: row.deleted,
    // Set for live co-editing saves once they exist (CP14).
    live_session: false,
  }));
  return { expected_seq: store.versionSeq(path, expected) ?? null, commits };
}

/** A commit's kind; null when the row is gone (or holds an unknown kind), which the core refuses to rebase over. */
function commitKind(kind: string | null): Kind | null {
  return kind === "agent" || kind === "human" || kind === "system" ? kind : null;
}

/** The pruned-tombstone marks of every prefix the core may look at. */
function loadPrunedMarks(store: NamespaceStore, needs: Needs): Map<string, PrunedFolder> {
  const prefixes = new Set(needs.prefixes);
  for (const path of needs.touched) {
    prefixes.add(parentPrefix(path));
  }
  const marks = new Map<string, PrunedFolder>();
  for (const prefix of prefixes) {
    const mark = store.prunedFolder(prefix);
    if (mark !== undefined) {
      marks.set(prefix, mark);
    }
  }
  return marks;
}

/** The folder prefix holding a normalized path: `a/b/c.md` → `a/b/`, `c.md` → "". */
function parentPrefix(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

/**
 * Live rows under `path + "/"`, enough for the core's check that a created
 * path is not also a folder of live files.
 *
 * One live row is enough unless this commit tombstones it (for example
 * "delete talks/a.md, create talks"). The rows it may tombstone are its
 * touched paths and the live files under move_dir sources (already loaded).
 * If k of them lie under the folder, the first k + 1 live rows include at
 * least one the commit leaves live, whenever such a row exists.
 */
function loadDescendants(
  store: NamespaceStore,
  path: string,
  needs: Needs,
  loaded: Map<string, FileState>,
): FileRow[] {
  const folder = path + "/";
  let mayBeTombstoned = 0;
  for (const other of needs.touched) {
    if (other.startsWith(folder)) {
      mayBeTombstoned++;
    }
  }
  if (needs.moveDirSources.size > 0) {
    for (const [other, row] of loaded) {
      if (!row.deleted && other.startsWith(folder) && isUnderAny(other, needs.moveDirSources)) {
        mayBeTombstoned++;
      }
    }
  }
  return store.liveFilesUnder(folder, mayBeTombstoned + 1);
}

/** The reserved prefix holding the validation rules and schemas. */
const CONFIG_PREFIX = ".follia/";
const RULES_PATH = ".follia/rules.json";

/** Whether validation will read the configuration for this commit. */
function needsConfiguration(store: NamespaceStore, needs: Needs): boolean {
  const touchesConfig = [...needs.touched].some((path) => path.startsWith(CONFIG_PREFIX));
  // A directory move touches config when one prefix contains the other.
  const movesConfig = [...needs.moveDirPrefixes].some(
    (prefix) => prefix.startsWith(CONFIG_PREFIX) || CONFIG_PREFIX.startsWith(prefix),
  );
  if (touchesConfig || movesConfig) {
    return true;
  }
  const rules = store.getFile(RULES_PATH);
  return rules !== undefined && !rules.deleted;
}

function isUnderAny(path: string, prefixes: Set<string>): boolean {
  for (const prefix of prefixes) {
    if (path.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/** The proper ancestors of a path: `a/b/c.md` → `a`, `a/b`. */
export function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  let slash = path.indexOf("/");
  while (slash !== -1) {
    ancestors.push(path.slice(0, slash));
    slash = path.indexOf("/", slash + 1);
  }
  return ancestors;
}

function stateOf(row: FileState): FileState {
  return {
    version: row.version,
    deleted: row.deleted,
    content_hash: row.content_hash,
    commit_seq: row.commit_seq,
    created_seq: row.created_seq,
  };
}

function collectNeeds(input: UncheckedCommitInput): Needs {
  const needs: Needs = {
    touched: new Set(),
    contentPaths: new Set(),
    readPaths: new Set(),
    prefixes: new Set(),
    moveDirSources: new Set(),
    moveDirTargets: new Set(),
    moveDirPrefixes: new Set(),
    rebases: new Map(),
  };

  for (const op of input.ops) {
    if (!isObject(op)) {
      continue;
    }
    switch (op.op) {
      case "write":
      case "delete":
        addPath(needs.touched, op.path);
        break;
      case "edit":
        addPath(needs.touched, op.path);
        addPath(needs.contentPaths, op.path);
        addRebase(needs.rebases, op);
        break;
      case "regex_replace":
      case "patch":
        addPath(needs.touched, op.path);
        addPath(needs.contentPaths, op.path);
        break;
      case "move":
        addPath(needs.touched, op.from);
        addPath(needs.touched, op.to);
        addPath(needs.contentPaths, op.from);
        break;
      case "move_dir":
        addPrefix(needs.prefixes, op.from_prefix);
        addPrefix(needs.prefixes, op.to_prefix);
        addPrefix(needs.moveDirSources, op.from_prefix);
        // The root prefix has no folder row or ancestors of its own.
        addPrefix(needs.moveDirTargets, op.to_prefix, { skipRoot: true });
        addPrefix(needs.moveDirPrefixes, op.from_prefix);
        addPrefix(needs.moveDirPrefixes, op.to_prefix);
        break;
    }
  }
  for (const read of input.reads) {
    if (isObject(read)) {
      addPath(needs.readPaths, read.path);
    }
  }
  for (const folder of input.folders) {
    if (isObject(folder)) {
      addPrefix(needs.prefixes, folder.prefix);
    }
  }
  return needs;
}

/** Records an edit with `rebase: true` and a version `expect`. */
function addRebase(target: Map<string, number>, op: Record<string, unknown>): void {
  if (op.rebase !== true || typeof op.expect !== "number" || typeof op.path !== "string") {
    return;
  }
  const normalized = normalizePath(op.path);
  if ("ok" in normalized) {
    target.set(normalized.ok, op.expect);
  }
}

function addPath(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") {
    return;
  }
  const normalized = normalizePath(raw);
  if ("ok" in normalized) {
    target.add(normalized.ok);
  }
}

function addPrefix(target: Set<string>, raw: unknown, options = { skipRoot: false }): void {
  if (typeof raw !== "string") {
    return;
  }
  const normalized = normalizePrefix(raw);
  if ("ok" in normalized && !(options.skipRoot && normalized.ok === "")) {
    target.add(normalized.ok);
  }
}

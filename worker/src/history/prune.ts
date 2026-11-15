// Pruning below the history floor, in bounded batches (spec "Concepts and
// data model" → limits; contract point 4).
//
// What the floor promises: the state at the floor (and above) stays
// readable; below it, history may be gone. So, below the floor:
//
// 1. `file_versions`: for every path, the newest row at or below the floor
//    is kept (it is the state at the floor); older rows are deleted.
// 2. Tombstones: a `files` tombstone committed below the floor is removed,
//    with its remaining history row. Its folder keeps a mark in
//    `pruned_folders` so that the path's versions are never reused and the
//    folder sequences above it never go back (follia-core pruned.rs).
// 3. `commits`: a row below the floor is deleted once no `file_versions`
//    row refers to it. Rows still referred to by a kept version stay, so
//    `log`, `blame` and conflicts can name the author of the state at the
//    floor. (Both already handle a missing commit row.)
// 4. Blobs: every content hash whose history row was deleted becomes a
//    candidate; a candidate's blob is deleted only when no `files` or
//    `file_versions` row refers to it. A tombstone row keeps the hash of the
//    content it replaced, so that counts too.
//
// One batch deletes at most `limit` rows across the four steps and runs in
// the alarm's transaction, so a crash loses at most the batch, and running
// a batch again is harmless: each step works from what is in the tables.

/** The rows one batch may delete; small enough to stay within a few milliseconds. */
export const PRUNE_BATCH_ROWS = 1000;

export interface PruneOutcome {
  /** Rows deleted by this batch. */
  deleted: number;
  /** True when nothing is left to prune below this floor. */
  done: boolean;
}

/** Deletes up to `limit` rows of history below `floor`. */
export function pruneBatch(sql: SqlStorage, floor: number, limit = PRUNE_BATCH_ROWS): PruneOutcome {
  let budget = limit;
  const steps = [pruneSupersededVersions, removeOldTombstones, pruneUnreferencedCommits, collectGarbageBlobs];
  for (const step of steps) {
    const deleted = step(sql, floor, budget);
    budget -= deleted;
    if (budget <= 0) {
      return { deleted: limit, done: false };
    }
  }
  return { deleted: limit - budget, done: true };
}

/** True when blob candidates are waiting to be checked. */
export function hasBlobCandidates(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM blob_gc_candidates LIMIT 1").toArray().length > 0;
}

// -- 1. superseded versions ----------------------------------------------------

/**
 * Deletes history rows below the floor that a newer row at or below the
 * floor replaces. Returns how many it deleted.
 */
function pruneSupersededVersions(sql: SqlStorage, floor: number, limit: number): number {
  const rows = sql
    .exec<{ path: string; version: number; content_hash: string | null }>(
      `SELECT path, version, content_hash FROM file_versions AS old
        WHERE commit_seq < ?
          AND EXISTS (SELECT 1 FROM file_versions AS newer
                       WHERE newer.path = old.path AND newer.version > old.version AND newer.commit_seq <= ?)
        LIMIT ?`,
      floor,
      floor,
      limit,
    )
    .toArray();
  for (const row of rows) {
    sql.exec("DELETE FROM file_versions WHERE path = ? AND version = ?", row.path, row.version);
    addBlobCandidate(sql, row.content_hash);
  }
  return rows.length;
}

// -- 2. tombstones ---------------------------------------------------------------

/**
 * Removes tombstones committed below the floor, with their history, and
 * records their marks. Returns how many rows it deleted.
 */
function removeOldTombstones(sql: SqlStorage, floor: number, limit: number): number {
  const tombstones = sql
    .exec<{ path: string; version: number; commit_seq: number; content_hash: string }>(
      "SELECT path, version, commit_seq, content_hash FROM files WHERE deleted = 1 AND commit_seq < ? LIMIT ?",
      floor,
      limit,
    )
    .toArray();
  let deleted = 0;
  for (const tombstone of tombstones) {
    recordPrunedTombstone(sql, tombstone.path, tombstone.version, tombstone.commit_seq);
    deleted += deleteHistoryOf(sql, tombstone.path);
    sql.exec("DELETE FROM files WHERE path = ?", tombstone.path);
    addBlobCandidate(sql, tombstone.content_hash);
    deleted += 1;
  }
  return deleted;
}

/** Deletes every history row of a path, keeping their hashes as blob candidates. */
function deleteHistoryOf(sql: SqlStorage, path: string): number {
  const rows = sql
    .exec<{ content_hash: string | null }>("SELECT content_hash FROM file_versions WHERE path = ?", path)
    .toArray();
  for (const row of rows) {
    addBlobCandidate(sql, row.content_hash);
  }
  sql.exec("DELETE FROM file_versions WHERE path = ?", path);
  return rows.length;
}

/**
 * Raises the marks of the folders above a removed tombstone: its commit
 * seq for every ancestor prefix (the root included), its version for its
 * own folder.
 */
function recordPrunedTombstone(sql: SqlStorage, path: string, version: number, commitSeq: number): void {
  const prefixes = ancestorPrefixes(path);
  const parent = prefixes[prefixes.length - 1];
  for (const prefix of prefixes) {
    const childVersion = prefix === parent ? version : 0;
    sql.exec(
      `INSERT INTO pruned_folders (prefix, max_seq, max_child_version) VALUES (?, ?, ?)
       ON CONFLICT (prefix) DO UPDATE SET
         max_seq = MAX(max_seq, excluded.max_seq),
         max_child_version = MAX(max_child_version, excluded.max_child_version)`,
      prefix,
      commitSeq,
      childVersion,
    );
  }
}

/** The folder prefixes above a path, root first: `a/b/c.md` → "", "a/", "a/b/". */
export function ancestorPrefixes(path: string): string[] {
  const prefixes = [""];
  let slash = path.indexOf("/");
  while (slash !== -1) {
    prefixes.push(path.slice(0, slash + 1));
    slash = path.indexOf("/", slash + 1);
  }
  return prefixes;
}

// -- 3. commits --------------------------------------------------------------------

/** Deletes commit rows below the floor that no history row refers to. */
function pruneUnreferencedCommits(sql: SqlStorage, floor: number, limit: number): number {
  const seqs = sql
    .exec<{ seq: number }>(
      `SELECT seq FROM commits
        WHERE seq < ?
          AND NOT EXISTS (SELECT 1 FROM file_versions WHERE file_versions.commit_seq = commits.seq)
        ORDER BY seq LIMIT ?`,
      floor,
      limit,
    )
    .toArray();
  for (const { seq } of seqs) {
    sql.exec("DELETE FROM commits WHERE seq = ?", seq);
  }
  return seqs.length;
}

// -- 4. blobs ------------------------------------------------------------------------

/** Candidates checked per batch: each check is one scan of `files` and one of `file_versions`. */
const BLOB_CHECK_BATCH = 500;

function addBlobCandidate(sql: SqlStorage, hash: string | null): void {
  if (hash !== null && hash !== "") {
    sql.exec("INSERT OR IGNORE INTO blob_gc_candidates (hash) VALUES (?)", hash);
  }
}

/**
 * Checks a batch of candidates and deletes the blobs nothing refers to.
 * There is no index on `content_hash` (spec "Performance": no extra
 * indexes on the commit path), so referenced hashes are found with one
 * scan of each table against the batch, not one scan per candidate.
 * Returns how many rows it deleted (blobs and candidates).
 */
function collectGarbageBlobs(sql: SqlStorage, _floor: number, limit: number): number {
  const batch = Math.min(limit, BLOB_CHECK_BATCH);
  const candidates = sql
    .exec<{ hash: string }>("SELECT hash FROM blob_gc_candidates ORDER BY hash LIMIT ?", batch)
    .toArray()
    .map((row) => row.hash);
  if (candidates.length === 0) {
    return 0;
  }
  const referenced = referencedHashes(sql, batch);
  let deleted = 0;
  for (const hash of candidates) {
    if (!referenced.has(hash)) {
      sql.exec("DELETE FROM blobs WHERE hash = ?", hash);
      deleted += 1;
    }
    sql.exec("DELETE FROM blob_gc_candidates WHERE hash = ?", hash);
    deleted += 1;
  }
  return deleted;
}

/** Which of the first `batch` candidates (in hash order) some row still refers to. */
function referencedHashes(sql: SqlStorage, batch: number): Set<string> {
  const candidates = "SELECT hash FROM blob_gc_candidates ORDER BY hash LIMIT ?";
  const referenced = new Set<string>();
  for (const table of ["files", "file_versions"]) {
    const rows = sql
      .exec<{ content_hash: string }>(
        `SELECT DISTINCT content_hash FROM ${table} WHERE content_hash IN (${candidates})`,
        batch,
      )
      .toArray();
    for (const row of rows) {
      referenced.add(row.content_hash);
    }
  }
  return referenced;
}

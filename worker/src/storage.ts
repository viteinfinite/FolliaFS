// Row and blob access for one namespace's SQLite database. Every statement is
// small and takes user data only as bound parameters. Nothing here is async,
// so all of it can run inside the commit's `transactionSync`.

import type { ContentCache } from "./content-cache";
import { decodeBlob, encodeBlob } from "./core";
import { type LeaseRow, liveLease } from "./leases/store";
import type { FileState, Kind } from "./types";

/** A `files` row with its path. */
export interface FileRow extends FileState {
  path: string;
}

/** A live file as reported by `list`. */
export interface ListEntry {
  path: string;
  version: number;
  size: number;
  content_hash: string;
}

/** A row of `commits`, as recorded by a commit. */
export interface CommitRow {
  seq: number;
  epoch: number;
  author: string;
  kind: Kind;
  message: string;
  created_at: number;
  /** The seq this commit reverted; null unless it was made by `revert`. */
  reverts_seq: number | null;
  /** The live session this commit saved (src/live/); null for any other commit. */
  session_id: string | null;
  /** A session save's contributors after the author; null when there were none. */
  co_authors: string[] | null;
}

/** A commit that changed a path, with the version it produced. */
export interface PathCommit {
  seq: number;
  author: string;
  kind: string;
  message: string;
  created_at: number;
  version: number;
}

/** A commit as listed by the audit ops (`log`, `blame`). */
export type CommitInfo = {
  seq: number;
  author: string;
  kind: string;
  message: string;
  created_at: number;
  /** The seq a revert commit undid; null for any other commit. */
  reverts_seq: number | null;
  /** Present on the save of a live co-editing session. */
  live_session?: true;
  /** Present on a session save several tokens contributed to: the identities after `author`. */
  co_authors?: string[];
};

/** A version of a path produced by one commit. */
export interface CommitFile {
  path: string;
  version: number;
  deleted: boolean;
}

/** A version of a path produced by one commit, with its content hash. */
export interface ChangedFile extends CommitFile {
  /** Null for a tombstone. */
  content_hash: string | null;
}

/** One version of a path, newest first, as walked by `blame`. */
export type HistoryVersion = {
  version: number;
  commit_seq: number;
  /** Null for a tombstone. */
  content_hash: string | null;
  /** UTF-8 size of the content; null for a tombstone. */
  size: number | null;
};

/**
 * Which paths an audit query covers: all of them, one path, or the paths
 * under a prefix.
 */
export type PathFilter = { type: "all" } | { type: "path"; path: string } | { type: "prefix"; prefix: string };

/** A row under a folder that changed after a given seq. */
export interface FolderChange {
  path: string;
  version: number;
  deleted: boolean;
  commit_seq: number;
}

type FileRecord = {
  path: string;
  content_hash: string;
  version: number;
  deleted: number;
  commit_seq: number;
  created_seq: number;
};

const FILE_COLUMNS = "path, content_hash, version, deleted, commit_seq, created_seq";

/**
 * The exclusive upper bound of a prefix range scan, or null for the root
 * prefix "" (every path is under it).
 *
 * Normalized prefixes end in "/", and "0" is the character right after "/",
 * so every path that starts with "talks/" sorts before "talks0" and every
 * other path sorts outside ["talks/", "talks0").
 */
export function upperBound(prefix: string): string | null {
  if (prefix === "") {
    return null;
  }
  return prefix.slice(0, -1) + "0";
}

/**
 * A `WHERE` condition selecting the paths under a prefix with the `path`
 * primary key, and its bindings. The SQL text is constant; the prefix is
 * only ever bound.
 */
function underPrefix(prefix: string): { condition: string; bindings: string[] } {
  const bound = upperBound(prefix);
  if (bound === null) {
    return { condition: "path >= ?", bindings: [prefix] };
  }
  return { condition: "path >= ? AND path < ?", bindings: [prefix, bound] };
}

/** A `WHERE` condition on `path` for an audit filter, and its bindings. */
function matchingPaths(filter: PathFilter): { condition: string; bindings: string[] } {
  switch (filter.type) {
    case "all":
      return { condition: "1 = 1", bindings: [] };
    case "path":
      return { condition: "path = ?", bindings: [filter.path] };
    case "prefix":
      return underPrefix(filter.prefix);
  }
}

function toFileRow(record: FileRecord): FileRow {
  return {
    path: record.path,
    content_hash: record.content_hash,
    version: record.version,
    deleted: record.deleted !== 0,
    commit_seq: record.commit_seq,
    created_seq: record.created_seq,
  };
}

export class NamespaceStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly cache: ContentCache,
  ) {}

  // -- files ----------------------------------------------------------------

  /** The row for one path, tombstones included. */
  getFile(path: string): FileRow | undefined {
    const records = this.sql
      .exec<FileRecord>(`SELECT ${FILE_COLUMNS} FROM files WHERE path = ?`, path)
      .toArray();
    return records.length === 0 ? undefined : toFileRow(records[0]);
  }

  /** Every row under a prefix, tombstones included, in path order. */
  filesUnder(prefix: string): FileRow[] {
    const range = underPrefix(prefix);
    return this.sql
      .exec<FileRecord>(
        `SELECT ${FILE_COLUMNS} FROM files WHERE ${range.condition} ORDER BY path`,
        ...range.bindings,
      )
      .toArray()
      .map(toFileRow);
  }

  /** The first `limit` live rows under a prefix, in path order. */
  liveFilesUnder(prefix: string, limit: number): FileRow[] {
    const range = underPrefix(prefix);
    return this.sql
      .exec<FileRecord>(
        `SELECT ${FILE_COLUMNS} FROM files WHERE ${range.condition} AND deleted = 0 ORDER BY path LIMIT ?`,
        ...range.bindings,
        limit,
      )
      .toArray()
      .map(toFileRow);
  }

  /** Live files under a prefix with their sizes, in path order. */
  listEntries(prefix: string): ListEntry[] {
    const range = underPrefix(prefix);
    return this.sql
      .exec<{ path: string; version: number; size: number; content_hash: string }>(
        `SELECT path, version, blobs.size AS size, content_hash
           FROM files JOIN blobs ON blobs.hash = files.content_hash
          WHERE ${range.condition} AND deleted = 0
          ORDER BY path`,
        ...range.bindings,
      )
      .toArray();
  }

  /**
   * The folder sequences of a prefix over all rows under it, tombstones
   * included, with follia-core's semantics: `membership_seq` is the highest
   * seq at which a path became live or was tombstoned, `content_seq` the
   * highest seq at which anything changed.
   */
  prefixSeqs(prefix: string): { membership_seq: number; content_seq: number } {
    const range = underPrefix(prefix);
    return this.sql
      .exec<{ membership_seq: number; content_seq: number }>(
        `SELECT COALESCE(MAX(CASE WHEN deleted = 1 THEN commit_seq ELSE created_seq END), 0) AS membership_seq,
                COALESCE(MAX(commit_seq), 0) AS content_seq
           FROM files WHERE ${range.condition}`,
        ...range.bindings,
      )
      .one();
  }

  /** Rows under a prefix changed after `afterSeq`, in path order, at most `limit`. */
  changesUnder(prefix: string, afterSeq: number, limit: number): FolderChange[] {
    const range = underPrefix(prefix);
    return this.sql
      .exec<{ path: string; version: number; deleted: number; commit_seq: number }>(
        `SELECT path, version, deleted, commit_seq FROM files
          WHERE ${range.condition} AND commit_seq > ?
          ORDER BY path LIMIT ?`,
        ...range.bindings,
        afterSeq,
        limit,
      )
      .toArray()
      .map((row) => ({ ...row, deleted: row.deleted !== 0 }));
  }

  /** Writes a live row for a path, replacing any previous row. */
  upsertFile(row: FileRow): void {
    this.sql.exec(
      `INSERT INTO files (${FILE_COLUMNS}) VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT (path) DO UPDATE SET
         content_hash = excluded.content_hash,
         version = excluded.version,
         deleted = 0,
         commit_seq = excluded.commit_seq,
         created_seq = excluded.created_seq`,
      row.path,
      row.content_hash,
      row.version,
      row.commit_seq,
      row.created_seq,
    );
  }

  /** Turns an existing row into a tombstone, keeping its previous content hash. */
  tombstoneFile(path: string, version: number, commitSeq: number): void {
    this.sql.exec(
      "UPDATE files SET version = ?, deleted = 1, commit_seq = ? WHERE path = ?",
      version,
      commitSeq,
      path,
    );
  }

  // -- history --------------------------------------------------------------

  insertFileVersion(path: string, version: number, commitSeq: number, contentHash: string | null): void {
    this.sql.exec(
      "INSERT INTO file_versions (path, version, commit_seq, content_hash) VALUES (?, ?, ?, ?)",
      path,
      version,
      commitSeq,
      contentHash,
    );
  }

  /**
   * The content hash of one version of a path: a string for a live version,
   * null for a tombstone, undefined when the version is not in history.
   */
  versionHash(path: string, version: number): string | null | undefined {
    const rows = this.sql
      .exec<{ content_hash: string | null }>(
        "SELECT content_hash FROM file_versions WHERE path = ? AND version = ?",
        path,
        version,
      )
      .toArray();
    return rows.length === 0 ? undefined : rows[0].content_hash;
  }

  /**
   * The newest version of a path committed at or before `atSeq`, with the
   * seq of the commit that produced it: its content hash is null for a
   * tombstone. Undefined when the path did not
   * exist yet. Versions grow with commit seqs, so the newest version is the
   * one with the highest seq.
   */
  versionAtSeq(
    path: string,
    atSeq: number,
  ): { version: number; content_hash: string | null; commit_seq: number } | undefined {
    const rows = this.sql
      .exec<{ version: number; content_hash: string | null; commit_seq: number }>(
        `SELECT version, content_hash, commit_seq FROM file_versions
          WHERE path = ? AND commit_seq <= ?
          ORDER BY version DESC LIMIT 1`,
        path,
        atSeq,
      )
      .toArray();
    return rows.length === 0 ? undefined : rows[0];
  }

  /** The latest tombstone version of a path, or 0 if it was never deleted. */
  lastTombstoneVersion(path: string): number {
    return this.sql
      .exec<{ version: number }>(
        "SELECT COALESCE(MAX(version), 0) AS version FROM file_versions WHERE path = ? AND content_hash IS NULL",
        path,
      )
      .one().version;
  }

  /** The newest `limit` commits that produced a version of `path` above `afterVersion`, newest first. */
  commitsAfterVersion(path: string, afterVersion: number, limit: number): PathCommit[] {
    return this.sql
      .exec<{ seq: number; author: string; kind: string; message: string; created_at: number; version: number }>(
        `SELECT commits.seq AS seq, author, kind, message, created_at, file_versions.version AS version
           FROM file_versions JOIN commits ON commits.seq = file_versions.commit_seq
          WHERE file_versions.path = ? AND file_versions.version > ?
          ORDER BY file_versions.version DESC LIMIT ?`,
        path,
        afterVersion,
        limit,
      )
      .toArray();
  }

  /**
   * Up to `limit` versions of a path at or below `version`, newest first,
   * with the size of each live version's content.
   */
  versionsDownFrom(path: string, version: number, limit: number): HistoryVersion[] {
    return this.sql
      .exec<HistoryVersion>(
        `SELECT file_versions.version AS version, commit_seq, content_hash, blobs.size AS size
           FROM file_versions LEFT JOIN blobs ON blobs.hash = file_versions.content_hash
          WHERE file_versions.path = ? AND file_versions.version <= ?
          ORDER BY file_versions.version DESC LIMIT ?`,
        path,
        version,
        limit,
      )
      .toArray();
  }

  // -- audit ------------------------------------------------------------------

  /**
   * The seqs of the newest `limit` commits in [fromSeq, beforeSeq) that
   * changed a path matching `filter`, newest first.
   */
  commitSeqs(filter: PathFilter, fromSeq: number, beforeSeq: number, limit: number): number[] {
    if (filter.type === "all") {
      return this.sql
        .exec<{ seq: number }>(
          "SELECT seq FROM commits WHERE seq >= ? AND seq < ? ORDER BY seq DESC LIMIT ?",
          fromSeq,
          beforeSeq,
          limit,
        )
        .toArray()
        .map((row) => row.seq);
    }
    const paths = matchingPaths(filter);
    return this.sql
      .exec<{ seq: number }>(
        `SELECT DISTINCT commit_seq AS seq FROM file_versions
          WHERE ${paths.condition} AND commit_seq >= ? AND commit_seq < ?
          ORDER BY commit_seq DESC LIMIT ?`,
        ...paths.bindings,
        fromSeq,
        beforeSeq,
        limit,
      )
      .toArray()
      .map((row) => row.seq);
  }

  /** The first `limit` files (in path order) that commit `seq` changed and that match `filter`. */
  filesOfCommit(seq: number, filter: PathFilter, limit: number): CommitFile[] {
    const paths = matchingPaths(filter);
    return this.sql
      .exec<{ path: string; version: number; deleted: number }>(
        `SELECT path, version, content_hash IS NULL AS deleted FROM file_versions
          WHERE commit_seq = ? AND ${paths.condition}
          ORDER BY path LIMIT ?`,
        seq,
        ...paths.bindings,
        limit,
      )
      .toArray()
      .map((row) => ({ path: row.path, version: row.version, deleted: row.deleted !== 0 }));
  }

  /**
   * Every file commit `seq` changed, in path order, with its content hash
   * (null for a tombstone): what a change frame lists (src/subscriptions/).
   */
  changedFiles(seq: number): ChangedFile[] {
    return this.sql
      .exec<{ path: string; version: number; content_hash: string | null }>(
        "SELECT path, version, content_hash FROM file_versions WHERE commit_seq = ? ORDER BY path",
        seq,
      )
      .toArray()
      .map((row) => ({
        path: row.path,
        version: row.version,
        deleted: row.content_hash === null,
        content_hash: row.content_hash,
      }));
  }

  /**
   * The commits that produced versions of `path` above `afterVersion`,
   * oldest first, at most `limit`, for an explicit rebase (follia-core
   * rebase.rs). `author` and `kind` are null when the commit row is gone.
   */
  versionsAfter(
    path: string,
    afterVersion: number,
    limit: number,
  ): {
    seq: number;
    version: number;
    deleted: boolean;
    author: string | null;
    kind: string | null;
    live_session: boolean;
  }[] {
    return this.sql
      .exec<{
        seq: number;
        version: number;
        deleted: number;
        author: string | null;
        kind: string | null;
        live_session: number;
      }>(
        `SELECT file_versions.commit_seq AS seq, file_versions.version AS version,
                file_versions.content_hash IS NULL AS deleted, commits.author AS author, commits.kind AS kind,
                commits.session_id IS NOT NULL AS live_session
           FROM file_versions LEFT JOIN commits ON commits.seq = file_versions.commit_seq
          WHERE file_versions.path = ? AND file_versions.version > ?
          ORDER BY file_versions.version LIMIT ?`,
        path,
        afterVersion,
        limit,
      )
      .toArray()
      .map((row) => ({ ...row, deleted: row.deleted !== 0, live_session: row.live_session !== 0 }));
  }

  /** The seq of the commit that produced one version of a path, if it is in history. */
  versionSeq(path: string, version: number): number | undefined {
    const rows = this.sql
      .exec<{ commit_seq: number }>("SELECT commit_seq FROM file_versions WHERE path = ? AND version = ?", path, version)
      .toArray();
    return rows.length === 0 ? undefined : rows[0].commit_seq;
  }

  /**
   * The marks tombstones removed by pruning left on a folder prefix
   * (src/history/prune.ts); undefined when none were removed under it.
   */
  prunedFolder(prefix: string): { max_seq: number; max_child_version: number } | undefined {
    const rows = this.sql
      .exec<{ max_seq: number; max_child_version: number }>(
        "SELECT max_seq, max_child_version FROM pruned_folders WHERE prefix = ?",
        prefix,
      )
      .toArray();
    return rows.length === 0 ? undefined : rows[0];
  }

  /** The `commits` row of one seq, without its epoch. */
  getCommit(seq: number): CommitInfo | undefined {
    const rows = this.sql
      .exec<Omit<CommitInfo, "live_session" | "co_authors"> & { session_id: string | null; co_authors: string | null }>(
        "SELECT seq, author, kind, message, created_at, reverts_seq, session_id, co_authors FROM commits WHERE seq = ?",
        seq,
      )
      .toArray();
    if (rows.length === 0) {
      return undefined;
    }
    const { session_id, co_authors, ...info } = rows[0];
    const commit: CommitInfo = info;
    if (session_id !== null) {
      commit.live_session = true;
    }
    if (co_authors !== null) {
      commit.co_authors = JSON.parse(co_authors) as string[];
    }
    return commit;
  }

  // -- commits and meta -----------------------------------------------------

  /**
   * When the latest commit was made, or 0 for an empty namespace. A new
   * commit is never recorded earlier, so commit times grow with seqs
   * (history pruning relies on it, src/history/floor.ts).
   */
  headCreatedAt(): number {
    const rows = this.sql
      .exec<{ created_at: number }>("SELECT created_at FROM commits ORDER BY seq DESC LIMIT 1")
      .toArray();
    return rows.length === 0 ? 0 : rows[0].created_at;
  }

  /** The live lease on a path, if any (src/leases/). */
  liveLease(path: string, now: number): LeaseRow | undefined {
    return liveLease(this.sql, path, now);
  }

  /** The seq of the latest commit, or 0 for an empty namespace. */
  headSeq(): number {
    return this.sql.exec<{ head: number }>("SELECT COALESCE(MAX(seq), 0) AS head FROM commits").one().head;
  }

  epoch(): number {
    return Number(this.meta("epoch"));
  }

  /** Commits below this seq may have been pruned from history (spec "Limits"). */
  historyFloorSeq(): number {
    return Number(this.meta("history_floor_seq"));
  }

  private meta(key: string): string {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).one().value;
  }

  insertCommit(commit: CommitRow): void {
    this.sql.exec(
      `INSERT INTO commits (seq, epoch, author, kind, message, created_at, reverts_seq, session_id, co_authors)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      commit.seq,
      commit.epoch,
      commit.author,
      commit.kind,
      commit.message,
      commit.created_at,
      commit.reverts_seq,
      commit.session_id,
      commit.co_authors === null ? null : JSON.stringify(commit.co_authors),
    );
  }

  // -- blobs ----------------------------------------------------------------

  /** The content stored under a hash. Throws if the blob is missing: that is a storage bug. */
  content(hash: string): string {
    const cached = this.cache.get(hash);
    if (cached !== undefined) {
      return cached;
    }
    const rows = this.sql
      .exec<{ content: ArrayBuffer; compressed: number }>(
        "SELECT content, compressed FROM blobs WHERE hash = ?",
        hash,
      )
      .toArray();
    if (rows.length === 0) {
      throw new Error(`blob ${hash} is missing`);
    }
    const content = decodeBlob(new Uint8Array(rows[0].content), rows[0].compressed !== 0);
    this.cache.set(hash, content);
    return content;
  }

  /**
   * Stores content under its hash unless a blob with that hash exists
   * (content is deduplicated; moved files already have their blob).
   */
  saveBlob(hash: string, content: string): void {
    const exists = this.sql.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).toArray().length > 0;
    if (!exists) {
      const blob = encodeBlob(content);
      this.sql.exec(
        "INSERT INTO blobs (hash, content, size, compressed) VALUES (?, ?, ?, ?)",
        hash,
        toArrayBuffer(blob.bytes),
        blob.size,
        blob.compressed ? 1 : 0,
      );
    }
    this.cache.set(hash, content);
  }
}

/** The bytes of a view as an ArrayBuffer of exactly that length, as SQLite binds it. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

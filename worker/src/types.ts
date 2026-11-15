// TypeScript mirrors of follia-core's serde types (crates/follia-core/src).
// Field names are snake_case, exactly as they cross the WASM JSON boundary.
// Rust `Option<T>` fields serialize as `null` when empty.

/** The version a write was based on: a version number, or "absent" for a create. */
export type Expect = number | "absent";

/** One operation of a commit (model.rs `Op`, tagged by `op`). */
export type Op =
  | { op: "write"; path: string; content: string; expect?: Expect | null }
  | {
      op: "edit";
      path: string;
      old: string;
      new: string;
      expect?: Expect | null;
      /** Explicit rebase over the caller's own commits (contract point 7). */
      rebase?: boolean;
    }
  | {
      op: "regex_replace";
      path: string;
      pattern: string;
      replacement: string;
      /** "any" opts out of the version check; refused for agents (contract point 2). */
      expect?: Expect | "any" | null;
      expect_matches?: number | null;
    }
  | { op: "patch"; path: string; ops: unknown; expect?: Expect | null }
  | { op: "delete"; path: string; expect?: Expect | null }
  | {
      op: "move";
      from: string;
      to: string;
      expect_from?: Expect | null;
      expect_to?: Expect | null;
    }
  | { op: "move_dir"; from_prefix: string; to_prefix: string; expect_content_seq: number };

/** A file the commit relied on reading, with the version it saw. */
export interface ReadPrecondition {
  path: string;
  version: Expect;
}

/** A folder the commit relied on listing. Exactly one sequence must be set. */
export interface FolderPrecondition {
  prefix: string;
  membership_seq?: number | null;
  content_seq?: number | null;
}

/** A commit request (commit.rs `CommitInput`). */
export interface CommitInput {
  ops: Op[];
  reads?: ReadPrecondition[];
  folders?: FolderPrecondition[];
  message?: string;
}

/**
 * A commit as received from a client: the outer shape is checked, the ops
 * and preconditions are validated by the core.
 */
export interface UncheckedCommitInput {
  ops: unknown[];
  reads: unknown[];
  folders: unknown[];
  message: string;
}

/** One row of the `files` table, tombstones included (model.rs `FileState`). */
export interface FileState {
  version: number;
  deleted: boolean;
  content_hash: string;
  commit_seq: number;
  created_seq: number;
}

export type Kind = "agent" | "human" | "system";

/** A commit that changed a path after the version an edit expected (rebase.rs `InterveningCommit`). */
export interface InterveningCommit {
  seq: number;
  version: number;
  /** Null when the commit row is gone. */
  author: string | null;
  kind: Kind | null;
  deleted: boolean;
  /** The save of a live co-editing session (CP14); always false for now. */
  live_session: boolean;
}

/** What a rebased edit needs about its path (rebase.rs `RebaseHistory`). */
export interface RebaseHistory {
  /** Null when the expected version is no longer in history. */
  expected_seq: number | null;
  /** Oldest first. */
  commits: InterveningCommit[];
}

/** The marks tombstones removed by pruning leave on a folder (pruned.rs `PrunedFolder`). */
export interface PrunedFolder {
  max_seq: number;
  max_child_version: number;
}

/** The slice of storage a commit needs (commit.rs `StateView`). Both maps are required; the rest default to empty. */
export interface StateView {
  files: Record<string, FileState>;
  contents: Record<string, string>;
  /** By normalized path, for edits with `rebase: true` whose `expect` is stale. */
  rebase?: Record<string, RebaseHistory>;
  history_floor_seq?: number;
  /** By normalized folder prefix. */
  pruned?: Record<string, PrunedFolder>;
}

/** Who is committing (model.rs `Caller`). */
export interface Caller {
  identity: string;
  kind: Kind;
  admin: boolean;
  /** Normalized path globs the caller may read and change. */
  paths: string[];
}

/** Per-commit limits (commit.rs `Limits`). Omit to use the core's defaults. */
export interface Limits {
  max_ops: number;
  max_file_bytes: number;
  max_commit_bytes: number;
}

/** New content for a path, or a tombstone (commit.rs `ChangeKind`, tagged by `type`). */
export type ChangeKind =
  | { type: "upsert"; content: string; content_hash: string; created: boolean }
  | { type: "tombstone" };

export interface FileChange {
  path: string;
  new_version: number;
  kind: ChangeKind;
}

/** One rebased edit (rebase.rs `Rebased`). */
export interface Rebased {
  path: string;
  /** The version the edit expected. */
  from_version: number;
  /** The current version it was applied to. */
  to_version: number;
  /** The seqs rebased over, oldest first. */
  over: number[];
}

/** The validated result of a commit, in op order (commit.rs `CommitPlan`). */
export interface CommitPlan {
  changes: FileChange[];
  /** Absent when no edit was rebased. */
  rebased?: Rebased[];
}

/** The state of a file when a precondition was checked (error.rs `CurrentState`). */
export interface CurrentState {
  version: number | null;
  deleted: boolean;
  content_hash: string | null;
}

/** What a conflict was about (error.rs `ConflictInfo`, tagged by `scope`). */
export type ConflictInfo =
  | {
      scope: "file";
      path: string;
      expected: Expect;
      current: CurrentState;
      /** Why an edit with `rebase: true` was not rebased. */
      rebase_refused?: string;
    }
  | {
      scope: "folder";
      prefix: string;
      kind: "membership" | "content";
      expected_seq: number;
      current_seq: number;
    }
  | { scope: "patch_test"; path: string; pointer: string }
  | { scope: "path_collision"; path: string; existing: string };

/** Every error Follia's core can return (error.rs `FolliaError`, tagged by `status`). */
export type FolliaError =
  | ({ status: "conflict" } & ConflictInfo)
  | { status: "invalid"; message: string; details: string[]; errors?: SchemaError[] }
  | { status: "not_found"; path: string }
  | { status: "forbidden"; message: string }
  | { status: "too_large"; message: string }
  | { status: "match_count"; path: string; expected: number | null; found: number };

/** A file that failed JSON Schema validation at commit (validation.rs `SchemaError`). */
export interface SchemaError {
  path: string;
  schema: string;
  /** JSON Pointer into the file; "" for the whole document. */
  instance_path: string;
  message: string;
}

/** The envelope returned by fallible WASM calls. */
export type CoreResult<T> = { ok: T } | { err: FolliaError };

/** A `revert` request as hashed for idempotency (follia-wasm `RevertPayload`). */
export interface RevertPayload {
  seq: number;
  /** Null: every path the reverted commit changed. */
  paths: string[] | null;
  /** With the default message already applied. */
  message: string;
}

/** One version of a file for blame (blame.rs `BlameVersion`). */
export interface BlameVersion {
  seq: number;
  content: string;
}

/** One line of the newest version with the seq that introduced it (blame.rs `BlameLine`). */
export interface BlameLine {
  seq: number;
  line: string;
}

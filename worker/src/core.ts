// The only module that touches the follia-core WASM module.
//
// The module is instantiated lazily on first use. If a call traps
// (`WebAssembly.RuntimeError`, e.g. a Rust panic under `panic = "abort"`), the
// instance's memory can no longer be trusted, so it is marked as trapped and
// re-instantiated before the next call; the error is rethrown.

import wasmModule from "./wasm/pkg/follia_wasm_bg.wasm";
import {
  __wbg_reset_state,
  blame_lines,
  commit_payload_hash,
  content_hash,
  core_version,
  decode_blob,
  edit_match_count,
  encode_blob,
  evaluate_commit,
  globs_cover_prefix,
  initSync,
  normalize_glob,
  normalize_path,
  normalize_prefix,
  paths_visible,
  revert_payload_hash,
  rules_cover_path,
  unified_diff,
  ydoc_apply,
  ydoc_diff_update,
  ydoc_seed,
  ydoc_text,
} from "./wasm/pkg/follia_wasm.js";
import type {
  BlameLine,
  BlameVersion,
  Caller,
  CommitInput,
  CommitPlan,
  CoreResult,
  Limits,
  RevertPayload,
  StateView,
  UncheckedCommitInput,
} from "./types";

type InstanceState = "not_loaded" | "ready" | "trapped";

let instanceState: InstanceState = "not_loaded";

function ensureInstance(): void {
  if (instanceState === "not_loaded") {
    initSync({ module: wasmModule });
  } else if (instanceState === "trapped") {
    __wbg_reset_state();
  }
  instanceState = "ready";
}

function callCore<T>(call: () => T): T {
  ensureInstance();
  try {
    return call();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      instanceState = "trapped";
    }
    throw error;
  }
}

function parseResult<T>(json: string): CoreResult<T> {
  return JSON.parse(json);
}

/** Version of the follia-core crate compiled into the WASM module. */
export function coreVersion(): string {
  return callCore(() => core_version());
}

/** Lowercase hex SHA-256 of `content`. */
export function contentHash(content: string): string {
  return callCore(() => content_hash(content));
}

/** Normalizes a file path, or returns an `invalid` error. */
export function normalizePath(raw: string): CoreResult<string> {
  return parseResult(callCore(() => normalize_path(raw)));
}

/** Normalizes a folder prefix: it ends in "/", and the root prefix is "". */
export function normalizePrefix(raw: string): CoreResult<string> {
  return parseResult(callCore(() => normalize_prefix(raw)));
}

/** Checks and normalizes a path glob (crates/follia-core/src/glob.rs). */
export function normalizeGlob(raw: string): CoreResult<string> {
  return parseResult(callCore(() => normalize_glob(raw)));
}

/** For each path, whether it matches one of `globs`, in one call. */
export function pathsVisible(globs: string[], paths: string[]): boolean[] {
  const result = parseResult<boolean[]>(callCore(() => paths_visible(JSON.stringify(globs), JSON.stringify(paths))));
  if ("err" in result) {
    throw new Error("paths_visible rejected its arguments");
  }
  return result.ok;
}

/** Whether every path under `prefix` matches one of `globs` (false may mean "check each path"). */
export function globsCoverPrefix(globs: string[], prefix: string): boolean {
  const result = parseResult<boolean>(callCore(() => globs_cover_prefix(JSON.stringify(globs), prefix)));
  if ("err" in result) {
    throw new Error("globs_cover_prefix rejected its arguments");
  }
  return result.ok;
}

/** Blob bytes as stored in the `blobs` table. */
export interface EncodedBlob {
  bytes: Uint8Array;
  compressed: boolean;
  /** UTF-8 byte length of the original content. */
  size: number;
}

/** Encodes content for the `blobs` table: deflate above 1 KiB when it is smaller. */
export function encodeBlob(content: string): EncodedBlob {
  return callCore(() => {
    const blob = encode_blob(content);
    try {
      return { bytes: blob.bytes, compressed: blob.compressed, size: blob.size };
    } finally {
      blob.free();
    }
  });
}

/** Decodes stored blob bytes. Throws if the stored bytes are corrupt. */
export function decodeBlob(bytes: Uint8Array, compressed: boolean): string {
  return callCore(() => decode_blob(bytes, compressed));
}

/** Evaluates a commit against the loaded state. Without `limits`, the core's defaults apply. */
export function evaluateCommit(
  input: CommitInput | UncheckedCommitInput,
  state: StateView,
  caller: Caller,
  limits?: Limits,
): CoreResult<CommitPlan> {
  const resultJson = callCore(() =>
    evaluate_commit(
      JSON.stringify(input),
      JSON.stringify(state),
      JSON.stringify(caller),
      JSON.stringify(limits ?? null),
    ),
  );
  return parseResult(resultJson);
}

/**
 * The payload hash of a commit for idempotency: SHA-256 of its ops, reads,
 * folders and message, independent of JSON key order. An `invalid` error
 * when the input does not parse as a commit.
 */
export function commitPayloadHash(input: UncheckedCommitInput): CoreResult<string> {
  return parseResult(callCore(() => commit_payload_hash(JSON.stringify(input))));
}

/** Unified diff from `oldText` to `newText` with three lines of context; empty when equal. */
export function unifiedDiff(
  oldText: string,
  newText: string,
  oldLabel: string,
  newLabel: string,
): string {
  return callCore(() => unified_diff(oldText, newText, oldLabel, newLabel));
}

/**
 * The payload hash of a `revert` request for idempotency: SHA-256 of its
 * seq, paths (as a set) and message, never equal to a commit's hash.
 */
export function revertPayloadHash(payload: RevertPayload): CoreResult<string> {
  return parseResult(callCore(() => revert_payload_hash(JSON.stringify(payload))));
}

/**
 * Attributes each line of the newest of `versions` (oldest first) to the seq
 * of the version that introduced it (crates/follia-core/src/blame.rs).
 */
export function blameLines(versions: BlameVersion[]): CoreResult<BlameLine[]> {
  return parseResult(callCore(() => blame_lines(JSON.stringify(versions))));
}

/**
 * How many times an `edit` anchor matches in `content`, counted exactly as
 * the `edit` operation counts (crates/follia-core/src/edit.rs): overlapping
 * matches are ambiguous, an empty anchor is 0.
 */
export function editMatchCount(content: string, old: string): number {
  return callCore(() => edit_match_count(content, old));
}

/**
 * Whether `path` has a JSON Schema under the rules file's content
 * (crates/follia-core/src/validation.rs): such files never go live. A rules
 * file that does not parse covers every path.
 */
export function rulesCoverPath(rulesContent: string, path: string): boolean {
  return callCore(() => rules_cover_path(rulesContent, path));
}

// -- live co-editing documents (crates/follia-ydoc) ---------------------------
//
// A session document crosses the boundary as bytes: its encoded state (a
// Yjs v1 update recreating the whole document). Malformed bytes throw a
// plain Error (not a trap).

/** A new session document holding `text`, as its encoded state. */
export function ydocSeed(text: string): Uint8Array {
  return callCore(() => ydoc_seed(text));
}

/** A session document after updates: its encoded state and its text's UTF-8 size. */
export interface YdocApplied {
  state: Uint8Array;
  textBytes: number;
}

/** Applies `updates` in order to `state`; throws when one is malformed. */
export function ydocApply(state: Uint8Array, updates: Uint8Array[]): YdocApplied {
  return callCore(() => {
    const applied = ydoc_apply(state, frameUpdates(updates));
    try {
      return { state: applied.state, textBytes: applied.text_bytes };
    } finally {
      applied.free();
    }
  });
}

/** The text of a session document. */
export function ydocText(state: Uint8Array): string {
  return callCore(() => ydoc_text(state));
}

/** An update turning the document's text into `text` (one minimal replacement). */
export function ydocDiffUpdate(state: Uint8Array, text: string): Uint8Array {
  return callCore(() => ydoc_diff_update(state, text));
}

/** The updates as one buffer, each preceded by its length (little-endian u32). */
function frameUpdates(updates: Uint8Array[]): Uint8Array {
  const total = updates.reduce((sum, update) => sum + 4 + update.length, 0);
  const framed = new Uint8Array(total);
  const view = new DataView(framed.buffer);
  let offset = 0;
  for (const update of updates) {
    view.setUint32(offset, update.length, true);
    framed.set(update, offset + 4);
    offset += 4 + update.length;
  }
  return framed;
}

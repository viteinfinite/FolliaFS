// The only module that touches the follia-core WASM module.
//
// The module is instantiated lazily on first use. If a call traps
// (`WebAssembly.RuntimeError`, e.g. a Rust panic under `panic = "abort"`), the
// instance's memory can no longer be trusted, so it is marked as trapped and
// re-instantiated before the next call; the error is rethrown.

import wasmModule from "./wasm/pkg/follia_wasm_bg.wasm";
import {
  __wbg_reset_state,
  content_hash,
  core_version,
  evaluate_commit,
  initSync,
  normalize_path,
  unified_diff,
} from "./wasm/pkg/follia_wasm.js";
import type {
  Caller,
  CommitInput,
  CommitPlan,
  CoreResult,
  Limits,
  StateView,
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

/** Evaluates a commit against the loaded state. Without `limits`, the core's defaults apply. */
export function evaluateCommit(
  input: CommitInput,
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

/** Unified diff from `oldText` to `newText` with three lines of context; empty when equal. */
export function unifiedDiff(
  oldText: string,
  newText: string,
  oldLabel: string,
  newLabel: string,
): string {
  return callCore(() => unified_diff(oldText, newText, oldLabel, newLabel));
}

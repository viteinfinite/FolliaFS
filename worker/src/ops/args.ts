// Argument checks shared by several operations. Each throws an `invalid`
// error (an OpError) naming the argument.

import { normalizePath, normalizePrefix } from "../core";
import { invalid, OpError } from "../protocol";
import type { NamespaceStore } from "../storage";

/** A normalized file path, or the core's `invalid` error. */
export function normalizedPath(path: string): string {
  const result = normalizePath(path);
  if ("err" in result) {
    throw new OpError(result.err);
  }
  return result.ok;
}

/** A normalized folder prefix ("" for the root), or the core's `invalid` error. */
export function normalizedPrefix(prefix: string): string {
  const result = normalizePrefix(prefix);
  if ("err" in result) {
    throw new OpError(result.err);
  }
  return result.ok;
}

/** An `at_seq`: an integer from 0 to the head seq. */
export function parseAtSeq(store: NamespaceStore, raw: unknown): number {
  const head = store.headSeq();
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > head) {
    throw invalid(`\`at_seq\` must be an integer from 0 to the head seq (${head})`);
  }
  return raw;
}

/** An optional integer argument within [min, max]; `fallback` when it is absent. */
export function integerArg(name: string, raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw invalid(`\`${name}\` must be an integer from ${min} to ${max}`);
  }
  return raw;
}

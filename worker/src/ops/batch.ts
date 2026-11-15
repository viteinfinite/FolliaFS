// `batch { requests }`: several reads and lists in one round trip. Each
// sub-request succeeds or fails on its own; results keep request order. A
// sub-request may carry its own `epoch`, checked like a request's.

import { checkRequestEpoch } from "../epoch";
import { type AuthenticatedCaller, type ErrorBody, invalid, isObject, OpError } from "../protocol";
import type { NamespaceStore } from "../storage";
import { list, type ListResult } from "./list";
import { read, type ReadResult } from "./read";

/** Most sub-requests one `batch` may carry. */
export const MAX_BATCH_REQUESTS = 100;

export type BatchItem = { result: ReadResult | ListResult } | { error: ErrorBody };

export interface BatchResult {
  results: BatchItem[];
}

export function batch(store: NamespaceStore, caller: AuthenticatedCaller, args: Record<string, unknown>): BatchResult {
  const requests = args.requests;
  if (!Array.isArray(requests)) {
    throw invalid("batch needs `requests`: an array of read and list requests");
  }
  if (requests.length > MAX_BATCH_REQUESTS) {
    throw invalid(`batch accepts at most ${MAX_BATCH_REQUESTS} requests`);
  }
  return { results: requests.map((request) => runOne(store, caller, request)) };
}

function runOne(store: NamespaceStore, caller: AuthenticatedCaller, request: unknown): BatchItem {
  try {
    if (isObject(request)) {
      checkRequestEpoch(request, store);
    }
    if (isObject(request) && request.op === "read") {
      return { result: read(store, caller, request) };
    }
    if (isObject(request) && request.op === "list") {
      return { result: list(store, caller, request) };
    }
    throw invalid('batch requests must be {"op": "read", ...} or {"op": "list", ...}');
  } catch (error) {
    if (error instanceof OpError) {
      return { error: error.error };
    }
    throw error;
  }
}

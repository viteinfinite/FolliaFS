// Live co-editing settings and limits (spec "Live co-editing (Yjs)").
//
// The save interval is an optional `meta` key, like the history settings,
// so tests can shorten it per namespace: `live_save_interval_ms` (default
// 15 s, the spec's cadence).

import { metaNumber } from "../history/settings";

export const DEFAULT_SAVE_INTERVAL_MS = 15_000;

/** One update, decoded. A paste of a whole 4 MiB file fits. */
export const MAX_UPDATE_BYTES = 4 * 1024 * 1024 + 64 * 1024;
/** The session's text, in UTF-8 bytes: the core's file limit, so every save can land. */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;
/** The session's encoded document (text plus Yjs metadata): under the 8 MB row limit. */
export const MAX_STATE_BYTES = 6 * 1024 * 1024;
/** Updates stored between compactions; beyond that they are compacted on receipt. */
export const MAX_PENDING_UPDATES = 200;
/** Editors of one file. */
export const MAX_EDITORS_PER_PATH = 16;
/** Files one socket can have open for editing. */
export const MAX_OPEN_PER_CONNECTION = 8;

export function saveIntervalMs(sql: SqlStorage): number {
  return metaNumber(sql, "live_save_interval_ms", DEFAULT_SAVE_INTERVAL_MS);
}

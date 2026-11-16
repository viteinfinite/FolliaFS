// History settings and state, kept in `meta` (spec "Concepts and data
// model" → limits: 30 days of history, a 2 GB budget, a minimum floor age
// of 1 hour that outranks the budget).
//
// Settings are optional `meta` keys with the spec's defaults, so tests (and
// later an admin op) can change them per namespace without a migration:
//
// - `history_retention_ms`: commits older than this fall below the floor;
// - `history_budget_bytes`: the database size above which the floor moves
//   further (seeded at 2 GiB by schema version 1);
// - `history_min_floor_age_ms`: the floor never passes a commit younger
//   than this, whatever the budget says;
// - `history_prune_interval_ms`: the floor moves for retention at most
//   this often, so a busy namespace is not woken for every commit that
//   turns 30 days old.
//
// State (written by the pruning alarm only):
//
// - `history_floor_seq`: commits below it may be gone; the state at the
//   floor is always readable. Never moves backwards.
// - `history_pruned_floor_seq`: the floor up to which pruning has finished;
//   below `history_floor_seq` while batches remain.
// - `history_advanced_at`: when the floor last moved.
// - `history_budget_full`: "1" while the database is over budget and the
//   floor cannot move further (see budget.ts).

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const DEFAULT_RETENTION_MS = 30 * DAY_MS;
export const DEFAULT_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_MIN_FLOOR_AGE_MS = HOUR_MS;
export const DEFAULT_PRUNE_INTERVAL_MS = HOUR_MS;

export interface HistorySettings {
  retentionMs: number;
  budgetBytes: number;
  minFloorAgeMs: number;
  pruneIntervalMs: number;
}

export interface HistoryState {
  floorSeq: number;
  prunedFloorSeq: number;
  advancedAt: number;
  budgetFull: boolean;
}

export function readHistorySettings(sql: SqlStorage): HistorySettings {
  return {
    retentionMs: metaNumber(sql, "history_retention_ms", DEFAULT_RETENTION_MS),
    budgetBytes: metaNumber(sql, "history_budget_bytes", DEFAULT_BUDGET_BYTES),
    minFloorAgeMs: metaNumber(sql, "history_min_floor_age_ms", DEFAULT_MIN_FLOOR_AGE_MS),
    pruneIntervalMs: metaNumber(sql, "history_prune_interval_ms", DEFAULT_PRUNE_INTERVAL_MS),
  };
}

export function readHistoryState(sql: SqlStorage): HistoryState {
  return {
    floorSeq: metaNumber(sql, "history_floor_seq", 0),
    prunedFloorSeq: metaNumber(sql, "history_pruned_floor_seq", 0),
    advancedAt: metaNumber(sql, "history_advanced_at", 0),
    budgetFull: metaNumber(sql, "history_budget_full", 0) === 1,
  };
}

/** Moves the floor forward, never backwards. */
export function writeFloor(sql: SqlStorage, floorSeq: number, now: number): void {
  const current = metaNumber(sql, "history_floor_seq", 0);
  if (floorSeq <= current) {
    return;
  }
  writeMeta(sql, "history_floor_seq", floorSeq);
  writeMeta(sql, "history_advanced_at", now);
}

export function writePrunedFloor(sql: SqlStorage, floorSeq: number): void {
  writeMeta(sql, "history_pruned_floor_seq", floorSeq);
}

export function writeBudgetFull(sql: SqlStorage, full: boolean): void {
  writeMeta(sql, "history_budget_full", full ? 1 : 0);
}

/** A numeric `meta` value; `fallback` when the key is missing or not a number. */
export function metaNumber(sql: SqlStorage, key: string, fallback: number): number {
  const rows = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray();
  if (rows.length === 0) {
    return fallback;
  }
  const value = Number(rows[0].value);
  return Number.isFinite(value) ? value : fallback;
}

function writeMeta(sql: SqlStorage, key: string, value: number): void {
  sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
}

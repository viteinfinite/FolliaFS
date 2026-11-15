// History pruning on the multiplexed alarm (spec "Architecture" → one
// alarm, armed only when there is work).
//
// When it is due:
// - now, while a pruning batch is left (the floor moved past what was
//   pruned, or blob candidates wait), or while the budget mark is stale
//   (set but the database is back under budget, or not set but the
//   database is over budget and the floor cannot move);
// - when the first commit above the floor turns older than the retention,
//   but no sooner than the prune interval after the floor last moved;
// - while over budget, when that commit turns older than the minimum floor
//   age (the floor moves at most one budget step per run, then the size is
//   measured again).
// A namespace without commits above its floor has no pruning work.
//
// Each run moves the floor (never backwards), prunes one bounded batch
// below it in the alarm's transaction, then updates the budget mark.

import type { AlarmTask } from "../alarm";
import { canMoveForBudget, firstCommitAbove, targetFloor } from "./floor";
import { hasBlobCandidates, pruneBatch } from "./prune";
import {
  type HistorySettings,
  type HistoryState,
  readHistorySettings,
  readHistoryState,
  writeBudgetFull,
  writeFloor,
  writePrunedFloor,
} from "./settings";

export const historyPruningTask: AlarmTask = {
  name: "history pruning",
  nextDue: nextPruningTime,
  run: runPruning,
};

function nextPruningTime(sql: SqlStorage, now: number): number | null {
  const settings = readHistorySettings(sql);
  const state = readHistoryState(sql);
  if (hasBatchLeft(sql, state) || budgetMarkIsStale(sql, settings, state, now)) {
    return now;
  }
  const next = firstCommitAbove(sql, state.floorSeq);
  if (next === undefined) {
    return null;
  }
  const byRetention = Math.max(next.created_at + settings.retentionMs, state.advancedAt + settings.pruneIntervalMs);
  if (sql.databaseSize > settings.budgetBytes) {
    return Math.min(byRetention, next.created_at + settings.minFloorAgeMs);
  }
  return byRetention;
}

function runPruning(sql: SqlStorage, now: number): void {
  const settings = readHistorySettings(sql);
  const before = readHistoryState(sql);
  const floor = targetFloor(sql, {
    floorSeq: before.floorSeq,
    now,
    retentionMs: settings.retentionMs,
    minFloorAgeMs: settings.minFloorAgeMs,
    overBudget: sql.databaseSize > settings.budgetBytes,
  });
  writeFloor(sql, floor, now);

  const outcome = pruneBatch(sql, floor);
  if (outcome.done) {
    writePrunedFloor(sql, floor);
  }
  const after = readHistoryState(sql);
  writeBudgetFull(sql, budgetCannotBeMet(sql, settings, after, now));
}

/** True while rows below the floor (or blob candidates) wait to be pruned. */
function hasBatchLeft(sql: SqlStorage, state: HistoryState): boolean {
  return state.prunedFloorSeq < state.floorSeq || hasBlobCandidates(sql);
}

/**
 * True when the database is over budget, nothing is left to prune, and the
 * floor cannot move: the minimum floor age outranks the budget.
 */
function budgetCannotBeMet(sql: SqlStorage, settings: HistorySettings, state: HistoryState, now: number): boolean {
  return (
    sql.databaseSize > settings.budgetBytes &&
    !hasBatchLeft(sql, state) &&
    !canMoveForBudget(sql, state.floorSeq, now, settings.minFloorAgeMs)
  );
}

/** True when the budget mark no longer says what `budgetCannotBeMet` would. */
function budgetMarkIsStale(sql: SqlStorage, settings: HistorySettings, state: HistoryState, now: number): boolean {
  return state.budgetFull !== budgetCannotBeMet(sql, settings, state, now);
}

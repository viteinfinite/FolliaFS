// Where the history floor should be (spec "Concepts and data model" →
// limits).
//
// - Retention: the floor follows the newest commit older than the
//   retention (30 days by default).
// - Budget: while the database is over its budget, the floor moves further,
//   by at most BUDGET_STEP_COMMITS per alarm run so that it overshoots the
//   budget by little: the size is measured again after each batch.
// - Minimum floor age: the floor never passes a commit younger than the
//   minimum floor age (1 hour by default), whatever the budget says.
// - The floor never moves backwards.
//
// Commit times only grow with seqs (the commit path never records a time
// earlier than the head's, src/ops/commit.ts), so "the newest commit older
// than T" is the commit just before the first one younger than T. Commits
// above the floor are never pruned, so their seqs have no gaps.

/** How many commits one alarm run may move the floor past retention, for the budget. */
export const BUDGET_STEP_COMMITS = 100;

/** The first commit above `seq`, if any. */
export function firstCommitAbove(sql: SqlStorage, seq: number): { seq: number; created_at: number } | undefined {
  const rows = sql
    .exec<{ seq: number; created_at: number }>(
      "SELECT seq, created_at FROM commits WHERE seq > ? ORDER BY seq LIMIT 1",
      seq,
    )
    .toArray();
  return rows.length === 0 ? undefined : rows[0];
}

/**
 * The newest seq above `fromSeq` whose commit is at or before `cutoff`
 * (ms), or `fromSeq` when there is none. Reads the commits it skips, which
 * are the ones about to fall below the floor.
 */
export function newestCommitAtOrBefore(sql: SqlStorage, fromSeq: number, cutoff: number): number {
  const firstYounger = sql
    .exec<{ seq: number }>(
      "SELECT seq FROM commits WHERE seq > ? AND created_at > ? ORDER BY seq LIMIT 1",
      fromSeq,
      cutoff,
    )
    .toArray();
  if (firstYounger.length > 0) {
    return Math.max(fromSeq, firstYounger[0].seq - 1);
  }
  const head = sql.exec<{ head: number }>("SELECT COALESCE(MAX(seq), 0) AS head FROM commits").one().head;
  return Math.max(fromSeq, head);
}

/**
 * Like `newestCommitAtOrBefore`, but looks at most `steps` commits past
 * `fromSeq`, so it reads at most that many rows.
 */
function newestWithinSteps(sql: SqlStorage, fromSeq: number, cutoff: number, steps: number): number {
  const newest = sql
    .exec<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM commits WHERE seq > ? AND seq <= ? AND created_at <= ?",
      fromSeq,
      fromSeq + steps,
      cutoff,
    )
    .one().seq;
  return newest ?? fromSeq;
}

export interface FloorInputs {
  floorSeq: number;
  now: number;
  retentionMs: number;
  minFloorAgeMs: number;
  /** True while the database is over its budget. */
  overBudget: boolean;
}

/** The floor this alarm run moves to: never below the current one. */
export function targetFloor(sql: SqlStorage, inputs: FloorInputs): number {
  const minAgeCutoff = inputs.now - inputs.minFloorAgeMs;
  let target = newestCommitAtOrBefore(sql, inputs.floorSeq, inputs.now - inputs.retentionMs);
  // The minimum floor age outranks everything. With the usual settings
  // (retention longer than the minimum age) retention never reaches it.
  if (inputs.retentionMs < inputs.minFloorAgeMs) {
    target = Math.min(target, newestCommitAtOrBefore(sql, inputs.floorSeq, minAgeCutoff));
  }
  if (inputs.overBudget) {
    target = newestWithinSteps(sql, target, minAgeCutoff, BUDGET_STEP_COMMITS);
  }
  return target;
}

/** True when a commit above the floor is old enough to fall below it for the budget. */
export function canMoveForBudget(sql: SqlStorage, floorSeq: number, now: number, minFloorAgeMs: number): boolean {
  const next = firstCommitAbove(sql, floorSeq);
  return next !== undefined && next.created_at <= now - minFloorAgeMs;
}

// The namespace history budget (spec "Concepts and data model" → limits:
// "when the budget cannot be met, writes are refused with `too_large`").
//
// The pruning alarm marks the budget full (`history_budget_full`) when the
// database is still over budget after pruning everything it may: the floor
// is at the minimum floor age and no batch is left. While it is marked and
// the database is still over budget, a commit is refused when it would
// store content that is not stored yet (a new blob). Everything else still
// commits, since it adds no content bytes: deletes, moves, writes of
// content that already exists (a revert restores stored content), and
// edits that produce existing content. Those are what an owner needs to get
// back under budget.
//
// The size is the SQLite database size (`ctx.storage.sql.databaseSize`),
// which shrinks when rows are deleted.

import { tooLarge } from "../protocol";
import type { CommitPlan } from "../types";
import { readHistorySettings, readHistoryState } from "./settings";

/** Throws `too_large` when the budget is full and the plan stores new content. */
export function checkHistoryBudget(sql: SqlStorage, plan: CommitPlan): void {
  if (!readHistoryState(sql).budgetFull) {
    return;
  }
  const { budgetBytes } = readHistorySettings(sql);
  if (sql.databaseSize <= budgetBytes) {
    return;
  }
  for (const change of plan.changes) {
    if (change.kind.type === "upsert" && !blobExists(sql, change.kind.content_hash)) {
      throw tooLarge(
        `the namespace history budget is full (${budgetBytes} bytes, history kept down to the minimum floor age): ` +
          "commits that store new content are refused; deletes and reverts still work",
      );
    }
  }
}

function blobExists(sql: SqlStorage, hash: string): boolean {
  return sql.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).toArray().length > 0;
}

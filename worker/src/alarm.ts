// The Durable Object's single alarm, shared by every task that needs a timer
// (spec "Architecture" → one alarm, multiplexed). Each task says when it next
// has work; the alarm is set to the earliest of those times, and only when
// some task has work.
//
// Adding a task (coalesced purges) means adding one entry to ALARM_TASKS.

import { historyPruningTask } from "./history/task";
import { deleteExpired, earliestExpiry } from "./idempotency";
import { leaseExpiryTask } from "./leases/expiry";
import type { LiveDocs } from "./live/docs";
import { liveSaveTask } from "./live/task";
import type { Outgoing } from "./outbox";
import type { NamespaceStore } from "./storage";

/**
 * What tasks report for the namespace to act on once their transactions
 * have committed (they cannot reach sockets themselves).
 */
export interface AlarmEffects {
  /** Paths whose leases ended: subscribers get `lease_released`. */
  releasedLeases: string[];
  /** Commits made by a task (live session saves) and frames for live editors, in order. */
  outbox: Outgoing[];
}

/** What a task may need beyond SQL: the commit path and the live documents. */
export interface AlarmDeps {
  storage: DurableObjectStorage;
  store: NamespaceStore;
  docs: LiveDocs;
}

export interface AlarmTask {
  name: string;
  /** When the task next has work (ms since the Unix epoch), or null when it has none. */
  nextDue(sql: SqlStorage, now: number): number | null;
  /** Does the work due at `now`. Synchronous; runs in its own transaction. */
  run(sql: SqlStorage, now: number, effects: AlarmEffects, deps: AlarmDeps): void;
}

export const ALARM_TASKS: AlarmTask[] = [
  { name: "idempotency expiry", nextDue: earliestExpiry, run: deleteExpired },
  leaseExpiryTask,
  historyPruningTask,
  liveSaveTask,
];

/** The earliest time any task has work, or null when none has. */
export function nextAlarmTime(sql: SqlStorage, now: number, tasks: AlarmTask[] = ALARM_TASKS): number | null {
  let earliest: number | null = null;
  for (const task of tasks) {
    const due = task.nextDue(sql, now);
    if (due !== null && (earliest === null || due < earliest)) {
      earliest = due;
    }
  }
  return earliest;
}

/**
 * Sets the alarm for the next task's work. Does nothing when no task has
 * work, or when the alarm is already set at or before that time.
 */
export async function armAlarm(storage: DurableObjectStorage, tasks: AlarmTask[] = ALARM_TASKS): Promise<void> {
  const due = nextAlarmTime(storage.sql, Date.now(), tasks);
  if (due === null) {
    return;
  }
  const current = await storage.getAlarm();
  if (current === null || current > due) {
    await storage.setAlarm(due);
  }
}

/** Runs every task whose work is due at `now`; returns what they report. */
export function runDueTasks(deps: AlarmDeps, now: number, tasks: AlarmTask[] = ALARM_TASKS): AlarmEffects {
  const { storage } = deps;
  const effects: AlarmEffects = { releasedLeases: [], outbox: [] };
  for (const task of tasks) {
    const due = task.nextDue(storage.sql, now);
    if (due !== null && due <= now) {
      storage.transactionSync(() => task.run(storage.sql, now, effects, deps));
    }
  }
  return effects;
}

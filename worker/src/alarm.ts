// The Durable Object's single alarm, shared by every task that needs a timer
// (spec "Architecture" → one alarm, multiplexed). Each task says when it next
// has work; the alarm is set to the earliest of those times, and only when
// some task has work.
//
// Adding a task (lease expiry, the Yjs save, history pruning) means adding
// one entry to ALARM_TASKS.

import { deleteExpired, earliestExpiry } from "./idempotency";

export interface AlarmTask {
  name: string;
  /** When the task next has work (ms since the Unix epoch), or null when it has none. */
  nextDue(sql: SqlStorage): number | null;
  /** Does the work due at `now`. Synchronous; runs in its own transaction. */
  run(sql: SqlStorage, now: number): void;
}

export const ALARM_TASKS: AlarmTask[] = [
  { name: "idempotency expiry", nextDue: earliestExpiry, run: deleteExpired },
];

/** The earliest time any task has work, or null when none has. */
export function nextAlarmTime(sql: SqlStorage, tasks: AlarmTask[] = ALARM_TASKS): number | null {
  let earliest: number | null = null;
  for (const task of tasks) {
    const due = task.nextDue(sql);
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
  const due = nextAlarmTime(storage.sql, tasks);
  if (due === null) {
    return;
  }
  const current = await storage.getAlarm();
  if (current === null || current > due) {
    await storage.setAlarm(due);
  }
}

/** Runs every task whose work is due at `now`. */
export function runDueTasks(storage: DurableObjectStorage, now: number, tasks: AlarmTask[] = ALARM_TASKS): void {
  for (const task of tasks) {
    const due = task.nextDue(storage.sql);
    if (due !== null && due <= now) {
      storage.transactionSync(() => task.run(storage.sql, now));
    }
  }
}

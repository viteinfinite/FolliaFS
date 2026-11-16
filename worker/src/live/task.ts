// The live session save on the multiplexed alarm (spec "Live co-editing"
// point 4): armed only while a session has unsaved updates, due one save
// interval (15 s by default) after the first unsaved update. Each run
// saves the sessions that are due, then ends those left with fewer than
// two editors (a save that failed at teardown kept them).

import type { AlarmTask } from "../alarm";
import { saveSession, settle } from "./sessions";
import { saveIntervalMs } from "./settings";
import { allSessions, earliestDirty } from "./store";

export const liveSaveTask: AlarmTask = {
  name: "live session save",
  nextDue: (sql) => {
    const earliest = earliestDirty(sql);
    return earliest === null ? null : earliest + saveIntervalMs(sql);
  },
  run: (sql, now, effects, deps) => {
    const interval = saveIntervalMs(sql);
    const ctx = { ...deps, outbox: effects.outbox, now };
    for (const session of allSessions(sql)) {
      if (session.dirty_since !== null && session.dirty_since + interval <= now && saveSession(ctx, session)) {
        settle(ctx, session.path);
      }
    }
  },
};

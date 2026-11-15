// Lease expiry on the multiplexed alarm: due when the next lease expires,
// so the alarm is armed only while leases exist. Expired leases are deleted
// and their paths reported, so subscribers get `lease_released`. Leases
// bound to connections that no longer exist go too.

import type { AlarmEffects, AlarmTask } from "../alarm";
import { earliestLeaseExpiry, takeExpiredLeases, takeOrphanedLeases } from "./store";

export const leaseExpiryTask: AlarmTask = {
  name: "lease expiry",
  nextDue: (sql) => earliestLeaseExpiry(sql),
  run: (sql: SqlStorage, now: number, effects: AlarmEffects) => {
    const paths = [...takeExpiredLeases(sql, now), ...takeOrphanedLeases(sql, now)];
    effects.releasedLeases.push(...paths);
  },
};

import { describe, expect, it } from "vitest";

import {
  type Base,
  beginSave,
  edited,
  halt,
  IDLE_MS,
  initialState,
  isDirty,
  MAX_INTERVAL_MS,
  nextSaveAt,
  rebased,
  remoteVersion,
  saveConflicted,
  saveLost,
  saveRefused,
  saveSucceeded,
} from "../src/logic/autosave";

const base: Base = { version: 5, exists: true, content: "v5 text", hash: "h5", epoch: 1 };
let keys = 0;
const newKey = () => `key-${++keys}`;

describe("autosave timing", () => {
  it("saves nothing while clean", () => {
    const state = initialState(base);
    expect(isDirty(state)).toBe(false);
    expect(nextSaveAt(state)).toBeNull();
  });

  it("saves after a pause in typing", () => {
    const state = edited(initialState(base), "v5 text!", 1000);
    expect(nextSaveAt(state)).toBe(1000 + IDLE_MS);
  });

  it("saves at least every MAX_INTERVAL_MS while typing goes on", () => {
    let state = initialState(base);
    for (let now = 0; now <= 6000; now += 500) {
      state = edited(state, `v5 text ${now}`, now);
    }
    expect(nextSaveAt(state)).toBe(MAX_INTERVAL_MS);
  });

  it("stops being dirty when the text goes back to the base", () => {
    const state = edited(edited(initialState(base), "x", 0), "v5 text", 100);
    expect(isDirty(state)).toBe(false);
    expect(nextSaveAt(state)).toBeNull();
  });
});

describe("saving", () => {
  it("sends the text with expect = the base version, then moves the base", () => {
    const typed = edited(initialState(base), "v6 text", 0);
    const { state, attempt } = beginSave(typed, newKey);
    expect(attempt).toMatchObject({ expect: 5, epoch: 1, content: "v6 text" });
    expect(nextSaveAt(state)).toBeNull(); // one save at a time

    const saved = saveSucceeded(state, attempt, 6, "h6", 2000);
    expect(saved.base).toEqual({ version: 6, exists: true, content: "v6 text", hash: "h6", epoch: 1 });
    expect(isDirty(saved)).toBe(false);
  });

  it("never sends expect 'any': a deleted base is recreated with 'absent'", () => {
    const deletedBase: Base = { version: 7, exists: false, content: "", hash: null, epoch: 1 };
    const state = rebased(deletedBase, "mine", 0, true);
    expect(beginSave(state, newKey).attempt.expect).toBe("absent");
  });

  it("keeps text typed during a save dirty and saves it next", () => {
    const started = beginSave(edited(initialState(base), "one", 0), newKey);
    const typing = edited(started.state, "one two", 100);
    const saved = saveSucceeded(typing, started.attempt, 6, "h6", 200);
    expect(saved.base.content).toBe("one");
    expect(isDirty(saved)).toBe(true);
    expect(nextSaveAt(saved)).toBe(100 + IDLE_MS);
    expect(beginSave(saved, newKey).attempt).toMatchObject({ expect: 6, content: "one two" });
  });

  it("resends a save whose reply was lost with the same key and payload, before newer text", () => {
    const started = beginSave(edited(initialState(base), "one", 0), newKey);
    const lost = saveLost(started.state, started.attempt, 1000);
    expect(nextSaveAt(lost)).toBe(2000);
    const typedMore = edited(lost, "one two", 1500);
    const retry = beginSave(typedMore, newKey);
    expect(retry.attempt).toEqual(started.attempt);

    const lostAgain = saveLost(retry.state, retry.attempt, 3000);
    expect(nextSaveAt(lostAgain)).toBe(3000 + 2000);
  });

  it("does not resend content the server refused until the text changes", () => {
    const started = beginSave(edited(initialState(base), "{bad json", 0), newKey);
    const refused = saveRefused(started.state, started.attempt);
    expect(isDirty(refused)).toBe(true);
    expect(nextSaveAt(refused)).toBeNull();
    const fixed = edited(refused, "{}", 5000);
    expect(nextSaveAt(fixed)).toBe(5000 + IDLE_MS);
  });

  it("halts on a conflict until rebased", () => {
    const started = beginSave(edited(initialState(base), "mine", 0), newKey);
    const conflicted = saveConflicted(started.state);
    expect(conflicted.halted).toBe(true);
    expect(nextSaveAt(edited(conflicted, "mine more", 100))).toBeNull();
  });
});

describe("remote versions", () => {
  it("ignores versions not newer than the base (our own save echoed back)", () => {
    expect(remoteVersion(initialState(base), 5)).toBe("ignore");
    expect(remoteVersion(initialState(base), 4)).toBe("ignore");
  });

  it("reloads when clean, opens the conflict when dirty", () => {
    expect(remoteVersion(initialState(base), 6)).toBe("reload");
    expect(remoteVersion(edited(initialState(base), "mine", 0), 6)).toBe("conflict");
  });

  it("waits while a save is unresolved: the commit may be our own", () => {
    const started = beginSave(edited(initialState(base), "mine", 0), newKey);
    expect(remoteVersion(started.state, 6)).toBe("wait");
    const lost = saveLost(started.state, started.attempt, 0);
    expect(remoteVersion(lost, 6)).toBe("wait");
    // Our save turned out to be version 6: the frame is ignored.
    const saved = saveSucceeded(started.state, started.attempt, 6, "h6", 0);
    expect(remoteVersion(saved, 6)).toBe("ignore");
  });
});

describe("rebased", () => {
  it("keeps my text on the new base and saves it at once when asked", () => {
    const theirs: Base = { version: 8, exists: true, content: "theirs", hash: "h8", epoch: 1 };
    const state = rebased(theirs, "mine", 10_000, true);
    expect(state.halted).toBe(false);
    expect(nextSaveAt(state)).toBeLessThanOrEqual(10_000);
    expect(beginSave(state, newKey).attempt).toMatchObject({ expect: 8, content: "mine" });
  });

  it("is clean after taking theirs", () => {
    const theirs: Base = { version: 8, exists: true, content: "theirs", hash: "h8", epoch: 1 };
    const state = rebased(theirs, "theirs", 0);
    expect(isDirty(state)).toBe(false);
    expect(nextSaveAt(halt(state))).toBeNull();
  });
});

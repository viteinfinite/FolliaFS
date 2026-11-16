// Live co-editing in the browser: the textarea ↔ Y.Text binding
// (src/logic/text-binding.ts), the session document with its confirmed
// copy (src/logic/live-doc.ts) and the handoff decisions
// (src/logic/handoff.ts).

import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import { type AutosaveState, beginSave, edited, initialState, saveLost } from "../src/logic/autosave";
import { baseAfterSession, joinDecision } from "../src/logic/handoff";
import { fromBase64, LiveDoc, TEXT_NAME, textOfState, toBase64 } from "../src/logic/live-doc";
import { applyChange, type Delta, mapThroughDelta, textDiff } from "../src/logic/text-binding";

/** A session document as the server seeds it. */
function seeded(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText(TEXT_NAME).insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function session(text: string, version = 7) {
  return { session_id: "s1", base_version: version, state: seeded(text) };
}

describe("textDiff", () => {
  it("finds one minimal replacement", () => {
    expect(textDiff("abc", "abc")).toBeNull();
    expect(textDiff("hello world", "hello brave world")).toEqual({ index: 6, remove: 0, insert: "brave " });
    expect(textDiff("caffè latte", "caffè")).toEqual({ index: 5, remove: 6, insert: "" });
    expect(textDiff("aaa", "aa")).toEqual({ index: 2, remove: 1, insert: "" });
  });

  it("counts UTF-16 units and never splits a surrogate pair", () => {
    // 😀 and 😁 share their high surrogate: the whole emoji is replaced.
    expect(textDiff("x😀y", "x😁y")).toEqual({ index: 1, remove: 2, insert: "😁" });
    // After an emoji, offsets count 2 units for it.
    expect(textDiff("🎻a", "🎻b")).toEqual({ index: 2, remove: 1, insert: "b" });
    expect(textDiff("é", "è")).toEqual({ index: 0, remove: 1, insert: "è" });
  });

  it("round-trips through applyChange on mixed text", () => {
    const pairs = [
      ["Caffè ☕ e 🎻\n", "Caffè ☕ e 🎻🎻\n"],
      ["", "nuovo 🎻"],
      ["🎻🎻🎻", "🎻🎻"],
      ["a😀b😀c", "a😀c"],
    ];
    for (const [before, after] of pairs) {
      const change = textDiff(before, after);
      expect(change === null ? before : applyChange(before, change)).toBe(after);
    }
  });
});

describe("mapThroughDelta", () => {
  const delta = (...ops: Delta) => ops;

  it("moves an offset after an insertion or deletion before it", () => {
    expect(mapThroughDelta(10, delta({ retain: 2 }, { insert: "abc" }))).toBe(13);
    expect(mapThroughDelta(10, delta({ retain: 2 }, { delete: 3 }))).toBe(7);
    expect(mapThroughDelta(1, delta({ retain: 2 }, { insert: "abc" }))).toBe(1);
  });

  it("collapses an offset inside deleted text to the deletion, and keeps it before text inserted at it", () => {
    expect(mapThroughDelta(4, delta({ retain: 2 }, { delete: 5 }))).toBe(2);
    expect(mapThroughDelta(2, delta({ retain: 2 }, { insert: "x" }))).toBe(2);
  });
});

describe("LiveDoc", () => {
  it("turns textarea edits into updates another editor merges, with concurrent edits", () => {
    const state = seeded("La Follia\n");
    const mine = new LiveDoc({ session_id: "s1", base_version: 1, state });
    const theirs = new LiveDoc({ session_id: "s1", base_version: 1, state });
    mine.setLocalText("Corelli: La Follia\n");
    theirs.setLocalText("La Follia\nVivaldi\n");
    const fromMine = mine.takeOutgoing();
    const fromTheirs = theirs.takeOutgoing();
    if (fromMine === null || fromTheirs === null) throw new Error("no update");
    const delta = mine.applyRemote(fromTheirs);
    theirs.applyRemote(fromMine);
    expect(mine.text()).toBe("Corelli: La Follia\nVivaldi\n");
    expect(theirs.text()).toBe(mine.text());
    // The remote insertion came after my cursor at 9: it stays.
    expect(mapThroughDelta(9, delta)).toBe(9);
  });

  it("merges pending edits into one update and sends one at a time", () => {
    const doc = new LiveDoc(session("abc"));
    doc.setLocalText("abcd");
    doc.setLocalText("abcde");
    const first = doc.takeOutgoing();
    expect(first).not.toBeNull();
    doc.setLocalText("abcdef");
    expect(doc.takeOutgoing()).toBeNull(); // one in flight
    doc.acknowledged();
    expect(doc.hasUnconfirmed()).toBe(true);
    expect(doc.takeOutgoing()).not.toBeNull();
    doc.acknowledged();
    expect(doc.hasUnconfirmed()).toBe(false);
    expect(doc.confirmedText()).toBe("abcdef");
  });

  it("knows what the server confirmed: unacknowledged typing is not in it", () => {
    const start = session("abc");
    const doc = new LiveDoc(start);
    const peer = new LiveDoc(start);
    doc.setLocalText("abc!");
    doc.takeOutgoing();
    doc.acknowledged();
    peer.setLocalText("xabc");
    const relayed = peer.takeOutgoing();
    if (relayed === null) throw new Error("no update");
    doc.applyRemote(relayed);
    doc.setLocalText("xabc! typed");
    doc.takeOutgoing(); // in flight when the session ends
    expect(doc.text()).toBe("xabc! typed");
    expect(doc.confirmedText()).toBe("xabc!");
    // Lost with the connection: sent again first.
    doc.unacknowledged();
    expect(doc.hasUnconfirmed()).toBe(true);
  });

  it("resyncs with the same session after a reconnect, sending what the server lacks", () => {
    const state = seeded("one\n");
    const doc = new LiveDoc({ session_id: "s1", base_version: 1, state });
    const server = new Y.Doc();
    Y.applyUpdate(server, state);
    // Our edit was lost with the connection; meanwhile another editor typed.
    doc.setLocalText("one\nmine\n");
    doc.takeOutgoing();
    doc.unacknowledged();
    server.getText(TEXT_NAME).insert(0, "theirs\n");
    const delta = doc.resync(Y.encodeStateAsUpdate(server));
    expect(doc.text()).toBe("theirs\none\nmine\n");
    expect(mapThroughDelta(0, delta)).toBe(0);
    const missing = doc.takeOutgoing();
    if (missing === null) throw new Error("nothing to send");
    Y.applyUpdate(server, missing);
    expect(server.getText(TEXT_NAME).toString()).toBe("theirs\none\nmine\n");
  });

  it("takes a server-made update (an agent's write) while the user has unsent typing, keeping the typing and the cursor", () => {
    const seed = "Caffè ☕ e 🎻: variazioni.\n";
    const state = seeded(seed);
    const doc = new LiveDoc({ session_id: "s1", base_version: 2, state });
    // The user types at the end; the update is not sent yet. The cursor is after it.
    doc.setLocalText(`${seed}Corelli`);
    const cursor = doc.text().length;

    // The server turns the saved text into the agent's text with one minimal
    // replacement, as crates/follia-ydoc `diff_update` does.
    const server = new Y.Doc();
    Y.applyUpdate(server, state);
    const agentText = seed.replace("variazioni", "variations 🎻");
    const before = Y.encodeStateVector(server);
    const change = textDiff(seed, agentText);
    if (change === null) throw new Error("no change");
    server.transact(() => {
      server.getText(TEXT_NAME).delete(change.index, change.remove);
      server.getText(TEXT_NAME).insert(change.index, change.insert);
    });
    const update = Y.encodeStateAsUpdate(server, before);

    const delta = doc.applyRemote(update);
    expect(doc.text()).toBe(`${agentText}Corelli`);
    // The cursor moves by what changed before it, and stays after the typing.
    expect(mapThroughDelta(cursor, delta)).toBe(doc.text().length);
    // A cursor before the change does not move.
    expect(mapThroughDelta(3, delta)).toBe(3);
    // The server has the agent's text, not the unsent typing...
    expect(doc.confirmedText()).toBe(agentText);
    expect(doc.hasUnconfirmed()).toBe(true);
    // ...which is still sent, and merges on the server after the agent's update.
    const outgoing = doc.takeOutgoing();
    if (outgoing === null) throw new Error("the typing was dropped");
    Y.applyUpdate(server, outgoing);
    expect(server.getText(TEXT_NAME).toString()).toBe(`${agentText}Corelli`);
    doc.acknowledged();
    expect(doc.confirmedText()).toBe(`${agentText}Corelli`);
  });

  it("maps a selection inside text an outside write replaced to where the replacement starts", () => {
    const state = seeded("one two three");
    const doc = new LiveDoc({ session_id: "s1", base_version: 1, state });
    const server = new Y.Doc();
    Y.applyUpdate(server, state);
    const before = Y.encodeStateVector(server);
    server.transact(() => {
      server.getText(TEXT_NAME).delete(4, 3);
      server.getText(TEXT_NAME).insert(4, "2");
    });
    const delta = doc.applyRemote(Y.encodeStateAsUpdate(server, before));
    expect(doc.text()).toBe("one 2 three");
    // A selection of "two" collapses to its start; the end of the text follows the shrink.
    expect([mapThroughDelta(4, delta), mapThroughDelta(7, delta)]).toEqual([4, 4]);
    expect(mapThroughDelta(13, delta)).toBe(11);
  });

  it("encodes states for frames and reads their text", () => {
    const state = seeded("Caffè ☕ e 🎻\n");
    expect(fromBase64(toBase64(state))).toEqual(state);
    expect(textOfState(state)).toBe("Caffè ☕ e 🎻\n");
  });
});

describe("joinDecision", () => {
  const base = { version: 7, exists: true, content: "v7 text\n", hash: "h7", epoch: 1 };
  const offered = { base_version: 7, text: "v7 text\n" };

  function typed(state: AutosaveState, text: string): AutosaveState {
    return edited(state, text, 1000);
  }

  it("joins at once with nothing unsaved", () => {
    expect(joinDecision(initialState(base), false, offered)).toBe("join");
    // Even on an older version: there is nothing to lose, the session's text is loaded.
    expect(joinDecision(initialState({ ...base, version: 6 }), false, offered)).toBe("join");
  });

  it("sends unsaved changes as an update when they are based on the session's document", () => {
    expect(joinDecision(typed(initialState(base), "v7 text\nmine\n"), false, offered)).toBe("join_with_changes");
  });

  it("shows the conflict view first for unsaved changes on an older version, or a different document", () => {
    const old = typed(initialState({ ...base, version: 6, content: "v6\n" }), "v6\nmine\n");
    expect(joinDecision(old, false, offered)).toBe("conflict");
    const moved = typed(initialState(base), "v7 text\nmine\n");
    expect(joinDecision(moved, false, { base_version: 7, text: "v7 text\nalready typed by someone\n" })).toBe("conflict");
    expect(joinDecision(initialState(base), true, offered)).toBe("conflict");
  });

  it("waits for an unresolved save: it may end the session itself", () => {
    const saving = beginSave(typed(initialState(base), "v7 text\nmine\n"), () => "k").state;
    expect(joinDecision(saving, false, offered)).toBe("wait");
    const lost = saveLost(saving, saving.inFlight!, 2000);
    expect(joinDecision(lost, false, offered)).toBe("wait");
  });
});

describe("baseAfterSession", () => {
  it("continues on the saved version with the confirmed text, or on a deletion", () => {
    expect(baseAfterSession(9, "saved\n", false, "h9", 1)).toEqual({ version: 9, exists: true, content: "saved\n", hash: "h9", epoch: 1 });
    expect(baseAfterSession(10, "saved\n", true, null, 1)).toEqual({ version: 10, exists: false, content: "", hash: null, epoch: 1 });
  });
});

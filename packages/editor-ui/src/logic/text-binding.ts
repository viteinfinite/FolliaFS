// Binding the editor's <textarea> to a Yjs text (spec "Live co-editing"):
// every input becomes one minimal replacement, and every remote change
// moves the cursor through what it changed. Offsets are UTF-16 code units,
// like JavaScript strings, Yjs and the server (crates/follia-ydoc).

/** Delete `remove` units at `index`, then insert `insert` there. */
export interface TextChange {
  index: number;
  remove: number;
  insert: string;
}

/** A change to a Yjs text as its observers see it (Y.YTextEvent's `delta`). */
export type Delta = { insert?: unknown; delete?: number; retain?: number }[];

/**
 * The smallest single replacement turning `before` into `after`: what lies
 * between their common prefix and common suffix. Never splits a surrogate
 * pair, so an emoji is always replaced whole. Null when they are equal.
 */
export function textDiff(before: string, after: string): TextChange | null {
  if (before === after) {
    return null;
  }
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix++;
  }
  // Do not end the prefix between the two halves of a pair.
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) {
    prefix--;
  }
  let suffix = 0;
  while (
    suffix < shorter - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }
  // Nor start the suffix there.
  if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) {
    suffix--;
  }
  return {
    index: prefix,
    remove: before.length - prefix - suffix,
    insert: after.slice(prefix, after.length - suffix),
  };
}

/** Applies a change to a string. */
export function applyChange(text: string, change: TextChange): string {
  return text.slice(0, change.index) + change.insert + text.slice(change.index + change.remove);
}

/**
 * Where an offset (a cursor or selection end) lands after a remote change:
 * text inserted before it pushes it right, text deleted before it pulls it
 * left, and an offset inside deleted text goes to where the deletion was.
 * Text another editor inserts exactly at the offset goes after it, so the
 * cursor stays where the user left it.
 */
export function mapThroughDelta(offset: number, delta: Delta): number {
  let position = 0; // in the old text
  let mapped = offset;
  for (const op of delta) {
    if (position > offset) {
      break;
    }
    if (op.retain !== undefined) {
      position += op.retain;
    } else if (op.delete !== undefined) {
      const removedBeforeOffset = Math.min(op.delete, Math.max(0, offset - position));
      mapped -= removedBeforeOffset;
      position += op.delete;
    } else if (op.insert !== undefined) {
      const length = typeof op.insert === "string" ? op.insert.length : 1;
      if (position < offset) {
        mapped += length;
      }
    }
  }
  return mapped;
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

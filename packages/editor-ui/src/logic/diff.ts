// Line diff for the conflict view: which lines differ between two texts,
// and the same laid out side by side.
//
// Longest common subsequence over lines, after trimming the common prefix
// and suffix (most conflicts touch a few lines of a short file). When the
// middle part is too big for the table, all of it counts as changed: the
// view stays correct, only less precise.

/** One line of a diff: in both texts, only in the first, or only in the second. */
export interface LineOp {
  kind: "same" | "removed" | "added";
  text: string;
}

/** One side of a side-by-side row. */
export interface Cell {
  /** 1-based line number in its own text. */
  number: number;
  text: string;
  changed: boolean;
}

/** A row of the side-by-side view; a side is null where the other text has extra lines. */
export interface Row {
  left: Cell | null;
  right: Cell | null;
}

/** Largest LCS table (cells) computed; beyond it the middle is shown as one change. */
const MAX_TABLE_CELLS = 2_000_000;

/**
 * The lines of a text. A final newline does not make an extra empty line,
 * so "a\n" and "a" both have one line ("a").
 */
export function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/** The diff from `before` to `after`, line by line, in order. */
export function diffLines(before: string, after: string): LineOp[] {
  const a = splitLines(before);
  const b = splitLines(after);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: LineOp[] = a.slice(0, start).map((text) => ({ kind: "same", text }));
  ops.push(...diffMiddle(a.slice(start, endA), b.slice(start, endB)));
  ops.push(...a.slice(endA).map((text): LineOp => ({ kind: "same", text })));
  return ops;
}

/** LCS diff of two line arrays with no common prefix or suffix. */
function diffMiddle(a: string[], b: string[]): LineOp[] {
  const removedAll = a.map((text): LineOp => ({ kind: "removed", text }));
  const addedAll = b.map((text): LineOp => ({ kind: "added", text }));
  if (a.length === 0 || b.length === 0 || (a.length + 1) * (b.length + 1) > MAX_TABLE_CELLS) {
    return [...removedAll, ...addedAll];
  }

  // lcs[i * width + j] = LCS length of a[i..] and b[j..].
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      ops.push({ kind: "removed", text: a[i] });
      i++;
    } else {
      ops.push({ kind: "added", text: b[j] });
      j++;
    }
  }
  ops.push(...a.slice(i).map((text): LineOp => ({ kind: "removed", text })));
  ops.push(...b.slice(j).map((text): LineOp => ({ kind: "added", text })));
  return ops;
}

/**
 * Lays a diff out in two columns: the first text on the left, the second
 * on the right. Removed and added lines of one change are paired row by
 * row, so a modified line sits next to its new version.
 */
export function sideBySide(ops: LineOp[]): Row[] {
  const rows: Row[] = [];
  let leftNumber = 0;
  let rightNumber = 0;
  let removed: string[] = [];
  let added: string[] = [];

  const flush = () => {
    for (let k = 0; k < Math.max(removed.length, added.length); k++) {
      rows.push({
        left: k < removed.length ? { number: ++leftNumber, text: removed[k], changed: true } : null,
        right: k < added.length ? { number: ++rightNumber, text: added[k], changed: true } : null,
      });
    }
    removed = [];
    added = [];
  };

  for (const op of ops) {
    if (op.kind === "removed") {
      removed.push(op.text);
    } else if (op.kind === "added") {
      added.push(op.text);
    } else {
      flush();
      rows.push({
        left: { number: ++leftNumber, text: op.text, changed: false },
        right: { number: ++rightNumber, text: op.text, changed: false },
      });
    }
  }
  flush();
  return rows;
}

/** How many lines differ on each side. */
export function countChanges(ops: LineOp[]): { removed: number; added: number } {
  let removed = 0;
  let added = 0;
  for (const op of ops) {
    if (op.kind === "removed") {
      removed++;
    } else if (op.kind === "added") {
      added++;
    }
  }
  return { removed, added };
}

// Keeping the cursor (or a selection end) in place when a remote commit
// replaces the editor's text: offsets before the changed region stay,
// offsets after it move by the change in length, and an offset inside it
// goes to the end of the new region.

export function mapOffset(before: string, after: string, offset: number): number {
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before[prefix] === after[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < shorter - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  if (offset <= prefix) {
    return offset;
  }
  if (offset >= before.length - suffix) {
    return Math.min(after.length, offset + after.length - before.length);
  }
  return after.length - suffix;
}

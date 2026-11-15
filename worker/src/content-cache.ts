// A small in-memory LRU of decoded file contents, keyed by content hash
// (spec "Performance" → in-memory LRU of hot files).
//
// Safe to share between reads and commits because a hash always names the
// same content. A Map keeps insertion order, so re-inserting an entry on use
// moves it to the end and the first key is the least recently used.

/** Default budget: about 16 MiB, counting two bytes per UTF-16 code unit. */
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export class ContentCache {
  private readonly entries = new Map<string, string>();
  private totalBytes = 0;

  constructor(private readonly maxBytes = DEFAULT_MAX_BYTES) {}

  get(hash: string): string | undefined {
    const content = this.entries.get(hash);
    if (content !== undefined) {
      this.entries.delete(hash);
      this.entries.set(hash, content);
    }
    return content;
  }

  set(hash: string, content: string): void {
    const bytes = sizeOf(content);
    if (bytes > this.maxBytes || this.entries.has(hash)) {
      return;
    }
    this.entries.set(hash, content);
    this.totalBytes += bytes;
    this.evictOverflow();
  }

  private evictOverflow(): void {
    for (const [hash, content] of this.entries) {
      if (this.totalBytes <= this.maxBytes) {
        return;
      }
      this.entries.delete(hash);
      this.totalBytes -= sizeOf(content);
    }
  }
}

/** Approximate memory used by a JavaScript string. */
function sizeOf(content: string): number {
  return content.length * 2;
}

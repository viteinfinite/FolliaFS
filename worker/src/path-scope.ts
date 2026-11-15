// What a caller's token lets it see: its path globs ("Security, permissions
// and tenancy" → tokens scoped to path globs). Every operation checks paths
// through a PathScope, in the namespace Durable Object:
//
// - naming a path outside the scope (read, blame, log with `path`, commit,
//   revert) is `forbidden`;
// - listings (list, log) silently leave out what the scope does not cover,
//   and folder sequences are computed over the visible rows only, so they
//   reveal nothing about other paths (follia-core computes folder
//   preconditions the same way).
//
// Matching is follia-core's (crates/follia-core/src/glob.rs). The common
// scope `["**"]` short-cuts every check without calling into WASM.

import { globsCoverPrefix, pathsVisible } from "./core";
import { type AuthenticatedCaller, forbidden } from "./protocol";

const ALL = "**";

export class PathScope {
  /** True when the scope covers every path. */
  readonly all: boolean;

  constructor(readonly globs: string[]) {
    this.all = globs.includes(ALL);
  }

  static of(caller: AuthenticatedCaller): PathScope {
    return new PathScope(caller.paths);
  }

  allows(path: string): boolean {
    return this.all || pathsVisible(this.globs, [path])[0];
  }

  /** Throws `forbidden` when the scope does not cover `path`. */
  require(path: string): void {
    if (!this.allows(path)) {
      throw forbidden(`${path} is outside this token's paths`);
    }
  }

  /** The items whose path the scope covers, in order (one WASM call for all). */
  filter<T extends { path: string }>(items: T[]): T[] {
    if (this.all || items.length === 0) {
      return items;
    }
    const visible = pathsVisible(
      this.globs,
      items.map((item) => item.path),
    );
    return items.filter((_, index) => visible[index]);
  }

  /** True when every path under `prefix` is covered, so per-path checks can be skipped. */
  coversPrefix(prefix: string): boolean {
    return this.all || globsCoverPrefix(this.globs, prefix);
  }
}

// `lease`, `release` and `leases` (spec "Operations and protocol" → lease:
// advisory, stored in SQLite, expired by the alarm).
//
// A lease says "I am editing this path"; it never blocks a commit. Agents
// check for one before they start (a `read` shows it, `leases` lists them,
// subscribers get frames) to avoid looping on conflicts with each other
// (spec "Risks").
//
// - `lease { path, ttl_seconds?, bind_to_connection? }`: the holder is the
//   caller's identity. Free (or expired) → granted. Held by the same
//   identity → renewed with the new ttl. Held by someone else → `{granted:
//   false, holder, expires_at}`, which is not an error. Needs write access
//   to the path (its globs, and admin for `.follia/`). With
//   `bind_to_connection: true` the lease also ends when this socket closes.
// - `release { path }`: by its holder or an admin; releasing a path with no
//   live lease answers `released: false`.
// - `leases { prefix }`: the live leases under a prefix that the caller's
//   globs cover.

import { PathScope } from "../path-scope";
import { type AuthenticatedCaller, forbidden, invalid } from "../protocol";
import { integerArg, normalizedPath, normalizedPrefix } from "../ops/args";
import { requireWriteAccess } from "../ops/commit";
import type { LeaseEvent } from "./events";
import { deleteLease, type Lease, liveLease, liveLeasesUnder, saveLease } from "./store";

export const DEFAULT_LEASE_SECONDS = 300;
export const MAX_LEASE_SECONDS = 3600;

/** Most leases one `leases` call lists. */
export const MAX_LISTED_LEASES = 1000;

export type LeaseResult =
  | { granted: true; path: string; holder: string; expires_at: number; bound: boolean }
  | { granted: false; path: string; holder: string; expires_at: number };

export interface ReleaseResult {
  path: string;
  released: boolean;
}

export interface LeasesResult {
  prefix: string;
  leases: Lease[];
}

/** Who asks, on which socket, at what time. */
export interface LeaseCaller {
  caller: AuthenticatedCaller;
  connId: string;
  now: number;
}

/** An op's reply and the events to publish once it has been sent. */
export interface LeaseOutcome<T> {
  result: T;
  events: LeaseEvent[];
}

export function lease(sql: SqlStorage, who: LeaseCaller, args: Record<string, unknown>): LeaseOutcome<LeaseResult> {
  const path = requireLeasablePath(who.caller, args.path);
  const ttlSeconds = integerArg("ttl_seconds", args.ttl_seconds, 1, MAX_LEASE_SECONDS, DEFAULT_LEASE_SECONDS);
  const bind = parseBind(args.bind_to_connection);

  const existing = liveLease(sql, path, who.now);
  if (existing !== undefined && existing.holder !== who.caller.identity) {
    const result: LeaseResult = { granted: false, path, holder: existing.holder, expires_at: existing.expires_at };
    return { result, events: [] };
  }
  const taken = {
    path,
    holder: who.caller.identity,
    expires_at: who.now + ttlSeconds * 1000,
    conn_id: bind ? who.connId : null,
  };
  saveLease(sql, taken);
  const { conn_id: _connId, ...visible } = taken;
  return {
    result: { granted: true, ...visible, bound: bind },
    events: [{ type: "taken", lease: visible }],
  };
}

export function release(sql: SqlStorage, who: LeaseCaller, args: Record<string, unknown>): LeaseOutcome<ReleaseResult> {
  const path = requirePath(args.path);
  PathScope.of(who.caller).require(path);
  const existing = liveLease(sql, path, who.now);
  if (existing === undefined) {
    return { result: { path, released: false }, events: [] };
  }
  if (existing.holder !== who.caller.identity && !who.caller.admin) {
    throw forbidden(`the lease on ${path} is held by ${existing.holder}; only its holder or an admin can release it`);
  }
  deleteLease(sql, path);
  return { result: { path, released: true }, events: [{ type: "released", path }] };
}

export function leases(sql: SqlStorage, who: LeaseCaller, args: Record<string, unknown>): LeasesResult {
  const raw = args.prefix ?? "";
  if (typeof raw !== "string") {
    throw invalid('`prefix` must be a string ("" for the whole namespace)');
  }
  const prefix = normalizedPrefix(raw);
  const scope = PathScope.of(who.caller);
  // Filtering after the limit could hide visible leases behind invisible
  // ones, so a scoped token reads them all (leases are few) before limiting.
  const limit = scope.coversPrefix(prefix) ? MAX_LISTED_LEASES : -1;
  const visible = scope.filter(liveLeasesUnder(sql, prefix, who.now, limit));
  return { prefix, leases: visible.slice(0, MAX_LISTED_LEASES) };
}

/** A path the caller may write: in its globs, and `.follia/` only for admins. */
function requireLeasablePath(caller: AuthenticatedCaller, raw: unknown): string {
  requireWriteAccess(caller);
  const path = requirePath(raw);
  PathScope.of(caller).require(path);
  if (isReserved(path) && !caller.admin) {
    throw forbidden(`${path} is under .follia/, which only admins can change`);
  }
  return path;
}

function requirePath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw invalid("needs `path`: the file to lease");
  }
  return normalizedPath(raw);
}

function parseBind(raw: unknown): boolean {
  if (raw === undefined) {
    return false;
  }
  if (typeof raw !== "boolean") {
    throw invalid("`bind_to_connection` must be a boolean");
  }
  return raw;
}

/** Paths under `.follia/` (and `.follia` itself), as follia-core's `is_reserved`. */
function isReserved(path: string): boolean {
  return path === ".follia" || path.startsWith(".follia/");
}

// Live pages (spec "Web serving" → live pages, optional): a site page that
// includes `<base>/_follia/live.js` (src/site/live-js.ts) opens a public,
// read-only WebSocket to `<base>/_follia/live` and reloads when a commit
// changes the page or its assets. This module is the Durable Object side.
//
// - No token: sites are public. The socket carries no identity and can
//   do one thing: send one `watch` frame naming up to MAX_WATCHED paths
//   (the page and its assets) and the `<epoch>-<seq>` the page was served
//   at. Any other frame, or a second `watch`, closes the socket; frames
//   are capped at MAX_FRAME_BYTES.
// - Nothing but `{"op":"changed","epoch","seq"}` goes out: no content and
//   no path names, so watching cannot be used to discover files.
//   Heartbeats (`{"op":"ping"}`) are answered by the runtime.
// - Coalesced: after a commit, sockets watching a changed path are told at
//   most once per COALESCE_MS for the whole namespace (later commits in
//   the window are folded into one frame with the newest seq).
// - Hibernation: sockets are accepted with the SITE_LIVE_TAG tag and keep
//   their watch list in the attachment (well under 16 KB), so they cost
//   nothing while idle; the coalescing timer lives at most COALESCE_MS.
// - A `watch` whose page is already stale (one of its paths changed after
//   the page's seq, or another epoch) is answered with `changed` at once,
//   so a commit landing between serving the page and opening the socket
//   is not missed.
// - An epoch change closes every socket after an `epoch_changed` frame,
//   like any other socket (src/namespace-do.ts); the page reloads.

import { normalizePath } from "../core";
import { isObject } from "../protocol";
import type { NamespaceStore } from "../storage";
import { isReservedPath } from "./queries";

/** The path of the Worker's internal request that opens a live-page socket. */
export const SITE_LIVE_ROUTE = "/site-live";
/** The hibernation tag of live-page sockets, so they are never taken for API sockets. */
export const SITE_LIVE_TAG = "site-live";
/** Most live-page sockets one namespace keeps open. */
export const MAX_SITE_LIVE_SOCKETS = 2000;
/** Most paths one page watches. */
export const MAX_WATCHED = 64;
/** Largest frame a page may send. */
export const MAX_FRAME_BYTES = 8 * 1024;
/** At most one `changed` frame per namespace in this window. */
export const COALESCE_MS = 1000;

/** What a live-page socket carries across hibernation. */
export interface SiteLiveAttachment {
  site_live: true;
  /** Null until the page sent its `watch` frame. */
  paths: string[] | null;
  /** True when the page reloads on any commit (`data-watch="*"`). */
  all: boolean;
}

export function newSiteLiveAttachment(): SiteLiveAttachment {
  return { site_live: true, paths: null, all: false };
}

function siteLiveAttachmentOf(ws: WebSocket): SiteLiveAttachment | undefined {
  const attachment: unknown = ws.deserializeAttachment();
  if (!isObject(attachment) || attachment.site_live !== true) {
    return undefined;
  }
  const paths = Array.isArray(attachment.paths) ? attachment.paths.filter((path) => typeof path === "string") : null;
  return { site_live: true, paths, all: attachment.all === true };
}

/** A valid `watch` frame. */
interface Watch {
  epoch: number;
  seq: number;
  paths: string[];
  all: boolean;
}

/** Parses a page's frame; undefined for anything but one well-formed `watch`. */
export function parseWatch(message: string | ArrayBuffer): Watch | undefined {
  if (typeof message !== "string" || message.length > MAX_FRAME_BYTES) {
    return undefined;
  }
  let frame: unknown;
  try {
    frame = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (!isObject(frame) || frame.op !== "watch" || !Array.isArray(frame.paths) || frame.paths.length > MAX_WATCHED) {
    return undefined;
  }
  const { epoch, seq } = frame;
  if (!isCount(epoch) || !isCount(seq)) {
    return undefined;
  }
  const paths = new Set<string>();
  for (const raw of frame.paths) {
    if (typeof raw !== "string") {
      return undefined;
    }
    const normalized = normalizePath(raw);
    // Paths that cannot exist on a site are dropped rather than refused: a
    // page may reference anything.
    if ("ok" in normalized && !isReservedPath(normalized.ok)) {
      paths.add(normalized.ok);
    }
  }
  return { epoch, seq, paths: [...paths], all: frame.all === true };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The live-page sockets of one namespace. Lives in the Durable Object
 * instance; everything it must remember across hibernation is in the
 * sockets' attachments.
 */
export class SiteLiveHub {
  /** Paths changed by commits not announced yet, and the newest such seq. */
  private pending: { seq: number; paths: Set<string> } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastSentAt = 0;

  constructor(
    private readonly state: DurableObjectState,
    private readonly store: NamespaceStore,
  ) {}

  /** True when another socket may open. */
  hasRoom(): boolean {
    return this.state.getWebSockets(SITE_LIVE_TAG).length < MAX_SITE_LIVE_SOCKETS;
  }

  isSiteLive(ws: WebSocket): boolean {
    return this.state.getTags(ws).includes(SITE_LIVE_TAG);
  }

  /** A frame from a page: its one `watch`, or a reason to close it. */
  onMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const attachment = siteLiveAttachmentOf(ws);
    const watch = parseWatch(message);
    if (attachment === undefined || attachment.paths !== null || watch === undefined) {
      ws.close(1008, "a live page sends one watch frame");
      return;
    }
    ws.serializeAttachment({ site_live: true, paths: watch.paths, all: watch.all } satisfies SiteLiveAttachment);
    if (this.isStale(watch)) {
      this.sendChanged(ws, this.store.headSeq());
    }
  }

  /** True when the page was served before one of its paths last changed, or in another epoch. */
  private isStale(watch: Watch): boolean {
    if (watch.epoch !== this.store.epoch()) {
      return true;
    }
    if (watch.all) {
      return this.store.headSeq() > watch.seq;
    }
    return watch.paths.some((path) => {
      const file = this.store.getFile(path);
      return file !== undefined && file.commit_seq > watch.seq;
    });
  }

  /** Commit `seq` landed: its changed paths join the next `changed` frame. */
  onCommit(seq: number): void {
    if (this.state.getWebSockets(SITE_LIVE_TAG).length === 0) {
      return;
    }
    const pending = this.pending ?? { seq, paths: new Set<string>() };
    pending.seq = Math.max(pending.seq, seq);
    for (const file of this.store.changedFiles(seq)) {
      pending.paths.add(file.path);
    }
    this.pending = pending;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== undefined) {
      return;
    }
    const wait = this.lastSentAt + COALESCE_MS - Date.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
  }

  private flush(): void {
    const pending = this.pending;
    this.pending = null;
    if (pending === null) {
      return;
    }
    this.lastSentAt = Date.now();
    for (const ws of this.state.getWebSockets(SITE_LIVE_TAG)) {
      const attachment = siteLiveAttachmentOf(ws);
      if (attachment?.paths == null) {
        continue;
      }
      if (attachment.all || attachment.paths.some((path) => pending.paths.has(path))) {
        this.sendChanged(ws, pending.seq);
      }
    }
  }

  private sendChanged(ws: WebSocket, seq: number): void {
    try {
      ws.send(JSON.stringify({ op: "changed", epoch: this.store.epoch(), seq }));
    } catch {
      // Closing under us.
    }
  }
}

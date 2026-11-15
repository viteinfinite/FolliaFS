// Turning the server's structured errors into what the UI shows: a short
// title and detail lines (schema errors one per line). Messages are shown
// as text only.

import { FolliaError, TransportError } from "../follia";

export interface ShownError {
  title: string;
  lines: string[];
  /** A warning (the action may work later) rather than a refusal. */
  transient: boolean;
}

export function describeError(error: unknown): ShownError {
  if (error instanceof TransportError) {
    return { title: "Connection lost", lines: ["The change will be sent again once reconnected."], transient: true };
  }
  if (!(error instanceof FolliaError)) {
    return { title: "Unexpected error", lines: [error instanceof Error ? error.message : String(error)], transient: false };
  }
  const message = typeof error.body.message === "string" ? error.body.message : "";
  switch (error.status) {
    case "forbidden":
      return { title: "Not allowed", lines: [message || "This token may not do that."], transient: false };
    case "invalid":
      return { title: "Rejected as invalid", lines: [message, ...schemaErrorLines(error.body.errors)].filter(Boolean), transient: false };
    case "too_large":
      return { title: "Too large", lines: [message], transient: false };
    case "not_found":
      return {
        title: "Not found",
        lines: [message || (typeof error.body.path === "string" ? `${error.body.path} does not exist` : "")].filter(Boolean),
        transient: false,
      };
    case "epoch_changed":
      return { title: "The namespace was restored", lines: ["Reloading the file from the server."], transient: true };
    case "snapshot_expired":
      return { title: "History no longer kept", lines: [message], transient: false };
    case "conflict":
      return { title: "Changed by someone else", lines: conflictLines(error.body), transient: false };
    default:
      return { title: `Error: ${error.status}`, lines: [message].filter(Boolean), transient: false };
  }
}

/** `instance_path: message (schema)` for each JSON Schema error of an `invalid`. */
function schemaErrorLines(errors: unknown): string[] {
  if (!Array.isArray(errors)) {
    return [];
  }
  return errors.map((item) => {
    const { path, schema, instance_path, message } = (item ?? {}) as Record<string, unknown>;
    const where = typeof instance_path === "string" && instance_path !== "" ? instance_path : "(document)";
    return `${String(path)} ${where}: ${String(message)} (schema ${String(schema)})`;
  });
}

function conflictLines(body: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (typeof body.path === "string") {
    lines.push(`${body.path}: expected version ${String(body.expected)}, now ${String(body.current_version ?? "deleted")}`);
  }
  if (Array.isArray(body.commits)) {
    for (const commit of body.commits as Record<string, unknown>[]) {
      lines.push(`#${String(commit.seq)} by ${String(commit.author)} (${String(commit.kind)}): ${String(commit.message ?? "")}`);
    }
  }
  return lines;
}

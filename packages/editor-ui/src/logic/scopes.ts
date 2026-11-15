// What the signed-in token may do, as `_whoami` describes it. Only a hint
// for the UI (read-only editor, disabled buttons): the server enforces
// every rule itself.

export interface Whoami {
  namespace: string;
  identity: string;
  kind: string;
  admin: boolean;
  access: "read" | "write";
  paths: string[];
  expires_at: number | null;
  token: "static" | "issued";
  namespaces?: string[];
}

/** True when the token may write `path` (`.follia/` is admin-only). */
export function canWrite(whoami: Whoami, path: string): boolean {
  if (whoami.access !== "write") {
    return false;
  }
  return whoami.admin || !path.startsWith(".follia/");
}

/** One line for the header: "alice-ui · human · write · paths: talks/**". */
export function describeScopes(whoami: Whoami): string {
  const parts = [whoami.kind, whoami.access === "write" ? "read and write" : "read only"];
  if (whoami.admin) {
    parts.push("admin");
  }
  parts.push(`paths: ${whoami.paths.join(", ")}`);
  if (whoami.expires_at !== null) {
    parts.push(`expires ${new Date(whoami.expires_at).toLocaleString()}`);
  }
  return parts.join(" · ");
}

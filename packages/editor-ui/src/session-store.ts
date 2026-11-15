// The signed-in token and namespace, kept in this tab's sessionStorage: it
// survives a reload but not the tab, and is never shared with other tabs
// (localStorage would keep the token on disk with no end). Only this
// origin (EDITOR_HOST) can read it: no user site is served there.

export interface StoredSession {
  token: string;
  namespace: string;
}

const KEY = "follia.editor.session";
/** The last namespace signed in to, kept after signing out to prefill the form. */
const NAMESPACE_KEY = "follia.editor.namespace";

export function loadSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw === null) {
      return null;
    }
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null) {
      const { token, namespace } = value as Record<string, unknown>;
      if (typeof token === "string" && typeof namespace === "string") {
        return { token, namespace };
      }
    }
  } catch {
    // Storage blocked or garbled: sign in again.
  }
  return null;
}

export function saveSession(session: StoredSession): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(session));
    sessionStorage.setItem(NAMESPACE_KEY, session.namespace);
  } catch {
    // Storage blocked: the session lasts until the page reloads.
  }
}

export function clearSession(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing stored.
  }
}

/** The last namespace used in this tab, to prefill the sign-in form. */
export function lastNamespace(): string {
  try {
    return sessionStorage.getItem(NAMESPACE_KEY) ?? "demo";
  } catch {
    return "demo";
  }
}

// The one HTTP call the UI makes: `GET /v1/ns/:ns/_whoami` on its own
// origin, to check a token before opening the WebSocket (a refused
// handshake cannot say why in a browser).

import type { Whoami } from "./logic/scopes";

export type WhoamiOutcome = { ok: true; whoami: Whoami } | { ok: false; message: string };

export async function fetchWhoami(namespace: string, token: string): Promise<WhoamiOutcome> {
  let response: Response;
  try {
    response = await fetch(`/v1/ns/${encodeURIComponent(namespace)}/_whoami`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
  } catch {
    return { ok: false, message: "The server cannot be reached." };
  }
  if (response.ok) {
    return { ok: true, whoami: (await response.json()) as Whoami };
  }
  switch (response.status) {
    case 400:
      return { ok: false, message: "That is not a valid namespace name (lowercase a-z, 0-9 and -)." };
    case 401:
      return { ok: false, message: "This token is unknown, expired or revoked." };
    case 403:
      return { ok: false, message: `This token is not valid for the namespace ${namespace}.` };
    case 404:
      return { ok: false, message: `The namespace ${namespace} does not exist.` };
    default:
      return { ok: false, message: `Sign-in failed (HTTP ${response.status}).` };
  }
}

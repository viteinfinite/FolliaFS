// Token secrets and ids. A secret is shown once, when its token is created;
// only its SHA-256 is stored, and only that hash ever leaves the Worker for
// the namespace. Secrets and hashes are never logged.

/** Every issued token starts with this, so it is recognizable in a leak scan. */
export const SECRET_PREFIX = "fol_";

/** 256 bits of randomness per secret. */
const SECRET_BYTES = 32;

/** 64 bits: ids only need to be unique within one namespace. */
const ID_BYTES = 8;

/**
 * A new secret: `fol_` + base64url of 32 random bytes. Base64url keeps it
 * usable both in `Authorization: Bearer` and as the `follia.token.<secret>`
 * WebSocket subprotocol (no characters outside an HTTP token).
 */
export function newSecret(): string {
  return SECRET_PREFIX + base64url(randomBytes(SECRET_BYTES));
}

/** A new token id, safe to show and log: `tok_` + 16 hex digits. */
export function newTokenId(): string {
  return "tok_" + hex(randomBytes(ID_BYTES));
}

/**
 * Lowercase hex SHA-256 of a presented token, as stored in `tokens.token_hash`.
 * The Worker uses this; the namespace hashes new secrets with follia-core's
 * `contentHash`, which computes the same digest synchronously.
 */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return hex(new Uint8Array(digest));
}

function randomBytes(count: number): Uint8Array {
  const bytes = new Uint8Array(count);
  crypto.getRandomValues(bytes);
  return bytes;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  const binary = String.fromCharCode(...bytes);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

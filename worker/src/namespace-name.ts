// Namespace names, shared by the API routes and the site routes.

/** Lowercase letters, digits and `-`, 1 to 63 characters (one DNS label). */
const NAMESPACE_NAME = /^[a-z0-9-]{1,63}$/;

export function isNamespaceName(name: string): boolean {
  return NAMESPACE_NAME.test(name);
}

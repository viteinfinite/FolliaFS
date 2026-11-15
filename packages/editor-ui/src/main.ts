// Entry point: sign in (token + namespace, checked with `_whoami`), then
// the editor. A token stored for this tab signs in again after a reload.

import { fetchWhoami } from "./api";
import { App } from "./app";
import { replaceChildren } from "./dom";
import { clearSession, lastNamespace, loadSession, saveSession } from "./session-store";
import { loginView } from "./views/login";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("the page has no #app element");
}
const appRoot: HTMLElement = root;

function showLogin(message = ""): void {
  replaceChildren(appRoot, [loginView({ submit: signIn }, lastNamespace(), message)]);
}

/** Checks the token, then opens the editor; returns an error message or null. */
async function signIn(token: string, namespace: string): Promise<string | null> {
  if (token === "" || namespace === "") {
    return "Both the token and the namespace are needed.";
  }
  const outcome = await fetchWhoami(namespace, token);
  if (!outcome.ok) {
    return outcome.message;
  }
  saveSession({ token, namespace });
  const app = new App({
    token,
    whoami: outcome.whoami,
    onSignedOut: (message) => {
      clearSession();
      showLogin(message);
    },
  });
  replaceChildren(appRoot, [app.element]);
  await app.start();
  return null;
}

const stored = loadSession();
if (stored === null) {
  showLogin();
} else {
  void signIn(stored.token, stored.namespace).then((error) => {
    if (error !== null) {
      clearSession();
      showLogin(error);
    }
  });
}

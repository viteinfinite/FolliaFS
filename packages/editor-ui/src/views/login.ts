// The sign-in form: paste a token, pick or type the namespace. The token
// is checked with `_whoami` before anything else.

import { el } from "../dom";

export interface LoginHandlers {
  submit(token: string, namespace: string): Promise<string | null>;
}

export function loginView(handlers: LoginHandlers, namespace: string, message: string): HTMLElement {
  const token = el("input", {
    attrs: { type: "password", autocomplete: "off", spellcheck: "false", required: "", id: "token" },
  });
  const ns = el("input", {
    attrs: { type: "text", autocomplete: "off", spellcheck: "false", required: "", id: "namespace" },
  });
  ns.value = namespace;
  const status = el("p", { className: "login-status", attrs: { role: "alert" }, text: message });
  const submit = el("button", { text: "Sign in", className: "primary", attrs: { type: "submit" } });

  const form = el(
    "form",
    {
      className: "login",
      on: {
        submit: (event) => {
          event.preventDefault();
          submit.disabled = true;
          status.textContent = "Checking the token…";
          void handlers.submit(token.value.trim(), ns.value.trim()).then((error) => {
            submit.disabled = false;
            status.textContent = error ?? "";
          });
        },
      },
    },
    [
      el("h1", { text: "Follia editor" }),
      el("label", { text: "Token", attrs: { for: "token" } }),
      token,
      el("label", { text: "Namespace", attrs: { for: "namespace" } }),
      ns,
      submit,
      status,
      el("p", {
        className: "hint",
        text: "The token stays in this tab only (sessionStorage) and is sent to this server only.",
      }),
    ],
  );
  return el("div", { className: "login-page" }, [form]);
}

import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { ADMIN_TOKEN, AGENT_TOKEN, BASE_URL, connect, issueToken, rawUpgrade, stubFor } from "./helpers";

// Namespaces must be created before use: an object that was never created
// writes nothing and answers 404 everywhere.

function createRequest(namespace: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = token === undefined ? {} : { Authorization: `Bearer ${token}` };
  return SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/create`, { method: "POST", headers });
}

/** The tables in a namespace's database. */
function tablesOf(namespace: string): Promise<string[]> {
  return runInDurableObject(stubFor(namespace), (_instance, state) =>
    state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((row) => row.name),
  );
}

describe("a namespace that was never created", () => {
  it("answers 404 for _info, the socket and the site, and writes nothing", async () => {
    const namespace = "cp8-1";
    const info = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_info`);
    expect(info.status).toBe(404);
    expect(await info.json()).toMatchObject({ status: "not_found" });

    const socket = await rawUpgrade(namespace, { Authorization: `Bearer ${AGENT_TOKEN}` });
    expect(socket.status).toBe(404);
    expect(await socket.json()).toMatchObject({ status: "not_found" });

    const unknownToken = await rawUpgrade(namespace, { Authorization: "Bearer fol_unknown" });
    expect(unknownToken.status).toBe(404);

    for (const url of [`https://${namespace}.localhost/`, `https://${namespace}.localhost/deck/`, `${BASE_URL}/site/${namespace}/`]) {
      const page = await SELF.fetch(url, { redirect: "manual" });
      expect(page.status, url).toBe(404);
    }
    const snapshot = await SELF.fetch(`https://${namespace}.localhost/_s/1-0/index.html`);
    expect(snapshot.status).toBe(404);

    const bump = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/bump-epoch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(bump.status).toBe(404);

    expect(await tablesOf(namespace)).toEqual([]);
  });
});

describe("POST /v1/ns/:ns/_admin/create", () => {
  it("creates a namespace once, then reports that it exists", async () => {
    const namespace = "cp8-2";
    const first = await createRequest(namespace, ADMIN_TOKEN);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ namespace, created: true, epoch: 1 });

    const again = await createRequest(namespace, ADMIN_TOKEN);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ namespace, created: false, epoch: 1 });

    const info = await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_info`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ namespace, schema_version: 5, head_seq: 0 });

    const socket = await rawUpgrade(namespace, { Authorization: `Bearer ${AGENT_TOKEN}` });
    expect(socket.status).toBe(101);
    socket.webSocket?.accept();
    socket.webSocket?.close();
  });

  it("needs a static admin token for the namespace", async () => {
    const namespace = "cp8-3";
    expect((await createRequest(namespace)).status).toBe(401);
    expect((await createRequest(namespace, AGENT_TOKEN)).status).toBe(403);
    expect((await createRequest(namespace, "fol_not-static")).status).toBe(403);
    // The admin token is not valid for `other`.
    expect((await createRequest("other", ADMIN_TOKEN)).status).toBe(403);
    expect((await createRequest("Bad_Name", ADMIN_TOKEN)).status).toBe(400);
    expect((await SELF.fetch(`${BASE_URL}/v1/ns/${namespace}/_admin/create`, { method: "GET" })).status).toBe(404);
    expect(await tablesOf(namespace)).toEqual([]);
  });

  it("refuses issued tokens, even admin ones", async () => {
    const namespace = "cp8-4";
    const issued = await issueToken(namespace, { name: "ns-admin", kind: "human", admin: true });
    const response = await createRequest(namespace, issued.token);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ status: "forbidden" });
  });

  it("keeps the data of a namespace created before", async () => {
    const namespace = "cp8-5";
    const client = await connect(namespace);
    await client.commit({ ops: [{ op: "write", path: "a.md", content: "a", expect: "absent" }] });
    client.close();
    expect((await createRequest(namespace, ADMIN_TOKEN)).status).toBe(200);
    const after = await connect(namespace);
    expect(await after.content("a.md")).toBe("a");
    after.close();
  });
});

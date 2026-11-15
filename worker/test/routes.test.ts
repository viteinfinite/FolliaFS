import { env, evictDurableObject, listDurableObjectIds, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { NamespaceInfo } from "../src/namespace-do";
import { ensureNamespace } from "./helpers";

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

// Version of crates/follia-core, which the WASM module reports.
const CORE_CRATE_VERSION = "0.1.0";

async function getJson(path: string): Promise<{ status: number; contentType: string | null; body: unknown }> {
  const response = await SELF.fetch(`https://follia.test${path}`);
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    body: await response.json(),
  };
}

async function getInfo(namespace: string): Promise<NamespaceInfo> {
  await ensureNamespace(namespace);
  const response = await SELF.fetch(`https://follia.test/v1/ns/${namespace}/_info`);
  expect(response.status).toBe(200);
  return response.json();
}

describe("GET /health", () => {
  it("returns ok as JSON", async () => {
    const response = await getJson("/health");
    expect(response.status).toBe(200);
    expect(response.contentType).toBe(JSON_CONTENT_TYPE);
    expect(response.body).toEqual({ ok: true });
  });
});

describe("GET /v1/ns/:ns/_info", () => {
  it("describes a new namespace", async () => {
    await ensureNamespace("info-new");
    const response = await getJson("/v1/ns/info-new/_info");
    expect(response.status).toBe(200);
    expect(response.contentType).toBe(JSON_CONTENT_TYPE);
    expect(response.body).toEqual({
      namespace: "info-new",
      schema_version: 6,
      epoch: 1,
      head_seq: 0,
      core_version: CORE_CRATE_VERSION,
      file_count: 0,
      history_floor_seq: 0,
      database_size: expect.any(Number),
      history_budget_bytes: 2147483648,
      history_budget_full: false,
    });
  });

  it.each(["Demo", "has_underscore", "a".repeat(64), "dots.not.allowed", "%41"])(
    "rejects the namespace name %s",
    async (namespace) => {
      const response = await getJson(`/v1/ns/${namespace}/_info`);
      expect(response.status).toBe(400);
      expect(response.contentType).toBe(JSON_CONTENT_TYPE);
      expect(response.body).toMatchObject({ status: "invalid" });
    },
  );

  it("accepts a 63-character name", async () => {
    const info = await getInfo("a".repeat(63));
    expect(info.namespace).toBe("a".repeat(63));
  });

  it("keeps namespaces in separate Durable Objects", async () => {
    const first = await getInfo("team-one");
    const second = await getInfo("team-two");
    expect(first.namespace).toBe("team-one");
    expect(second.namespace).toBe("team-two");

    const firstId = env.NAMESPACE.idFromName("team-one");
    const secondId = env.NAMESPACE.idFromName("team-two");
    expect(firstId.equals(secondId)).toBe(false);

    const ids = await listDurableObjectIds(env.NAMESPACE);
    expect(ids.some((id) => id.equals(firstId))).toBe(true);
    expect(ids.some((id) => id.equals(secondId))).toBe(true);
  });

  it("migrates the schema only once, across calls and restarts", async () => {
    const first = await getInfo("restart");
    const second = await getInfo("restart");
    expect(second).toEqual(first);

    // Evicting the object makes the next request run the constructor (and
    // the migration) again against the same, already migrated storage.
    const stub = env.NAMESPACE.get(env.NAMESPACE.idFromName("restart"));
    await evictDurableObject(stub);
    const afterRestart = await getInfo("restart");
    expect(afterRestart).toEqual(first);
  });
});

describe("unknown routes", () => {
  it.each([
    ["GET", "/"],
    ["GET", "/v1/ns/demo"],
    ["GET", "/v1/ns/demo/_info/extra"],
    ["POST", "/health"],
    ["POST", "/v1/ns/demo/_info"],
  ])("%s %s is not found", async (method, path) => {
    const response = await SELF.fetch(`https://follia.test${path}`, { method });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe(JSON_CONTENT_TYPE);
    expect(await response.json()).toEqual({ status: "not_found" });
  });
});

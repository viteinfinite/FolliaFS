import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { contentHash } from "../src/core";
import { connect, stubFor, uniqueFolder } from "./helpers";

const MIB = 1024 * 1024;

interface BlobRow {
  size: number;
  compressed: number;
  stored_bytes: number;
}

function blobRows(hash: string): Promise<BlobRow[]> {
  return runInDurableObject(stubFor("test"), (_instance, state) =>
    state.storage.sql
      .exec<{ size: number; compressed: number; stored_bytes: number }>(
        "SELECT size, compressed, length(content) AS stored_bytes FROM blobs WHERE hash = ?",
        hash,
      )
      .toArray(),
  );
}

describe("blob storage", () => {
  it("stores identical content once", async () => {
    const folder = uniqueFolder("dedup");
    const content = `shared content ${folder}`;
    const client = await connect();
    await client.commit({
      ops: [
        { op: "write", path: `${folder}/a.md`, content, expect: "absent" },
        { op: "write", path: `${folder}/b.md`, content, expect: "absent" },
      ],
    });
    expect(await blobRows(contentHash(content))).toEqual([
      { size: content.length, compressed: 0, stored_bytes: content.length },
    ]);
    client.close();
  });

  it("compresses content above 1 KiB and reads it back byte for byte", async () => {
    const path = `${uniqueFolder("compress")}/talk.md`;
    const content = `Così è la follia: ogni variazione ritorna. 日本語 🎻 ${path}\n`.repeat(200);
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content, expect: "absent" }] });

    const [row] = await blobRows(contentHash(content));
    expect(row.compressed).toBe(1);
    expect(row.size).toBe(new TextEncoder().encode(content).length);
    expect(row.stored_bytes).toBeLessThan(row.size / 4);

    // Read through a fresh object, so the content comes from SQLite, not the cache.
    client.close();
    await evictDurableObject(stubFor("test"));
    const reader = await connect();
    expect(await reader.content(path)).toBe(content);
    reader.close();
  });

  it("keeps small content uncompressed", async () => {
    const content = "x".repeat(1024);
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path: `${uniqueFolder("small")}/a`, content, expect: "absent" }] });
    expect((await blobRows(contentHash(content)))[0]).toMatchObject({ compressed: 0, stored_bytes: 1024 });
    client.close();
  });
});

describe("limits", () => {
  it("commits and reads back a 4 MiB file", async () => {
    const path = `${uniqueFolder("big")}/big.txt`;
    const content = "0123456789abcdef".repeat((4 * MIB) / 16);
    expect(content.length).toBe(4 * MIB);
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content, expect: "absent" }] });
    expect(await client.content(path)).toBe(content);
    client.close();
  });

  it("refuses a file of 4 MiB + 1 byte", async () => {
    const client = await connect();
    const error = await client.fails("commit", {
      ops: [{ op: "write", path: `${uniqueFolder("big")}/too-big.txt`, content: "a".repeat(4 * MIB + 1), expect: "absent" }],
    });
    expect(error.status).toBe("too_large");
    client.close();
  });

  it("refuses more than 500 operations", async () => {
    const folder = uniqueFolder("ops");
    const ops = Array.from({ length: 501 }, (_, i) => ({ op: "write", path: `${folder}/${i}`, content: "x", expect: "absent" }));
    const client = await connect();
    expect((await client.fails("commit", { ops })).status).toBe("too_large");
    expect((await client.list(folder)).entries).toEqual([]);
    client.close();
  });

  it("refuses frames over 9 MiB", async () => {
    const client = await connect();
    const reply = await client.sendRaw(JSON.stringify({ id: 1, op: "read", paths: ["x".repeat(9 * MIB)] }));
    expect(reply).toMatchObject({ id: null, error: { status: "too_large" } });
    client.close();
  });
});

describe("persistence", () => {
  it("keeps data and open connections across an eviction", async () => {
    const path = `${uniqueFolder("evict")}/a.md`;
    const client = await connect();
    await client.commit({ ops: [{ op: "write", path, content: "kept", expect: "absent" }] });

    await evictDurableObject(stubFor("test"));

    // The open socket's caller is found again by its conn_id: a commit needs write access.
    const result = await client.commit({ ops: [{ op: "write", path, content: "still writable", expect: 1 }] });
    expect(result.files[0].version).toBe(2);

    // A new connection sees the same data.
    const again = await connect();
    expect(await again.content(path)).toBe("still writable");
    client.close();
    again.close();
  });

  it("removes the connection row when a socket closes", async () => {
    const client = await connect();
    await client.list("");
    const closed = new Promise((resolve) => client.socket.addEventListener("close", resolve));
    const before = await runInDurableObject(stubFor("test"), (_instance, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM connections").one().count,
    );
    client.close();
    await closed;
    const after = await runInDurableObject(stubFor("test"), (_instance, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM connections").one().count,
    );
    expect(after).toBe(before - 1);
  });
});

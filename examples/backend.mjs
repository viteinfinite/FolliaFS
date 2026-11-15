#!/usr/bin/env node
// UC5, a Node backend on Follia: it reads data/prices.json with its
// version, then follows every change under data/ live and re-reads the
// files that changed.
//
// It subscribes from the head seq of its first read, so no commit between
// the read and the subscription is missed. The client reconnects on its
// own and resumes from the last change it delivered: a server restart or
// a network drop costs no change and repeats none.
//
// Usage (Node 22+), with `pnpm dev` running in worker/ and the client built
// (`pnpm install && pnpm build` in packages/client-ts):
//
//   FOLLIA_TOKEN=dev-reader-token node examples/backend.mjs
//
// Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS
// (default demo), FOLLIA_TOKEN (required; never printed). Stop with Ctrl-C.
//
// Output, one line per event (scripts/watch-e2e.sh reads the `change #`
// lines):
//
//   prices: data/prices.json v3 (seq 12)
//   change #13 by claude-agent (agent): data/prices.json v4
//     re-read data/prices.json v4, 512 bytes

import { connect } from "../packages/client-ts/dist/index.js";

const url = process.env.FOLLIA_URL ?? "ws://localhost:8787";
const namespace = process.env.FOLLIA_NS ?? "demo";
const token = process.env.FOLLIA_TOKEN;
const PRICES = "data/prices.json";

if (!token) {
  console.error("Set FOLLIA_TOKEN (see worker/.dev.vars.example).");
  process.exit(2);
}

let stopping = false;
const client = await connect({
  url,
  namespace,
  token,
  // Only a refused token (or a failed first connection) stops the client
  // on its own; transport losses are retried.
  onClose: (error) => {
    if (!stopping) {
      console.error(`stopped: ${error.message}`);
      process.exit(1);
    }
  },
});

const first = await client.read([PRICES]);
const prices = first.files[0];
console.log("version" in prices && "content" in prices
  ? `prices: ${PRICES} v${prices.version} (seq ${first.head_seq})`
  : `prices: ${PRICES} does not exist yet (seq ${first.head_seq})`);

await client.subscribe("data/", {
  sinceSeq: first.head_seq,
  onChange: (change) => {
    const files = change.files.map((file) => `${file.path} ${file.deleted ? "deleted" : `v${file.version}`}`);
    console.log(`change #${change.seq} by ${change.author} (${change.kind}): ${files.join(", ")}`);
    void reread(change.files.filter((file) => !file.deleted));
  },
  onResync: (resync) => {
    // Changes were missed for good (history pruned, namespace restored):
    // a real backend reloads everything it caches here.
    console.log(`resync (${resync.reason}): reloading from seq ${resync.head_seq}`);
    void reread([{ path: PRICES }]);
  },
});
console.error(`watching data/ in ${namespace} from seq ${first.head_seq}`);

/**
 * Reads changed files again. Only versions and sizes are printed: file
 * contents stay out of the logs.
 */
async function reread(files) {
  if (files.length === 0) {
    return;
  }
  try {
    const result = await client.read(files.map((file) => file.path));
    for (const file of result.files) {
      if ("content" in file) {
        console.log(`  re-read ${file.path} v${file.version}, ${Buffer.byteLength(file.content)} bytes`);
      }
    }
  } catch (error) {
    // The next change or reconnect brings the state back; just say so.
    console.error(`  re-read failed: ${error.message}`);
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    client.close();
    process.exit(0);
  });
}

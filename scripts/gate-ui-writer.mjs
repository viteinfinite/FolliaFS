#!/usr/bin/env node
// The scripted "UI" writer of the Phase 0 gate demo (scripts/gate-demo.sh).
//
// Like the editing UI will, it holds one WebSocket, reads a file with its
// version, and commits a change based on that version. On a conflict it
// re-reads and retries; it never overwrites. Each round adds one line to
// deck/index.html and one key to data/prices.json.
//
// Usage: node scripts/gate-ui-writer.mjs <run-id> <rounds>
// Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS (default
// demo), HUMAN_TOKEN (default: the example human token).
// Prints one JSON summary line on stdout; exits 1 if a change could not land.

const baseUrl = process.env.FOLLIA_URL ?? "ws://localhost:8787";
const namespace = process.env.FOLLIA_NS ?? "demo";
const token = process.env.HUMAN_TOKEN ?? "dev-human-token";
const [runId, roundsArg] = process.argv.slice(2);
const rounds = Number(roundsArg);
const NAME = "ui";
const MAX_ATTEMPTS = 30;

if (!runId || !Number.isInteger(rounds) || rounds < 1) {
  console.error("usage: node scripts/gate-ui-writer.mjs <run-id> <rounds>");
  process.exit(2);
}

/** A minimal Follia client: JSON requests with ids over one WebSocket. */
class FolliaClient {
  static connect() {
    // Node's WebSocket cannot set headers, so the token travels as a subprotocol.
    const socket = new WebSocket(`${baseUrl}/v1/ns/${namespace}/ws`, ["follia.v1", `follia.token.${token}`]);
    return new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve(new FolliaClient(socket)), { once: true });
      socket.addEventListener("error", () => reject(new Error(`could not connect to ${baseUrl}`)), { once: true });
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.waiting = new Map();
    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(event.data);
      // Frames without an id are server events (`hello`, `epoch_changed`).
      if (frame.id === undefined) {
        return;
      }
      this.waiting.get(frame.id)?.(frame);
      this.waiting.delete(frame.id);
    });
  }

  /** Sends one request; resolves with `{ result }` or `{ error }`. */
  request(op, args) {
    const id = this.nextId++;
    const request = op === "commit" ? { idempotency_key: crypto.randomUUID(), ...args } : args;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, op, ...request }));
    });
  }

  close() {
    this.socket.close(1000, "done");
  }
}

/** A short random pause between reading and writing, like a person typing. */
function think() {
  return new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 60)));
}

let conflicts = 0;
let commits = 0;

/**
 * Reads `path`, then commits `op` based on the version read; on a conflict,
 * reads again and retries.
 */
async function commitWithRetry(client, path, op, message) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const read = await client.request("read", { paths: [path] });
    const file = read.result?.files?.[0];
    if (file === undefined || file.content === undefined) {
      throw new Error(`cannot read ${path}: ${JSON.stringify(read.error ?? file)}`);
    }
    await think();
    const reply = await client.request("commit", {
      ops: [{ ...op, path, expect: file.version }],
      message,
    });
    if (reply.result !== undefined) {
      commits++;
      return;
    }
    if (reply.error?.status !== "conflict") {
      throw new Error(`commit to ${path} failed: ${JSON.stringify(reply.error)}`);
    }
    conflicts++;
  }
  throw new Error(`gave up on ${path} after ${MAX_ATTEMPTS} conflicts`);
}

const client = await FolliaClient.connect();
try {
  for (let round = 1; round <= rounds; round++) {
    const line = `<li>${runId} ${NAME} round ${round}</li>`;
    await commitWithRetry(
      client,
      "deck/index.html",
      { op: "edit", old: "<!-- gate:end -->", new: `${line}\n<!-- gate:end -->` },
      `${NAME}: round ${round} on the deck`,
    );
    await commitWithRetry(
      client,
      "data/prices.json",
      { op: "patch", ops: [{ op: "add", path: `/gate/${runId}-${NAME}-r${round}`, value: round }] },
      `${NAME}: round ${round} on the prices`,
    );
  }
  console.log(JSON.stringify({ writer: NAME, commits, conflicts }));
} catch (error) {
  console.error(`${NAME}: ${error.message}`);
  process.exitCode = 1;
} finally {
  client.close();
}

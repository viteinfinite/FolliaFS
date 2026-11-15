#!/usr/bin/env node
// Follia WebSocket demo: an agent and a human edit the same files.
//
//   1. UC1.3: both read a talk at v1, the human saves v2, and the agent's
//      edit based on v1 is rejected with a diff of the human's change.
//   2. UC2: a two-file commit whose read precondition is stale writes nothing.
//
// Usage (Node 22+, with `pnpm dev` running in worker/):
//   AGENT_TOKEN=dev-agent-token HUMAN_TOKEN=dev-human-token node scripts/ws-demo.mjs
//
// Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS (default
// demo), AGENT_TOKEN and HUMAN_TOKEN (see worker/.dev.vars.example).
// Every run writes under its own `demo-<timestamp>/` folder, so it can be rerun.

const baseUrl = process.env.FOLLIA_URL ?? "ws://localhost:8787";
const namespace = process.env.FOLLIA_NS ?? "demo";
const agentToken = process.env.AGENT_TOKEN;
const humanToken = process.env.HUMAN_TOKEN;

if (!agentToken || !humanToken) {
  console.error("Set AGENT_TOKEN and HUMAN_TOKEN (see worker/.dev.vars.example).");
  process.exit(1);
}

/** A minimal Follia client: JSON requests with ids over one WebSocket. */
class FolliaClient {
  static connect(token) {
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
      // Frames without an id are server events: `hello` on open, `epoch_changed` before a close.
      if (frame.id === undefined) {
        this.epoch = frame.epoch;
        return;
      }
      this.waiting.get(frame.id)?.(frame);
      this.waiting.delete(frame.id);
    });
  }

  /**
   * Sends one request; resolves with `{ result }` or `{ error }`. Every commit
   * carries a fresh idempotency key; a retry would resend the same one.
   */
  request(op, args) {
    const id = this.nextId++;
    const request = op === "commit" ? { idempotency_key: crypto.randomUUID(), ...args } : args;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, op, ...request }));
    });
  }

  /** Sends a request that is expected to succeed. */
  async ok(op, args) {
    const reply = await this.request(op, args);
    if (reply.error) {
      throw new Error(`${op} failed: ${JSON.stringify(reply.error)}`);
    }
    return reply.result;
  }

  close() {
    this.socket.close(1000, "done");
  }
}

function step(title) {
  console.log(`\n=== ${title}`);
}

function show(label, value) {
  console.log(`${label}: ${JSON.stringify(value, null, 2)}`);
}

/** One line per file: path, version and status. */
function summarize(files) {
  return files.map((file) => (file.status ? `${file.path} ${file.status}` : `${file.path} v${file.version}`));
}

const run = `demo-${Date.now()}`;
const talk = `${run}/talks/2026-12-my-talk.md`;
const prices = `${run}/data/prices.json`;
const catalog = `${run}/data/catalog.json`;

const agent = await FolliaClient.connect(agentToken);
const human = await FolliaClient.connect(humanToken);
console.log(`Connected agent and human to ${baseUrl}, namespace "${namespace}", run folder ${run}/`);

// ---------------------------------------------------------------------------
step("UC1.3 step 1: the agent creates the talk (expect: absent)");
const created = await agent.ok("commit", {
  ops: [
    {
      op: "write",
      path: talk,
      content: "---\ntitle: Files for agents\nspeaker: Simone\n---\n\nAn abstract about files.\nAgents and humans edit them.\nNobody overwrites anybody.\n",
      expect: "absent",
    },
  ],
  message: "draft the talk",
});
show("commit", created);

step("UC1.3 step 2: agent and human both read it");
const agentRead = await agent.ok("read", { paths: [talk] });
const humanRead = await human.ok("read", { paths: [talk] });
console.log(`agent sees ${summarize(agentRead.files)}, human sees ${summarize(humanRead.files)}`);

step("UC1.3 step 3: the human edits the abstract, based on v1");
const humanEdit = await human.ok("commit", {
  ops: [{ op: "edit", path: talk, old: "An abstract about files.", new: "An abstract about shared, live files.", expect: 1 }],
  message: "sharpen the abstract",
});
show("commit", humanEdit);

step("UC1.3 step 4: the agent edits, still based on v1, and is rejected");
const agentEdit = await agent.request("commit", {
  ops: [{ op: "edit", path: talk, old: "Nobody overwrites anybody.", new: "Nobody overwrites anybody, ever.", expect: 1 }],
  message: "punchier ending",
});
show("conflict", agentEdit.error);
if (agentEdit.error?.diff) {
  console.log("\ndiff, as the agent sees it:\n" + agentEdit.error.diff);
}

// ---------------------------------------------------------------------------
step("UC2 step 1: the agent publishes prices and catalog together");
await agent.ok("commit", {
  ops: [
    { op: "write", path: prices, content: '{"tea": 3}', expect: "absent" },
    { op: "write", path: catalog, content: '{"tea": "Green tea"}', expect: "absent" },
  ],
  message: "add tea",
});
const dataRead = await agent.ok("read", { paths: [prices, catalog] });
console.log(`agent read ${summarize(dataRead.files).join(", ")}`);

step("UC2 step 2: meanwhile the human fixes the catalog description");
await human.ok("commit", {
  ops: [{ op: "write", path: catalog, content: '{"tea": "Green tea, organic"}', expect: 1 }],
  message: "fix description",
});

step("UC2 step 3: list before the agent's commit");
const before = await agent.ok("list", { prefix: `${run}/data` });
show("list", before);

step("UC2 step 4: the agent adds coffee to both files, relying on catalog v1");
const uc2 = await agent.request("commit", {
  ops: [
    { op: "write", path: prices, content: '{"tea": 3, "coffee": 4}', expect: 1 },
    { op: "write", path: catalog, content: '{"tea": "Green tea", "coffee": "Coffee"}', expect: 1 },
  ],
  reads: [{ path: catalog, version: 1 }],
  message: "add coffee",
});
show("conflict", uc2.error);

step("UC2 step 5: list after: nothing was written");
const after = await agent.ok("list", { prefix: `${run}/data` });
show("list", after);
const unchanged = JSON.stringify(before) === JSON.stringify(after);
console.log(unchanged ? "unchanged: neither file moved, head_seq is the same" : "CHANGED: this should not happen");

agent.close();
human.close();

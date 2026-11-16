#!/usr/bin/env node
// End-to-end checks of `follia mcp` (the local MCP server) against a
// running worker, speaking MCP over stdio exactly as a host does.
//
// Usage, with `pnpm dev` running in worker/ and worker/.dev.vars copied from
// the example:
//
//   node scripts/mcp-e2e.mjs
//
// Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS (default
// demo), AGENT_TOKEN, HUMAN_TOKEN, READER_TOKEN, ADMIN_TOKEN (default: the
// example tokens). Every run writes under its own `mcp-e2e-<time>-<pid>/`
// folder. The human's edits go through the CLI (`follia edit`) with its own
// session file, as a second writer. The scoped-token scenario issues a token
// and revokes it at the end. Prints one PASS/FAIL line per scenario; exits
// non-zero if any failed. Tokens are never printed.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const URL = process.env.FOLLIA_URL ?? "ws://localhost:8787";
const NS = process.env.FOLLIA_NS ?? "demo";
const AGENT_TOKEN = process.env.AGENT_TOKEN ?? "dev-agent-token";
const HUMAN_TOKEN = process.env.HUMAN_TOKEN ?? "dev-human-token";
const READER_TOKEN = process.env.READER_TOKEN ?? "dev-reader-token";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "dev-admin-token";
const FOLLIA = join(ROOT, "target/debug/follia");
const RUN = `mcp-e2e-${Math.floor(Date.now() / 1000)}-${process.pid}`;
const WORK = mkdtempSync(join(tmpdir(), "mcp-e2e-"));

// --- an MCP host -------------------------------------------------------------

/** Spawns `follia mcp` and talks JSON-RPC to it over stdio. */
class McpHost {
  constructor(token) {
    const env = { ...process.env, FOLLIA_URL: URL, FOLLIA_TOKEN: token };
    delete env.FOLLIA_SESSION;
    delete env.FOLLIA_NS;
    this.child = spawn(FOLLIA, ["mcp", "--ns", NS], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.badLines = [];
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.exited = new Promise((resolve) => this.child.on("exit", (code) => resolve(code)));
    createInterface({ input: this.child.stdout }).on("line", (line) => this.onLine(line));
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.badLines.push(line);
      return;
    }
    if (message.jsonrpc !== "2.0" || !this.pending.has(message.id)) {
      this.badLines.push(line);
      return;
    }
    this.pending.get(message.id)(message);
    this.pending.delete(message.id);
  }

  /** Sends a request; resolves with the whole response message. */
  request(method, params = {}) {
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => {
      this.pending.set(id, resolve);
      setTimeout(() => reject(new Error(`no reply to ${method} within 60 s`)), 60_000).unref();
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return reply;
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async initialize() {
    const reply = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-e2e", version: "0" },
    });
    this.notify("notifications/initialized");
    return reply;
  }

  /** `tools/call`; returns the CallToolResult with `text` (all text content). */
  async call(name, args) {
    const reply = await this.request("tools/call", { name, arguments: args });
    if (reply.error) {
      throw new Error(`tools/call ${name}: JSON-RPC error ${JSON.stringify(reply.error)}`);
    }
    const result = reply.result;
    result.text = result.content.map((item) => item.text).join("\n");
    return result;
  }

  async close() {
    this.child.stdin.end();
    return this.exited;
  }
}

// --- the CLI, as the other writer ---------------------------------------------

/** Runs `follia ARGS` with a token and session file; never throws. */
function cli(token, session, args, input = "") {
  const env = { ...process.env, FOLLIA_URL: URL, FOLLIA_NS: NS, FOLLIA_TOKEN: token, FOLLIA_SESSION: session };
  try {
    const stdout = execFileSync(FOLLIA, args, { env, input, stdio: ["pipe", "pipe", "pipe"] });
    return { code: 0, stdout: stdout.toString() };
  } catch (error) {
    return { code: error.status, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
}

const HUMAN_SESSION = join(WORK, "human.json");
const ADMIN_SESSION = join(WORK, "admin.json");
const human = (args, input) => cli(HUMAN_TOKEN, HUMAN_SESSION, args, input);
const admin = (args, input) => cli(ADMIN_TOKEN, ADMIN_SESSION, args, input);

// --- scenarios -----------------------------------------------------------------

let failed = 0;
async function scenario(name, body) {
  const problems = [];
  const check = (label, ok, detail = "") => {
    if (!ok) problems.push(`${label}${detail ? `: ${detail}` : ""}`);
  };
  try {
    await body(check);
  } catch (error) {
    problems.push(`threw: ${error.stack ?? error}`);
  }
  if (problems.length === 0) {
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}`);
    for (const problem of problems) console.log(`  ${problem}`);
  }
}

const versionOf = (result, path) =>
  result.structuredContent?.files?.find((file) => file.path === path)?.version;

async function main() {
  const health = await fetch(`${URL.replace(/^ws/, "http")}/health`).catch(() => null);
  if (!health?.ok) {
    console.error(`No server at ${URL}: start it with \`pnpm dev\` in worker/.`);
    process.exit(1);
  }
  execFileSync("cargo", ["build", "--quiet", "--manifest-path", join(ROOT, "Cargo.toml"), "-p", "follia-cli"], {
    stdio: "inherit",
  });
  const created = admin(["namespace", "create"]);
  if (created.code !== 0) throw new Error(`namespace create exited ${created.code}`);

  const agent = new McpHost(AGENT_TOKEN);
  const talk = `${RUN}/talks/my-talk.md`;
  let scopedTokenId = null;

  await scenario("protocol: initialize, tools/list, ping, unknown tool and method", async (check) => {
    const init = await agent.initialize();
    check("protocol version echoed", init.result?.protocolVersion === "2025-06-18", JSON.stringify(init));
    check("server name", init.result?.serverInfo?.name === "follia");
    const list = await agent.request("tools/list");
    const tools = list.result.tools;
    const names = tools.map((tool) => tool.name);
    for (const name of ["read", "list", "write", "edit", "regex_replace", "patch", "commit", "log", "blame", "revert", "lease", "leases", "mv", "rm"]) {
      check(`tool ${name} listed`, names.includes(name));
    }
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    check("read is read-only", byName.read.annotations.readOnlyHint === true);
    check("rm is destructive", byName.rm.annotations.destructiveHint === true);
    check("edit schema is closed", byName.edit.inputSchema.additionalProperties === false);
    check("ping", JSON.stringify((await agent.request("ping")).result) === "{}");
    const unknownTool = await agent.request("tools/call", { name: "exec", arguments: {} });
    check("unknown tool is -32602", unknownTool.error?.code === -32602, JSON.stringify(unknownTool));
    const unknownMethod = await agent.request("prompts/list");
    check("unknown method is -32601", unknownMethod.error?.code === -32601);
  });

  await scenario("UC1.1: read, edit, version +1", async (check) => {
    const missing = await agent.call("read", { paths: [talk] });
    check("missing file reported", !missing.isError && missing.text.includes("does not exist"), missing.text);
    const created = await agent.call("write", {
      path: talk,
      content: "---\ntitle: My talk\n---\nAn abstract about files.\nAgents edit them.\n",
      create: true,
      message: "Create the talk",
    });
    check("created v1", !created.isError && versionOf(created, talk) === 1, created.text);

    const read = await agent.call("read", { paths: [talk] });
    check("read v1", versionOf(read, talk) === 1, read.text);
    check("content shown", read.text.includes("An abstract about files."));
    const edited = await agent.call("edit", {
      path: talk,
      old: "An abstract about files.\nAgents edit them.\n",
      new: "An abstract about shared files.\nAgents and humans edit them.\n",
    });
    check("edit succeeded", !edited.isError, edited.text);
    check("version +1", versionOf(edited, talk) === 2, JSON.stringify(edited.structuredContent));
    check("seq returned", Number.isInteger(edited.structuredContent?.seq));
  });

  await scenario("UC1.3: stale edit after a human's CLI edit conflicts with the diff; re-read, retry", async (check) => {
    const humanRead = human(["read", talk]);
    check("human read", humanRead.code === 0, humanRead.stderr);
    const humanEdit = human(["edit", talk, "--old", "shared files.", "--new", "shared, versioned files."]);
    check("human edit exit 0", humanEdit.code === 0, humanEdit.stderr);

    // The agent still has version 2 in its context.
    const stale = await agent.call("edit", { path: talk, old: "Agents and humans", new: "Agents and people" });
    check("isError", stale.isError === true, stale.text);
    check("conflict status", stale.structuredContent?.status === "conflict");
    check("names the human writer", stale.text.includes("alice-ui (human)"), stale.text);
    check("has the diff", stale.text.includes("-An abstract about shared files.") && stale.text.includes("+An abstract about shared, versioned files."), stale.text);
    check("says to re-read", stale.text.includes("Read the file again"));
    check("notice line", stale.text.includes(`Changed since you read: ${talk} (v3 by alice-ui)`), stale.text);

    const reread = await agent.call("read", { paths: [talk] });
    check("re-read v3", versionOf(reread, talk) === 3);
    check("re-read shows their text", reread.text.includes("shared, versioned files."));
    const retry = await agent.call("edit", { path: talk, old: "Agents and humans", new: "Agents and people" });
    check("retry succeeds at v4", !retry.isError && versionOf(retry, talk) === 4, retry.text);
  });

  await scenario("a write without a prior read is refused with a hint", async (check) => {
    const other = `${RUN}/human-notes.md`;
    const humanWrite = human(["write", other, "--create"], "notes\n");
    check("human created a file", humanWrite.code === 0, humanWrite.stderr);
    const blind = await agent.call("edit", { path: other, old: "notes", new: "agent notes" });
    check("isError", blind.isError === true, blind.text);
    check("hint to read first", blind.text.includes("Call read on it first"), blind.text);
    const overwrite = await agent.call("write", { path: other, content: "replaced\n" });
    check("blind whole-file write refused", overwrite.isError === true && overwrite.text.includes("no known version"), overwrite.text);
    const expectArg = await agent.call("edit", { path: other, old: "notes", new: "x", expect: 1 });
    check("no expect argument", expectArg.isError === true && expectArg.text.includes("unknown field `expect`"), expectArg.text);
  });

  await scenario("multi-file commit: atomic, read set honoured", async (check) => {
    const prices = `${RUN}/data/prices.json`;
    const catalog = `${RUN}/data/catalog.json`;
    const create = await agent.call("commit", {
      message: "Add the widget",
      ops: [
        { op: "write", path: prices, content: '{"widget": 10}\n', create: true },
        { op: "write", path: catalog, content: '{"widget": "A widget"}\n', create: true },
      ],
    });
    check("both created in one commit", !create.isError && create.structuredContent?.files?.length === 2, create.text);
    await agent.call("read", { paths: [prices, catalog] });
    const update = await agent.call("commit", {
      message: "Widget price and name",
      ops: [
        { op: "patch", path: prices, patch: [{ op: "replace", path: "/widget", value: 12 }] },
        { op: "edit", path: catalog, old: "A widget", new: "The widget" },
      ],
    });
    check("updated together", !update.isError && versionOf(update, prices) === 2 && versionOf(update, catalog) === 2, update.text);

    // A stale op makes the whole commit fail: nothing lands.
    human(["read", catalog]);
    const humanEdit = human(["edit", catalog, "--old", "The widget", "--new", "The blue widget"]);
    check("human edited the catalog", humanEdit.code === 0, humanEdit.stderr);
    await agent.call("read", { paths: [prices] });
    const stale = await agent.call("commit", {
      ops: [
        { op: "patch", path: prices, patch: [{ op: "replace", path: "/widget", value: 15 }] },
        { op: "edit", path: catalog, old: "The widget", new: "The cheap widget" },
      ],
    });
    check("conflict", stale.isError === true && stale.structuredContent?.status === "conflict", stale.text);
    const after = await agent.call("read", { paths: [prices] });
    check("prices unchanged", versionOf(after, prices) === 2 && after.text.includes('"widget": 12'), after.text);
  });

  await scenario("log and blame", async (check) => {
    const log = await agent.call("log", { path: talk });
    check("not an error", !log.isError, log.text);
    const authors = (log.structuredContent?.commits ?? []).map((commit) => commit.author);
    check("agent and human in the log", authors.includes("claude-agent") && authors.includes("alice-ui"), JSON.stringify(authors));
    check("text lists seqs", /#\d+ alice-ui \(human\)/.test(log.text), log.text);
    const blame = await agent.call("blame", { path: talk });
    check("blame names authors", !blame.isError && blame.text.includes("alice-ui") && blame.text.includes("claude-agent"), blame.text);
  });

  await scenario("forbidden from a read-only token and a scoped token", async (check) => {
    const reader = new McpHost(READER_TOKEN);
    await reader.initialize();
    const read = await reader.call("read", { paths: [talk] });
    check("reader can read", !read.isError && versionOf(read, talk) === 4, read.text);
    const edit = await reader.call("edit", { path: talk, old: "Agents and people", new: "Readers" });
    check("reader edit forbidden", edit.isError === true && edit.structuredContent?.status === "forbidden", edit.text);
    check("forbidden text", edit.text.startsWith("Forbidden:"), edit.text);
    check("reader exits cleanly", (await reader.close()) === 0);

    const issued = admin(["token", "create", "--name", `${RUN}-scoped`, "--kind", "agent", "--path", `${RUN}/allowed/**`, "--expires-in", "1h"]);
    check("token issued", issued.code === 0, issued.stderr);
    const token = JSON.parse(issued.stdout);
    scopedTokenId = token.id;
    const scoped = new McpHost(token.token);
    await scoped.initialize();
    const outside = await scoped.call("read", { paths: [talk] });
    check("read outside the globs forbidden", outside.isError === true && outside.structuredContent?.status === "forbidden", outside.text);
    const inside = `${RUN}/allowed/note.md`;
    await scoped.call("read", { paths: [inside] });
    const write = await scoped.call("write", { path: inside, content: "ok\n", create: true });
    check("write inside the globs", !write.isError && versionOf(write, inside) === 1, write.text);
    check("scoped exits cleanly", (await scoped.close()) === 0);
  });

  await scenario("argument errors and stdout carries protocol only", async (check) => {
    const missing = await agent.call("edit", { path: talk, old: "x" });
    check("missing field is a tool error", missing.isError === true && missing.text.includes("missing field `new`"), missing.text);
    const badPath = await agent.call("read", { paths: ["../etc/passwd"] });
    check("bad path is a tool error", badPath.isError === true && badPath.text.includes("invalid path"), badPath.text);
    check("no stray stdout lines", agent.badLines.length === 0, JSON.stringify(agent.badLines));
    check("no token on stderr", !agent.stderr.includes(AGENT_TOKEN));
    check("agent exits cleanly", (await agent.close()) === 0);
  });

  if (scopedTokenId) admin(["token", "revoke", scopedTokenId]);
  rmSync(WORK, { recursive: true, force: true });
  console.log(failed === 0 ? "All MCP scenarios passed." : `${failed} MCP scenario(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  rmSync(WORK, { recursive: true, force: true });
  process.exit(1);
});

import { connect, ConflictError } from "../../packages/client-ts/src/index.ts";

const budget = document.body.dataset.story === "budget";
const $ = selector => document.querySelector(selector);
const heading = $("#heading");
const copy = $("#story");
const next = $("#next");
const input = $("#edit input");
const evidence = [];
let paths, prefix, draft, release;
let stage = 0;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function showFiles(read) {
  const visual = $("#visual");
  visual.replaceChildren();
  for (const file of read.files) {
    if (typeof file.content !== "string") throw new Error("File unavailable: " + file.path);
    const panel = element("div", budget ? "budget-card" : "price-card", "");
    const name = file.path.split("/").pop();
    const label = budget ? "Current spending limit" : name === "catalog.txt" ? "Product catalog" : "Checkout";
    panel.append(element("p", "caption", label), element("div", budget ? "amount" : "price", file.content));
    if (!budget) panel.append(element("div", "unit", "per month"));
    panel.append(element("code", "file", name + " · v" + file.version));
    visual.append(panel);
  }
  $("#receipt").textContent = "Read from Worker   /   Epoch " + read.epoch + " · head #" + read.head_seq;
}

function note(operation, result) {
  evidence.push({ operation, result });
  $("pre").textContent = JSON.stringify(evidence, null, 2);
  return result;
}

function startScreen() {
  $("#label").textContent = budget ? "Pilot allocation" : "Monthly subscription";
  $("#premise").textContent = budget
    ? "Can a director’s decision survive an agent working from yesterday’s numbers?"
    : "Can a team change a price in two places and reverse the release in one move?";
  heading.textContent = budget ? "Open a pilot budget." : "Open a subscription release.";
  copy.textContent = budget ? "Create the agent’s $120,000 draft, then choose the cap you want to approve." :
    "Create a $49 subscription, choose a new price, and watch the catalog and checkout change together.";
  $("#visual").replaceChildren(element("p", "caption", "Waiting for the first commit"));
  $("#phase").textContent = "New workspace";
  $("#receipt").textContent = "Local Worker · demo namespace";
}

async function execute(client) {
  if (stage === 0) {
    prefix = "briefings/" + crypto.randomUUID();
    paths = (budget ? ["budget.txt"] : ["catalog.txt", "checkout.txt"]).map(name => prefix + "/" + name);
    $("#run").textContent = "Run folder · " + prefix;
    const content = budget ? "$120,000" : "$49";
    const seed = note("Create live files", await client.commit({
      message: budget ? "Draft pilot budget" : "Set monthly plan price",
      ops: paths.map(path => ({ op: "write", path, content, expect: "absent" })),
    }));
    draft = note("Read initial versions", await client.read(paths, { at_seq: seed.seq, epoch: seed.epoch }));
    showFiles(draft);
    heading.textContent = budget ? "Set the director’s cap." : "Choose the launch price.";
    copy.textContent = budget ? "The agent holds a copy of its draft. Save the director’s decision before the agent submits that copy." :
      "Publish your monthly price to the catalog and checkout in a single commit.";
    $("#phase").textContent = "01 / 03 · Created #" + seed.seq;
    $("#edit span").textContent = budget ? "Approved limit (USD)" : "Monthly price (USD)";
    input.value = budget ? 80000 : 59;
    $("#edit").hidden = false;
    next.textContent = budget ? "Save director’s cap →" : "Publish both prices →";
  } else if (stage === 1) {
    const content = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(input.valueAsNumber);
    release = note("Commit change", await client.commit({
      epoch: draft.epoch,
      message: (budget ? "Approve pilot cap of " : "Publish monthly price of ") + content,
      ops: draft.files.map(file => ({ op: "write", path: file.path, content, expect: file.version })),
    }));
    showFiles(note("Read published snapshot", await client.read(paths, { at_seq: release.seq, epoch: release.epoch })));
    $("#edit").hidden = true;
    $("#phase").textContent = "02 / 03 · Published #" + release.seq;
    heading.textContent = budget ? "Challenge the approved cap." : "Reverse this release.";
    copy.textContent = budget ? "Submit the agent’s original draft with the file version it actually read." :
      "Ask FolliaFS to revert commit #" + release.seq + ". Then read both files and the commit history.";
    next.textContent = budget ? "Submit stale draft →" : "Revert release →";
  } else {
    if (budget) {
      const original = draft.files[0];
      try {
        const unexpected = await client.commit({
          message: "Submit earlier agent draft",
          epoch: draft.epoch,
          ops: [{ op: "write", path: original.path, content: original.content, expect: original.version }],
        });
        note("Agent write accepted", unexpected);
        throw new Error("The Worker accepted the stale write.");
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        note("Agent write rejected", error.body);
      }
    } else {
      note("Revert release", await client.revert({ seq: release.seq, epoch: release.epoch, paths, message: "Restore previous plan price" }));
    }
    const current = note("Read current files", await client.read(paths, { epoch: release.epoch }));
    showFiles(current);
    note("Read commit history", await client.log({ prefix: prefix + "/", epoch: release.epoch }));
    $("#phase").textContent = "03 / 03 · " + (budget ? "Conflict" : "Reverted");
    heading.textContent = budget ? "The agent’s draft was rejected." : "The release was reversed.";
    copy.textContent = budget ? `The agent tried to save ${draft.files[0].content} using version ${draft.files[0].version}. FolliaFS rejected that write. The budget file still reads ${current.files[0].content} at version ${current.files[0].version}.` :
      "The catalog now reads " + current.files[0].content + " and checkout reads " + current.files[1].content + ". Expand the responses to inspect the revert and its author.";
    next.textContent = "Start another run →";
  }
  stage++;
}

async function advance() {
  if (next.disabled) return;
  if (stage === 1 && !input.reportValidity()) return;
  if (stage >= 3) {
    stage = 0;
    evidence.length = 0;
    $("pre").textContent = "";
    $("#edit").hidden = true;
    startScreen();
  }
  next.disabled = true;
  input.disabled = true;
  $("#status").textContent = "Contacting Worker…";
  let client;
  try {
    const asHuman = budget ? stage === 1 : stage === 2;
    client = await connect({ url: location.origin, namespace: "demo", token: asHuman ? "dev-human-token" : "dev-agent-token" });
    await execute(client);
    $("#status").textContent = budget && stage === 3 ? "Agent write rejected" : budget && stage === 2 ? "Director’s cap saved" : "Worker confirmed";
  } catch (error) {
    note("Operation failed", error.body ?? error.message);
    $("#status").textContent = "Run interrupted";
    heading.textContent = "The run stopped.";
    copy.textContent = error.message;
    $("#edit").hidden = true;
    next.textContent = "Start a fresh run →";
    stage = 3;
  } finally {
    client?.close();
    next.disabled = false;
    input.disabled = false;
  }
}

next.addEventListener("click", advance);
startScreen();

// Keeps the IPC contract (types/ipc-contract.d.ts: what each channel carries,
// which both type-checks hold main's handlers and the pages' bridge to) equal
// to the channels that exist: main/ipc-roles.js for page → main sends and
// invokes, preload.js LISTEN for main → page pushes. A channel added on one
// side without the other fails here, so the contract can't drift from the
// role table and quietly check against a stale picture. Also holds its
// optional payloads equal to main/ipc-payloads.js's runtime checks.
//
// The contract is read as text: no tsc run.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { ROLES } = require("../main/ipc-roles");
const { PAYLOADS } = require("../main/ipc-payloads");

const ROOT = path.join(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8").replace(/\r\n/g, "\n");

// One contract interface, read back as channel → its entry's text. An entry
// starts on a line `  "channel": {` (or is `  "channel": IpcNone;`) and
// ends on the line that closes it (the same line, or a later `  };`); every line at that indent must be one
// of those, so an entry in a format this parser doesn't know fails instead
// of being skipped.
function contractEntries(name) {
  const block = new RegExp(`^interface ${name} \\{\\n([\\s\\S]*?)^\\}$`, "m").exec(read("types", "ipc-contract.d.ts"));
  assert.ok(block, `types/ipc-contract.d.ts should declare interface ${name}`);
  const entries = new Map();
  let open = null;
  for (const line of block[1].split("\n")) {
    if (!/^ {2}\S/.test(line)) {
      if (open) entries.set(open, `${entries.get(open)}\n${line}`);
      else assert.strictEqual(line, "", `${name}: unexpected line ${JSON.stringify(line)}`);
      continue;
    }
    const m = /^ {2}"([^"]+)": (\{.*|IpcNone;)$/.exec(line);
    if (m) {
      assert.ok(!entries.has(m[1]), `${name}: ${m[1]} is declared twice`);
      entries.set(m[1], m[2]);
      open = m[2].endsWith(";") ? null : m[1];
    } else {
      assert.ok(open && line === "  };", `${name}: unexpected line ${JSON.stringify(line)}`);
      entries.set(open, `${entries.get(open)}\n${line}`);
      open = null;
    }
  }
  assert.strictEqual(open, null, `${name}: ${open} is never closed`);
  return entries;
}

// preload.js ROLES (LISTEN included), evaluated from its source: a plain
// object literal of string arrays (as test/renderer-types.test.js reads it).
function preloadRoles() {
  const match = /^const ROLES = (\{[\s\S]*?\n\});$/m.exec(read("preload.js"));
  assert.ok(match, "preload.js should declare `const ROLES = { … };`");
  return vm.runInNewContext(`(${match[1]})`);
}

const union = (lists) => [...new Set(lists.flat())].sort();
const keys = (entries) => [...entries.keys()].sort();

test("every invoke channel in main/ipc-roles.js has a contract entry, and only those", () => {
  assert.deepStrictEqual(
    keys(contractEntries("IpcInvokeContract")),
    union(Object.values(ROLES).map((role) => role.INVOKE)),
  );
});

test("every send channel in main/ipc-roles.js has a contract entry, and only those", () => {
  assert.deepStrictEqual(
    keys(contractEntries("IpcSendContract")),
    union(Object.values(ROLES).map((role) => role.SEND)),
  );
});

test("every main → page push preload.js lets a page listen to has a contract entry, and only those", () => {
  assert.deepStrictEqual(
    keys(contractEntries("IpcEventContract")),
    union(Object.values(preloadRoles()).map((role) => role.LISTEN)),
  );
});

test("a payload main accepts left out is optional in the contract, and one it requires is not", () => {
  const entries = new Map([...contractEntries("IpcInvokeContract"), ...contractEntries("IpcSendContract")]);
  for (const [channel, check] of Object.entries(PAYLOADS)) {
    assert.ok(entries.has(channel), `${channel}: main/ipc-payloads.js checks a channel the contract lacks`);
    const entry = entries.get(channel);
    const declared = /\bpayload\?:/.test(entry) ? "optional" : /\bpayload:/.test(entry) ? "required" : "none";
    assert.strictEqual(
      declared,
      check(undefined) ? "optional" : "required",
      `${channel}: the contract's payload should match main/ipc-payloads.js`,
    );
  }
});

test("the parser reads every entry: one per channel line in each contract interface", () => {
  // A miscount here means an entry hides behind a format contractEntries
  // doesn't recognize.
  const source = read("types", "ipc-contract.d.ts");
  for (const name of ["IpcInvokeContract", "IpcSendContract", "IpcEventContract"]) {
    const block = new RegExp(`^interface ${name} \\{\\n([\\s\\S]*?)^\\}$`, "m").exec(source)[1];
    assert.strictEqual(contractEntries(name).size, block.match(/^ {2}"/gm).length, name);
  }
});

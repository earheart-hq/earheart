// Keeps the renderer type-check's hand-kept declarations (renderer/types/,
// checked by tsconfig.renderer.json, epic #427 M6) equal to what they
// describe, so they cannot drift and quietly check against a stale picture.
// Both are read as text: no tsc run, no DOM, no Electron.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8").replace(/\r\n/g, "\n");

// preload.js ROLES, evaluated from its source: a plain object literal of
// string arrays, so running it on its own yields exactly what the bridge uses.
function preloadRoles() {
  const match = /^const ROLES = (\{[\s\S]*?\n\});$/m.exec(read("preload.js"));
  assert.ok(match, "preload.js should declare `const ROLES = { … };`");
  return vm.runInNewContext(`(${match[1]})`);
}

// renderer/types/bridge.d.ts EarheartRoles, read back into the same shape:
// role → { LISTEN, SEND, INVOKE } channel lists in file order.
function declaredRoles() {
  const block = /^interface EarheartRoles \{\n([\s\S]*?)^\}$/m.exec(read("renderer", "types", "bridge.d.ts"));
  assert.ok(block, "bridge.d.ts should declare interface EarheartRoles");
  const roles = {};
  let role = null;
  let kind = null;
  for (const line of block[1].split("\n")) {
    const roleLine = /^ {2}([a-z]+): \{$/.exec(line);
    const kindLine = /^ {4}(listen|send|invoke):((?: "[^"]+"(?: \|)?)*|( never))?;?$/.exec(line);
    const channelLine = /^ {6}\| "([^"]+)";?$/.exec(line);
    if (roleLine) {
      role = { LISTEN: [], SEND: [], INVOKE: [] };
      roles[roleLine[1]] = role;
    } else if (kindLine) {
      kind = kindLine[1].toUpperCase();
      // A short union fits on the kind's own line: `listen: "a" | "b";`.
      for (const [, channel] of (kindLine[2] || "").matchAll(/"([^"]+)"/g)) role[kind].push(channel);
    } else if (channelLine) {
      role[kind].push(channelLine[1]);
    } else {
      assert.match(line, /^ {2}\};$|^$/, `bridge.d.ts: unexpected line in EarheartRoles: ${JSON.stringify(line)}`);
    }
  }
  return roles;
}

test("bridge.d.ts declares exactly the channels preload.js allows, per role", () => {
  const actual = preloadRoles();
  const declared = declaredRoles();
  assert.deepStrictEqual(Object.keys(declared).sort(), Object.keys(actual).sort(), "the same window roles");
  for (const [role, lists] of Object.entries(actual)) {
    for (const kind of ["LISTEN", "SEND", "INVOKE"]) {
      assert.deepStrictEqual(
        [...declared[role][kind]].sort(),
        [...lists[kind]].sort(),
        `${role} ${kind}: renderer/types/bridge.d.ts should list what preload.js allows`
      );
    }
  }
});

test("bridge.d.ts reads every line of EarheartRoles", () => {
  // The parser above must not silently skip channels: a channel missing from
  // a role would hide behind a format it does not recognize.
  const declared = declaredRoles();
  const count = Object.values(declared).reduce((n, r) => n + r.LISTEN.length + r.SEND.length + r.INVOKE.length, 0);
  const quoted = /^interface EarheartRoles \{\n([\s\S]*?)^\}$/m
    .exec(read("renderer", "types", "bridge.d.ts"))[1]
    .match(/"[^"]+"/g).length;
  assert.strictEqual(count, quoted);
});

test("page-ids.d.ts matches the pages' markup (rerun scripts/gen-page-ids.js)", () => {
  const { OUTPUT, render } = require("../scripts/gen-page-ids");
  assert.strictEqual(
    fs.readFileSync(OUTPUT, "utf8").replace(/\r\n/g, "\n"),
    render().replace(/\r\n/g, "\n"),
    "renderer/types/page-ids.d.ts is stale: run `node scripts/gen-page-ids.js`"
  );
});

test("gen-page-ids maps each id to the tag that carries it", () => {
  const out = require("../scripts/gen-page-ids").render();
  // Spot checks on known controls, so a regex that matched the wrong
  // attribute (data-id, aria-describedby) would show.
  assert.match(out, /^interface SettingsPageIds \{[\s\S]*?^ {2}"open-wizard": "button";$/m);
  assert.match(out, /^interface CorrectionPageIds \{[\s\S]*?^ {2}"transcript": "textarea";$/m);
  assert.doesNotMatch(out, /"[^"]*": "(?![a-z][a-z0-9-]*")/);
});

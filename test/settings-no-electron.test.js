// main/settings.js loads where there is no `electron` module at all (#427):
// a unit test, a script or a plain Node tool can use its pure parts
// (DEFAULTS, deepMerge, migrateLegacy) without Electron installed. Run in a
// child process so `electron` can be made unresolvable for every module the
// settings load pulls in, not just the ones this file happens to require.

const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const SETTINGS = path.join(__dirname, "..", "main", "settings.js");

// Hide `electron` from the resolver, require settings.js, then report what it
// exported and what using its file-backed parts does.
const CHILD = `
const Module = require("node:module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "electron") {
    throw Object.assign(new Error("Cannot find module 'electron'"), { code: "MODULE_NOT_FOUND" });
  }
  return resolve.call(this, request, ...rest);
};
const assert = require("node:assert");
assert.throws(() => require("electron"), { code: "MODULE_NOT_FOUND" });
const settings = require(process.argv[1]);
const merged = settings.deepMerge(settings.DEFAULTS, { overlay: { x: 1 } });
let used;
try {
  settings.isFirstRun();
} catch (err) {
  used = err.message;
}
console.log(JSON.stringify({ keys: Object.keys(settings), x: merged.overlay.x, used }));
`;

test("settings.js loads without the electron module, and says so when asked for its file", () => {
  const child = spawnSync(process.execPath, ["-e", CHILD, SETTINGS], { encoding: "utf8" });
  assert.strictEqual(child.status, 0, child.stderr);
  const out = JSON.parse(child.stdout.trim().split("\n").pop());
  assert.ok(out.keys.includes("init") && out.keys.includes("DEFAULTS"), out.keys.join(", "));
  assert.strictEqual(out.x, 1);
  // Locating settings.json needs Electron's userData path: without it the
  // error names the cause instead of a TypeError on an undefined `app`.
  assert.match(out.used, /settings\.json needs Electron's app/);
});

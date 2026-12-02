// main/util/debug-switches.js: which launches a release build refuses.

const { test } = require("node:test");
const assert = require("node:assert");
const { debugSwitchIn, findDebugSwitch, DEBUG_SWITCHES } = require("../main/util/debug-switches");

const EXE = "/opt/Earheart/earheart";

test("debugging switches are found, with or without a value", () => {
  for (const [arg, name] of [
    ["--remote-debugging-port=9333", "remote-debugging-port"],
    ["--remote-debugging-port", "remote-debugging-port"],
    ["--remote-debugging-pipe", "remote-debugging-pipe"],
    ["--remote-debugging-address=0.0.0.0", "remote-debugging-address"],
    ["--REMOTE-DEBUGGING-PORT=1", "REMOTE-DEBUGGING-PORT"],
    ["-remote-debugging-port=9333", "remote-debugging-port"],
    ["--inspect", "inspect"],
    ["--inspect=9229", "inspect"],
    ["--inspect-brk=0", "inspect-brk"],
    ["--inspect-port=9229", "inspect-port"],
    ["--js-flags=--allow-natives-syntax", "js-flags"],
  ]) {
    assert.strictEqual(findDebugSwitch([EXE, arg], "linux"), name, arg);
  }
});

test("a switch after `--` or among other arguments still counts", () => {
  assert.strictEqual(
    findDebugSwitch([EXE, "--hidden", "--", "--remote-debugging-port=1"], "linux"),
    "remote-debugging-port"
  );
});

test("Windows also takes /switch", () => {
  assert.strictEqual(
    findDebugSwitch(["C:\\Earheart.exe", "/remote-debugging-port=9333"], "win32"),
    "remote-debugging-port"
  );
  assert.strictEqual(findDebugSwitch([EXE, "/remote-debugging-port=9333"], "linux"), null, "a path elsewhere");
});

test("the app's own flags and look-alikes pass", () => {
  for (const arg of [
    "--hidden",
    "--toggle",
    "--smoke-test",
    "--engine-check",
    "--no-sandbox",
    "--inspector-theme",
    "remote-debugging-port=1",
    "/home/u/inspect",
  ]) {
    assert.strictEqual(findDebugSwitch([EXE, arg], "linux"), null, arg);
  }
});

test("what Chromium parsed counts too", () => {
  const asked = [];
  const commandLine = {
    hasSwitch: (name) => {
      asked.push(name);
      return name === "js-flags";
    },
  };
  assert.strictEqual(debugSwitchIn({ argv: [EXE], platform: "linux", commandLine }), "js-flags");
  assert.deepStrictEqual(asked, DEBUG_SWITCHES, "every name is asked");
  assert.strictEqual(
    debugSwitchIn({ argv: [EXE, "--toggle"], platform: "linux", commandLine: { hasSwitch: () => false } }),
    null
  );
  assert.ok(DEBUG_SWITCHES.every((name) => findDebugSwitch([`--${name}`], "linux") === name));
});

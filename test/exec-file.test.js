// execFileAsync is the single entry point for platform tools (PowerShell
// SendKeys paste, voice-command helpers, mic probe). On Windows each of those
// spawns a console process; without windowsHide it can flash a window and
// steal focus right before SendKeys fires. child_process is stubbed so the
// options can be inspected without spawning anything.

const { test } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

function loadWithExecFile(execFile) {
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "node:child_process") return { execFile };
    return realLoad.call(this, request, ...rest);
  };
  const file = require.resolve("../main/util/exec-file");
  delete require.cache[file];
  try {
    return require(file);
  } finally {
    Module._load = realLoad;
    delete require.cache[file];
  }
}

function recorder() {
  const calls = [];
  const execFile = (cmd, args, options, cb) => {
    calls.push({ cmd, args, options });
    cb(null, "ok", "");
  };
  return { calls, execFile };
}

test("execFileAsync hides the console window by default", async () => {
  const { calls, execFile } = recorder();
  const { execFileAsync } = loadWithExecFile(execFile);
  assert.strictEqual(await execFileAsync("powershell.exe", ["-NoProfile"]), "ok");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].options.windowsHide, true);
  assert.strictEqual(calls[0].options.timeout, 10000);
});

test("execFileAsync keeps windowsHide alongside caller options", async () => {
  const { calls, execFile } = recorder();
  const { execFileAsync } = loadWithExecFile(execFile);
  const signal = new AbortController().signal;
  await execFileAsync("powershell.exe", [], { timeout: 5000, signal });
  assert.strictEqual(calls[0].options.windowsHide, true);
  assert.strictEqual(calls[0].options.timeout, 5000);
  assert.strictEqual(calls[0].options.signal, signal);
});

test("a caller can still override windowsHide", async () => {
  const { calls, execFile } = recorder();
  const { execFileAsync } = loadWithExecFile(execFile);
  await execFileAsync("tool", [], { windowsHide: false });
  assert.strictEqual(calls[0].options.windowsHide, false);
});

// earheart --enter (main/output/press-enter.js): the Enter keystroke per
// platform, through the same tools as the paste keystroke. The tools are
// faked; the macOS script is compiled on a Mac (CI's macos-latest).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { decodeArgs, toolName } = require("./helpers/powershell");
const { pressEnter, MAC_ENTER_SCRIPT } = require("../main/output/press-enter");

/**
 * A fake exec that records [tool, argv] and answers with `respond`.
 * @param {(cmd: string, args: string[]) => string | Error} [respond]
 */
function fakeExec(respond = () => "") {
  /** @type {[string, string[]][]} */
  const calls = [];
  /** @param {string} cmd @param {string[]} args */
  const exec = async (cmd, args) => {
    calls.push([toolName(cmd), decodeArgs(args)]);
    const out = respond(toolName(cmd), args);
    if (out instanceof Error) throw out;
    return out;
  };
  return { exec, calls };
}

test("macOS: System Events presses Return, with Earheart's pid to skip itself", async () => {
  const { exec, calls } = fakeExec(() => "pressed\n");
  assert.equal(await pressEnter({ platform: "darwin", exec, pid: 4242 }), "pressed");
  assert.equal(calls.length, 1);
  const [tool, args] = calls[0];
  assert.equal(tool, "osascript");
  assert.deepEqual(args, [...MAC_ENTER_SCRIPT, "4242"]);
  assert.ok(MAC_ENTER_SCRIPT.includes("key code 36"));
});

test("macOS: nothing is pressed into Earheart's own window", async () => {
  const { exec } = fakeExec(() => "self\n");
  assert.equal(await pressEnter({ platform: "darwin", exec, pid: 4242 }), "self");
});

test("Windows: SendKeys sends {ENTER}", async () => {
  const { exec, calls } = fakeExec();
  assert.equal(await pressEnter({ platform: "win32", exec }), "pressed");
  assert.equal(calls.length, 1);
  assert.match(calls[0][1].join(" "), /SendWait\('\{ENTER\}'\)/);
});

test("Linux X11: xdotool presses Return", async () => {
  const { exec, calls } = fakeExec();
  await pressEnter({ platform: "linux", exec, wayland: () => false, hasCommand: () => true });
  assert.deepEqual(calls, [["xdotool", ["key", "--clearmodifiers", "Return"]]]);
});

test("Linux Wayland: wtype first, then ydotool, then xdotool, until one works", async () => {
  const { exec, calls } = fakeExec((cmd) => (cmd === "wtype" ? new Error("compositor unsupported") : ""));
  await pressEnter({ platform: "linux", exec, wayland: () => true, hasCommand: () => true });
  assert.deepEqual(calls, [
    ["wtype", ["-k", "Return"]],
    ["ydotool", ["key", "28:1", "28:0"]],
  ]);
});

test("Linux: only installed tools are tried, and none installed is an error", async () => {
  const { exec, calls } = fakeExec();
  await pressEnter({ platform: "linux", exec, wayland: () => true, hasCommand: (c) => c === "xdotool" });
  assert.deepEqual(
    calls.map(([cmd]) => cmd),
    ["xdotool"]
  );
  await assert.rejects(
    pressEnter({ platform: "linux", exec, wayland: () => false, hasCommand: () => false }),
    /No keystroke tool found/
  );
});

test("Linux: the last tool's failure is reported when every one fails", async () => {
  const { exec } = fakeExec((cmd) => new Error(`${cmd} failed`));
  await assert.rejects(
    pressEnter({ platform: "linux", exec, wayland: () => true, hasCommand: () => true }),
    /xdotool failed/
  );
});

test("the macOS Enter script compiles", { skip: process.platform !== "darwin" && "needs macOS (osacompile)" }, () => {
  const { execFileSync } = require("node:child_process");
  const out = path.join(os.tmpdir(), `earheart-enter-${process.pid}.scpt`);
  try {
    execFileSync("osacompile", ["-o", out, ...MAC_ENTER_SCRIPT], { timeout: 30000 });
    assert.ok(fs.existsSync(out));
  } finally {
    fs.rmSync(out, { force: true });
  }
});

// The native edges of a voice command (main/commands/platform.js, #344), with
// the platform tools faked: which keystroke is sent per OS, how held modifiers
// and a secure field are read, what counts as a fingerprint of the focused
// window, and which desktops can only Copy.

const { test } = require("node:test");
const assert = require("node:assert");

// Output of the electron stub isn't needed; platform.js pulls deliver for its
// default helpers, which load Electron. Stub Electron so it loads under plain node.
const path = require("node:path");
const { withStubs } = require("./helpers/stub-modules");
const { decodeArgs, toolName } = require("./helpers/powershell");
const platformPath = require.resolve("../main/commands/platform");
const deliverPath = require.resolve("../main/output/deliver");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(deliverPath)] });
const { createPlatform } = withStubs(
  { [resolveFrom("electron")]: { clipboard: {}, app: {} } },
  [platformPath, deliverPath],
  () => require(platformPath)
);

function make({ platform = "linux", wayland = false, tools = ["xdotool"], answers = {}, trusted = true } = {}) {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const key = `${toolName(cmd)} ${decodeArgs(args).join(" ")}`;
    for (const [pattern, answer] of Object.entries(answers)) {
      if (key.includes(pattern)) {
        if (answer instanceof Error) throw answer;
        return answer;
      }
    }
    return "";
  };
  return {
    calls,
    p: createPlatform({
      platform,
      exec,
      wayland: () => wayland,
      hasCommand: (c) => tools.includes(c),
      accessibilityTrusted: () => trusted,
    }),
  };
}

test("X11 copies with xdotool, clearing held modifiers, and fingerprints the active window", async () => {
  const { p, calls } = make({ answers: { getactivewindow: "94371847\n", getwindowname: "notes.txt - Editor\n" } });
  assert.deepStrictEqual(p.captureSupport(), { ok: true });
  assert.deepStrictEqual(p.fingerprintSupport(), { ok: true, grain: "window" });
  await p.sendCopy();
  assert.deepStrictEqual([calls[0].cmd, calls[0].args], ["xdotool", ["key", "--clearmodifiers", "ctrl+c"]]);
  assert.deepStrictEqual(await p.fingerprint(), { id: "x11:94371847", label: "notes.txt - Editor" });
  assert.strictEqual(await p.secureInputActive(), false, "secure fields can't be detected here");
});

test("Wayland can copy through wtype or ydotool but cannot identify a window, so it is Copy-only", async () => {
  const { p, calls } = make({ wayland: true, tools: ["wtype"] });
  assert.deepStrictEqual(p.captureSupport(), { ok: true });
  assert.strictEqual(p.fingerprintSupport().ok, false);
  assert.match(p.fingerprintSupport().reason, /only be copied/);
  assert.strictEqual(await p.fingerprint(), null);
  await p.sendCopy();
  assert.deepStrictEqual([calls[0].cmd, calls[0].args], ["wtype", ["-M", "ctrl", "-k", "c", "-m", "ctrl"]]);

  const fallback = make({
    wayland: true,
    tools: ["wtype", "ydotool"],
    answers: { wtype: new Error("compositor refused") },
  });
  await fallback.p.sendCopy();
  assert.deepStrictEqual(
    fallback.calls.map((c) => c.cmd),
    ["wtype", "ydotool"]
  );
});

test("Linux with no keystroke tool can't read a selection and says what to install", async () => {
  const { p } = make({ tools: [] });
  const support = p.captureSupport();
  assert.strictEqual(support.ok, false);
  assert.match(support.reason, /wtype, ydotool or xdotool/);
  await assert.rejects(p.sendCopy(), /No keystroke tool/);
});

test("a missing window name doesn't lose the fingerprint, and an unreadable window is null", async () => {
  const named = make({ answers: { getactivewindow: "55\n", getwindowname: new Error("no name") } });
  assert.deepStrictEqual(await named.p.fingerprint(), { id: "x11:55", label: "" });
  const broken = make({ answers: { getactivewindow: new Error("no display") } });
  assert.strictEqual(await broken.p.fingerprint(), null);
});

test("macOS needs Accessibility, copies with Cmd+C and fingerprints the frontmost app", async () => {
  const off = make({ platform: "darwin", trusted: false });
  assert.strictEqual(off.p.captureSupport().ok, false);
  assert.match(off.p.captureSupport().reason, /Accessibility/);

  const { p, calls } = make({ platform: "darwin", answers: { "unix id of first": "4242|TextEdit\n" } });
  assert.deepStrictEqual(p.captureSupport(), { ok: true });
  assert.deepStrictEqual(
    p.fingerprintSupport(),
    { ok: true, grain: "app" },
    "app-level only; Apply re-reads the selection to compensate"
  );
  await p.sendCopy();
  assert.match(calls[0].args.join(" "), /keystroke "c" using command down/);
  assert.deepStrictEqual(await p.fingerprint(), { id: "mac:4242", label: "TextEdit" });
});

test("macOS reports a secure input field; a failing probe means 'not known'", async () => {
  assert.strictEqual(
    await make({ platform: "darwin", answers: { IsSecureEventInputEnabled: "secure\n" } }).p.secureInputActive(),
    true
  );
  assert.strictEqual(
    await make({ platform: "darwin", answers: { IsSecureEventInputEnabled: "open\n" } }).p.secureInputActive(),
    false
  );
  assert.strictEqual(
    await make({
      platform: "darwin",
      answers: { IsSecureEventInputEnabled: new Error("no Carbon") },
    }).p.secureInputActive(),
    false
  );
});

test("Windows copies with SendKeys ^c and fingerprints hwnd+pid; modifiers are polled natively", async () => {
  const { p, calls } = make({
    platform: "win32",
    answers: { GetForegroundWindow: "394566|8120|notepad\n", GetAsyncKeyState: "released\n" },
  });
  assert.deepStrictEqual(p.captureSupport(), { ok: true });
  assert.deepStrictEqual(p.fingerprintSupport(), { ok: true, grain: "window" });
  assert.deepStrictEqual(await p.fingerprint(), { id: "win:394566:8120", label: "notepad" });
  assert.strictEqual(await p.waitForModifiersReleased(500), true);
  await p.sendCopy();
  assert.ok(calls.some((c) => c.args.join(" ").includes("SendWait('^c')")));
});

// Review C4: the copy target carries the window it probed, and the send
// checks that window still has the keyboard (on Windows in the same script,
// right before SendWait), or types nothing.
test("Windows: copyTarget reads the window class, and the guarded send checks focus and class first", async () => {
  const { WIN_GUARDED_COPY_SCRIPT } = require("../main/commands/platform");
  const probe = make({ platform: "win32", answers: { GetClassName: "394566|8120|notepad|Notepad\n" } });
  assert.deepStrictEqual(await probe.p.copyTarget(), { ok: true, window: "394566" });
  const unreadable = make({ platform: "win32", answers: { GetClassName: "394566|8120|notepad|\n" } });
  assert.deepStrictEqual(await unreadable.p.copyTarget(), { ok: false, reason: "unknown" });

  const script = WIN_GUARDED_COPY_SCRIPT("394566");
  assert.match(script, /if \(\$h\.ToInt64\(\) -ne 394566\) \{ 'moved'; exit \}/);
  assert.match(script, /'ConsoleWindowClass','CASCADIA_HOSTING_WINDOW_CLASS'/);
  assert.ok(
    script.indexOf("-contains") < script.indexOf("SendWait('^c')"),
    "focus and class are checked before the keystroke"
  );
  for (const [answer, reason] of [
    ["moved\n", "focus-moved"],
    ["terminal\n", "terminal"],
    ["", "unknown"],
  ]) {
    const { p, calls } = make({ platform: "win32", answers: { SendWait: answer } });
    await assert.rejects(p.sendCopy(undefined, { window: "394566" }), (err) => err.notSent === reason);
    assert.strictEqual(calls[0].args[2], "-EncodedCommand");
    assert.strictEqual(decodeArgs(calls[0].args)[3], script);
  }
  const ok = make({ platform: "win32", answers: { SendWait: "sent\n" } });
  await ok.p.sendCopy(undefined, { window: "394566" });
  const odd = make({ platform: "win32" });
  await assert.rejects(odd.p.sendCopy(undefined, { window: "1; Remove-Item x" }), (err) => err.notSent === "unknown");
  assert.deepStrictEqual(odd.calls, [], "a window id that isn't digits never reaches PowerShell");
});

test("X11: the send re-reads the active window and types nothing if it changed", async () => {
  const same = make({ answers: { getactivewindow: "94371847\n" } });
  await same.p.sendCopy(undefined, { window: "94371847" });
  assert.deepStrictEqual(
    same.calls.map((c) => c.args.join(" ")),
    ["getactivewindow", "key --clearmodifiers ctrl+c"]
  );
  const moved = make({ answers: { getactivewindow: "5151\n" } });
  await assert.rejects(moved.p.sendCopy(undefined, { window: "94371847" }), (err) => err.notSent === "focus-moved");
  assert.strictEqual(moved.calls.length, 1, "no key sent");
  const broken = make({ answers: { getactivewindow: new Error("no display") } });
  await assert.rejects(broken.p.sendCopy(undefined, { window: "1" }), (err) => err.notSent === "unknown");
});

test("held modifiers are reported when they never come up", async () => {
  for (const platform of ["win32", "darwin"]) {
    const { p } = make({ platform, answers: { GetAsyncKeyState: "held\n", modifierFlags: "held\n" } });
    assert.strictEqual(await p.waitForModifiersReleased(100), false, platform);
  }
});

test("a modifier probe that fails doesn't block the copy; a cancel does", async () => {
  const failing = make({ platform: "win32", answers: { GetAsyncKeyState: new Error("powershell missing") } });
  assert.strictEqual(await failing.p.waitForModifiersReleased(100), true);
  const controller = new AbortController();
  controller.abort();
  const cancelled = make({
    platform: "win32",
    answers: { GetAsyncKeyState: Object.assign(new Error("aborted"), { aborted: true }) },
  });
  await assert.rejects(cancelled.p.waitForModifiersReleased(100, controller.signal));
});

test("on Linux, where modifiers can't be queried, a short wait stands in", async () => {
  const { p, calls } = make();
  const started = Date.now();
  assert.strictEqual(await p.waitForModifiersReleased(), true);
  assert.ok(Date.now() - started >= 200);
  assert.deepStrictEqual(calls, []);
});

// #427 L3: in AppleScript, integer & text is a list ({4242, "|", "TextEdit"},
// printed "4242, |, TextEdit"), which would put "4242, " in the id and
// ", TextEdit" on the card. The pid is made text before the join. What
// osascript prints can only be checked on a Mac; this pins the script.
test("macOS fingerprint script makes the pid text before joining it", async () => {
  const { MAC_FINGERPRINT_SCRIPT } = require("../main/commands/platform");
  assert.match(
    MAC_FINGERPRINT_SCRIPT,
    /\(\(unix id of first application process whose frontmost is true\) as text\) & "\|" & \(name of/
  );
  const { p, calls } = make({ platform: "darwin", answers: { "as text": "4242|Visual Studio Code\n" } });
  assert.deepStrictEqual(await p.fingerprint(), { id: "mac:4242", label: "Visual Studio Code" });
  assert.deepStrictEqual(calls[0].args, ["-e", MAC_FINGERPRINT_SCRIPT]);
});

// #427 N2 + L4: the OS's own tools by absolute path, and every multi-line or
// quoted PowerShell script encoded, never squeezed through -Command argv.
test("Windows and macOS tools run by absolute path; PowerShell scripts reach it intact", async () => {
  const win = make({
    platform: "win32",
    answers: { GetForegroundWindow: "394566|8120|notepad\n", GetAsyncKeyState: "released\n" },
  });
  await win.p.fingerprint();
  await win.p.waitForModifiersReleased(500);
  await win.p.sendCopy();
  assert.strictEqual(win.calls.length, 3);
  for (const { cmd, args } of win.calls) {
    assert.match(cmd, /^[A-Z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    assert.deepStrictEqual(args.slice(0, 2), ["-NoProfile", "-NonInteractive"]);
    assert.ok(!args.includes("-ExecutionPolicy"));
    const i = args.indexOf("-Command");
    if (i >= 0) assert.doesNotMatch(args[i + 1], /[\r\n"]/, "-Command only carries a plain one-liner");
    else assert.strictEqual(args[2], "-EncodedCommand");
  }
  const [fingerprintCall, modifierCall] = win.calls;
  for (const call of [fingerprintCall, modifierCall]) {
    assert.strictEqual(call.args[2], "-EncodedCommand", "multi-line scripts are encoded");
    assert.match(decodeArgs(call.args)[3], /\n/);
  }
  assert.match(
    decodeArgs(fingerprintCall.args)[3],
    /\[DllImport\("user32\.dll"\)\] public static extern IntPtr GetForegroundWindow\(\)/,
    "quotes survive"
  );
  assert.match(decodeArgs(modifierCall.args)[3], /AddMilliseconds\(500\)/);

  const mac = make({
    platform: "darwin",
    answers: { "as text": "1|A\n", modifierFlags: "released\n", IsSecureEventInputEnabled: "open\n" },
  });
  await mac.p.fingerprint();
  await mac.p.waitForModifiersReleased(100);
  await mac.p.sendCopy();
  await mac.p.secureInputActive();
  assert.deepStrictEqual(
    mac.calls.map((c) => c.cmd),
    Array(4).fill("/usr/bin/osascript")
  );

  // Linux tools differ by distribution, so they stay on PATH.
  const x11 = make({ answers: { getactivewindow: "5\n" } });
  await x11.p.sendCopy();
  assert.strictEqual(x11.calls[0].cmd, "xdotool");
});

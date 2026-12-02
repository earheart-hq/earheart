// A voice command must never interrupt a terminal (#427): Ctrl+C there is
// SIGINT and kills the agent or dev server the user is talking to. The real
// platform (main/commands/platform.js) with its tools faked, composed with the
// real selection capture and session, so what is pinned is the keystrokes that
// actually leave the app: none into a terminal or an unidentified window, and
// on Linux none at all when the PRIMARY selection holds the text.

const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { withStubs } = require("./helpers/stub-modules");
const { decodeArgs, toolName } = require("./helpers/powershell");
const { createSelectionCapture } = require("../main/commands/selection");
const { createCommandSession } = require("../main/commands/session");

const platformPath = require.resolve("../main/commands/platform");
const deliverPath = require.resolve("../main/output/deliver");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(deliverPath)] });
const { createPlatform, isTerminal } = withStubs(
  { [resolveFrom("electron")]: { clipboard: {}, app: {} } },
  [platformPath, deliverPath],
  () => require(platformPath)
);

// Every encoding of a copy chord the platform knows: xdotool, wtype, ydotool
// (29 = LeftCtrl, 46 = C), SendKeys and System Events.
const COPY_KEYS = /ctrl\+c|-k c|46:1|\^c|keystroke "c"/i;

// CLIPBOARD plus the PRIMARY selection, modelled on Electron 45 under X11
// (checked under Xvfb): Earheart's own text writes are copied into PRIMARY
// too, and only clipboard.selection.clear() clears PRIMARY.
function fakeClipboard({ text = "USER-CLIPBOARD", primary = "", mirror = true } = {}) {
  const state = { text, primary, writes: 0 };
  return {
    state,
    readText: async () => state.text,
    async writeText(value) {
      state.writes++;
      state.text = value;
      if (mirror) state.primary = value;
    },
    clear() {
      state.text = "";
    },
    selection: {
      readText: async () => state.primary,
      clear() {
        state.primary = "";
      },
    },
  };
}

// The real platform over a fake exec. `windowClass` is what xprop reports for
// the active X11 window; `copies` is what the focused app would put on the
// clipboard if it were sent a copy (an app's own copy doesn't touch PRIMARY).
function rig({
  platform = "linux",
  wayland = false,
  tools = ["xdotool", "xprop"],
  primary = "",
  clip = "USER-CLIPBOARD",
  windowClass = "",
  comm = "",
  winProcess = "",
  copies,
} = {}) {
  const clipboard = fakeClipboard({ text: clip, primary, mirror: platform === "linux" });
  // deliver.forgetOwnPrimary, over the fake.
  const forgetPrimary = async (text) => {
    if ((await clipboard.selection.readText()) === text) clipboard.selection.clear();
  };
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push(`${toolName(cmd)} ${decodeArgs(args).join(" ")}`);
    const line = calls.at(-1);
    if (line.includes("getactivewindow")) return "4242\n";
    if (toolName(cmd) === "xprop")
      return windowClass ? `WM_CLASS(STRING) = "${windowClass}", "${windowClass}"\n` : "WM_CLASS:  not found.\n";
    if (line.includes("getwindowpid")) return comm ? "777\n" : "";
    if (line.includes("GetForegroundWindow")) return `394566|8120|${winProcess}\n`;
    if (line.includes("GetAsyncKeyState") || line.includes("modifierFlags")) return "released\n";
    if (COPY_KEYS.test(line) && copies !== undefined) clipboard.state.text = copies;
    return "";
  };
  const p = createPlatform({
    platform,
    exec,
    wayland: () => wayland,
    hasCommand: (c) => tools.includes(c),
    accessibilityTrusted: () => true,
    readPrimary: platform === "linux" ? () => clipboard.selection.readText() : null,
    readFile: (file) => {
      assert.strictEqual(file, "/proc/777/comm");
      return `${comm}\n`;
    },
  });
  const selection = createSelectionCapture({
    clipboard,
    snapshot: async () => (clipboard.state.text ? { text: clipboard.state.text } : null),
    // deliver.restoreSnapshot: a write (mirrored into PRIMARY), then forgotten.
    restore: async (snap) => {
      clipboard.state.text = snap.text;
      if (platform === "linux") clipboard.state.primary = snap.text;
      await forgetPrimary(snap.text);
    },
    forgetPrimary,
    platform: p,
    copyTimeoutMs: 40,
    modifierWaitMs: 10,
  });
  const keystrokes = () => calls.filter((c) => COPY_KEYS.test(c));
  return { p, selection, clipboard, calls, keystrokes };
}

/* ---- terminals never get a copy keystroke ---- */

for (const windowClass of [
  "gnome-terminal-server",
  "kitty",
  "Alacritty",
  "org.wezfurlong.wezterm",
  "xterm",
  "konsole",
  "foot",
  "com.mitchellh.ghostty",
  "code",
  "jetbrains-idea",
]) {
  test(`X11: nothing in PRIMARY and ${windowClass} focused, no Ctrl+C is sent`, async () => {
    const r = rig({ windowClass, copies: "would have been copied" });
    const result = await r.selection.capture();
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, "terminal");
    assert.match(result.message, /terminal/);
    assert.deepStrictEqual(r.keystrokes(), [], "a terminal must never be sent Ctrl+C");
    assert.strictEqual(r.clipboard.state.writes, 0, "the clipboard is not borrowed when nothing is sent");
  });
}

test("X11 without xprop: the window's process name (/proc comm, cut to 15 chars) identifies the terminal", async () => {
  const r = rig({ tools: ["xdotool"], comm: "gnome-terminal-" });
  assert.strictEqual((await r.selection.capture()).reason, "terminal");
  assert.deepStrictEqual(r.keystrokes(), []);
  assert.ok(!r.calls.some((c) => c.startsWith("xprop")), "xprop is only run where installed");
});

test("X11: a window that can't be identified gets no keystroke either", async () => {
  const r = rig({ windowClass: "", comm: "" });
  const result = await r.selection.capture();
  assert.strictEqual(result.reason, "unavailable");
  assert.deepStrictEqual(r.keystrokes(), []);
});

test("Wayland: with no way to identify the window, no keystroke is ever sent", async () => {
  const r = rig({ wayland: true, tools: ["wtype", "ydotool"], copies: "x" });
  const result = await r.selection.capture();
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "unavailable");
  assert.deepStrictEqual(r.keystrokes(), [], "neither wtype nor ydotool may type Ctrl+C blind");
});

for (const winProcess of ["WindowsTerminal", "conhost", "powershell", "pwsh", "cmd", "mintty", "Code"]) {
  test(`Windows: ${winProcess} focused, no ^c is sent and the result is Copy-only`, async () => {
    const r = rig({ platform: "win32", winProcess, copies: "x" });
    const result = await r.selection.capture();
    assert.strictEqual(result.reason, "terminal", "not 'empty', which would let Apply paste a draft on a guess");
    assert.deepStrictEqual(r.keystrokes(), []);
  });
}

/* ---- ordinary apps still work ---- */

test("X11: an ordinary app with nothing in PRIMARY is still sent Ctrl+C", async () => {
  const r = rig({ windowClass: "gedit", copies: "words from gedit" });
  assert.deepStrictEqual(await r.selection.capture(), { ok: true, text: "words from gedit" });
  assert.deepStrictEqual(r.keystrokes(), ["xdotool key --clearmodifiers ctrl+c"]);
  assert.strictEqual(r.clipboard.state.text, "USER-CLIPBOARD", "the clipboard is put back");
});

test("Windows: an ordinary app is still sent ^c", async () => {
  const r = rig({ platform: "win32", winProcess: "notepad", copies: "notes" });
  assert.deepStrictEqual(await r.selection.capture(), { ok: true, text: "notes" });
  assert.strictEqual(r.keystrokes().length, 1);
});

test("macOS sends Cmd+C even to a terminal: Cmd is never an interrupt", async () => {
  const r = rig({ platform: "darwin", copies: "from Terminal" });
  assert.deepStrictEqual(await r.selection.capture(), { ok: true, text: "from Terminal" });
  assert.match(r.keystrokes()[0], /using command down/);
  assert.deepStrictEqual(await r.p.copyTarget(), { ok: true });
});

/* ---- Linux reads PRIMARY first ---- */

for (const desktop of [
  { wayland: false, tools: ["xdotool", "xprop"] },
  { wayland: true, tools: ["wtype"] },
]) {
  test(`${desktop.wayland ? "Wayland" : "X11"}: the PRIMARY selection is read first, with no keystroke and no clipboard loan`, async () => {
    const r = rig({ ...desktop, primary: "text selected in the terminal", windowClass: "kitty" });
    assert.deepStrictEqual(await r.selection.capture(), { ok: true, text: "text selected in the terminal" });
    assert.deepStrictEqual(r.calls, [], "no tool runs at all: no probe, no keystroke");
    assert.strictEqual(r.clipboard.state.writes, 0);
    assert.strictEqual(r.clipboard.state.text, "USER-CLIPBOARD");
  });
}

test("Linux: PRIMARY still goes through the length check", async () => {
  const { MAX_SELECTION_CHARS } = require("../main/util/transform-turn");
  const r = rig({ primary: "a".repeat(MAX_SELECTION_CHARS + 1) });
  assert.strictEqual((await r.selection.capture()).reason, "too-long");
  assert.deepStrictEqual(r.calls, []);
});

test("Linux: PRIMARY works even with no keystroke tool installed", async () => {
  const r = rig({ tools: [], primary: "selected" });
  assert.deepStrictEqual(await r.selection.capture(), { ok: true, text: "selected" });
});

test("primarySelection is Linux-only and an unreadable PRIMARY is null", async () => {
  assert.strictEqual(await rig({ platform: "darwin" }).p.primarySelection(), null);
  assert.strictEqual(await rig({ platform: "win32" }).p.primarySelection(), null);
  const broken = createPlatform({
    platform: "linux",
    exec: async () => "",
    wayland: () => false,
    hasCommand: () => false,
    readPrimary: async () => {
      throw new Error("no display");
    },
  });
  assert.strictEqual(await broken.primarySelection(), null);
});

test("isTerminal matches names case-insensitively, without .exe, and not ordinary apps", () => {
  assert.strictEqual(isTerminal(["WindowsTerminal.exe"]), true);
  assert.strictEqual(isTerminal(["Gnome-terminal-server"]), true);
  assert.strictEqual(isTerminal(["firefox", "Navigator"]), false);
  assert.strictEqual(isTerminal(["notepad"]), false);
  assert.strictEqual(isTerminal([]), false);
});

/* ---- a whole command, begin to Apply ---- */

// A real session over the rig: begin, speak, wait for the result.
async function commandOver(r) {
  let handlers = null;
  const pasted = [];
  const session = createCommandSession({
    getConfig: () => ({ engine: "builtin", timeoutMs: 5000, allowApply: true }),
    selection: r.selection,
    platform: r.p,
    transform: async () => "RESULT",
    startRecording: (h) => {
      handlers = h;
      return 1;
    },
    stopRecording() {},
    cancelRecording() {},
    writeClipboard() {},
    paste: async (text) => {
      pasted.push(text);
      return { method: "paste" };
    },
    onView() {},
  });
  await session.begin();
  handlers.onTranscript(1, "do it");
  await new Promise((resolve) => setImmediate(resolve));
  return { session, pasted, view: session.peek() };
}

test("a command in a terminal, selection to Apply, never sends a copy keystroke", async () => {
  const r = rig({ windowClass: "gnome-terminal-server", primary: "npm run dev crashed with EADDRINUSE" });
  const { session, pasted, view } = await commandOver(r);
  assert.strictEqual(view.selection, "npm run dev crashed with EADDRINUSE");
  assert.strictEqual(view.canApply, true);
  assert.strictEqual((await session.apply(view.id)).ok, true);
  assert.deepStrictEqual(pasted, ["RESULT"]);
  assert.deepStrictEqual(r.keystrokes(), [], "neither capture nor Apply's re-read sent a copy");
  assert.strictEqual(r.clipboard.state.writes, 0);
});

test("a terminal selection the user also copied (PRIMARY equals the clipboard) is still read, with no keystroke", async () => {
  const r = rig({ windowClass: "kitty", primary: "copied too", clip: "copied too" });
  assert.deepStrictEqual(await r.selection.capture(), { ok: true, text: "copied too" });
  assert.deepStrictEqual(r.keystrokes(), []);
});

/* ---- Earheart's own clipboard writes never pose as a selection ---- */

test("X11: the capture's own marker and restore don't leave text in PRIMARY", async () => {
  const r = rig({ windowClass: "gedit" }); // nothing selected: the copy changes nothing
  assert.strictEqual((await r.selection.capture()).reason, "empty");
  assert.strictEqual(r.clipboard.state.primary, "", "neither the marker nor the restored clipboard is left in PRIMARY");
  assert.strictEqual(r.clipboard.state.text, "USER-CLIPBOARD");
  assert.strictEqual((await r.selection.capture()).reason, "empty", "a second capture still sees nothing selected");
});

test("X11: a draft over nothing selected in an ordinary app can be applied", async () => {
  const r = rig({ windowClass: "gedit" });
  const { session, pasted, view } = await commandOver(r);
  assert.strictEqual(view.mode, "draft");
  assert.strictEqual(view.canApply, true);
  assert.strictEqual(
    (await session.apply(view.id)).ok,
    true,
    "Apply's re-read must not see the restored clipboard as a new selection"
  );
  assert.deepStrictEqual(pasted, ["RESULT"]);
});

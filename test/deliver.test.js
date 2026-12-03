// deliver() on macOS with Accessibility off: the transcript must stay on the
// clipboard, the keystroke must never be attempted, and the permission repair
// must run once per launch, not on every dictation. Electron and the child
// process are stubbed; nothing here touches the real clipboard or TCC.

const { test } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const { toolName } = require("./helpers/powershell");
const {
  explainMacPasteError,
  fixPastePermissions,
  checkPastePermissions,
  repairPastePermissions,
  shouldRepairAtStartup,
  automationStatus,
  resetMacPermission,
  MAC_BUNDLE_ID,
} = require("../main/output/deliver");
const { permissionFixStatus, permissionCheckStatus } = require("../renderer/permission-status");

// A clipboard holding one PNG, by its bytes.
const PNG = Buffer.from("png-bytes");
const EMPTY_IMAGE = Buffer.alloc(0);
const URI_LIST = Buffer.from("file:///home/me/report.pdf\r\n");

// Formats a stub clipboard advertises, by the key that holds the data.
const FORMAT_OF = {
  text: "text/plain",
  html: "text/html",
  rtf: "text/rtf",
  image: "image/png",
  "text/uri-list": "text/uri-list",
};
const KEY_OF = Object.fromEntries(Object.entries(FORMAT_OF).map(([key, format]) => [format, key]));
// Read back as strings; the rest as bytes.
const TEXT_KEYS = new Set(["text", "html", "rtf"]);

// Electron's ClipboardItem, as far as deliver.js builds one.
class ClipboardItem {
  constructor(data) {
    this.data = data;
    this.types = Object.keys(data);
  }
}

const isProbe = (cmd, args) =>
  cmd === "xprop" ||
  (cmd === "xdotool" && ["getactivewindow", "getwindowpid", "getwindowname"].includes(args[0])) ||
  (cmd === "osascript" && args[0] === "-l" && args.some((a) => a.includes("IsSecureEventInputEnabled")));

// `pasteError` makes the keystroke tool fail with that stderr; `tools` lists
// the Linux keystroke tools the PATH lookup finds; `clip` is what the
// clipboard holds before deliver() runs, keyed by FORMAT_OF's keys (any other
// key is a raw platform format, used as its own name); `respond(cmd, args)`,
// when given, answers each exec instead (a string is stdout, an Error fails it,
// undefined falls back to pasteError/pasteOut).
//
// The clipboard model follows the OS and Electron 44+'s async API (checked
// against Electron 45 under Xvfb): writeText() and write() each replace every
// format with what they are given, so a text write over an image clipboard
// destroys the image; read() returns one item, a live view whose getType()
// reads the clipboard as it is at that moment. PRIMARY (clipboard.selection)
// follows Chromium on Linux: every text write is copied into it, and only
// selection.clear() clears it.
function loadDeliver({
  trusted,
  pasteError = null,
  tools = [],
  clip = { text: "old" },
  pasteOut = "",
  primary = "",
  respond = null,
}) {
  const state = {
    clip: { ...clip },
    primary,
    prompts: 0,
    execs: [],
    paths: [],
    args: [],
    opts: [],
    probes: [],
    logs: [],
    typeReads: [],
  };
  const electron = {
    ClipboardItem,
    clipboard: {
      read: async () => [
        {
          types: Object.keys(state.clip)
            .filter((key) => state.clip[key] !== undefined)
            .map((key) => FORMAT_OF[key] ?? key),
          getType: async (format) => {
            state.typeReads.push(format);
            return new Blob([state.clip[KEY_OF[format] ?? format] ?? ""]);
          },
        },
      ],
      readText: async () => state.clip.text ?? "",
      clear: () => {
        state.clip = {};
      },
      selection: {
        readText: async () => state.primary,
        clear: () => {
          state.primary = "";
        },
      },
      writeText: async (t) => {
        state.clip = { text: t };
        state.primary = t;
      },
      write: async (items) => {
        const next = {};
        for (const item of items) {
          for (const [format, data] of Object.entries(item.data)) {
            const key = KEY_OF[format] ?? format;
            const blob = data instanceof Blob ? data : new Blob([data]);
            next[key] = TEXT_KEYS.has(key) ? await blob.text() : Buffer.from(await blob.arrayBuffer());
          }
        }
        state.clip = next;
        if (next.text !== undefined) state.primary = next.text;
      },
    },
    systemPreferences: {
      isTrustedAccessibilityClient: (prompt) => {
        if (prompt) state.prompts++;
        return trusted;
      },
    },
    shell: { openExternal: async () => {} },
    // Unpackaged, so the repair never reaches tccutil.
    app: { isPackaged: false, getVersion: () => "0.0.0", getPath: () => "/nonexistent" },
  };
  const childProcess = {
    execFile: (file, args, opts, cb) => {
      // Matched by name; `paths` keeps what was actually run.
      const cmd = toolName(file);
      // What has the keyboard is asked before a paste (the X11 window, macOS
      // Secure Input); those probes are kept apart, so execs/args/opts list
      // the keystroke tool runs alone.
      if (isProbe(cmd, args)) state.probes.push([cmd, ...args]);
      else {
        state.execs.push(cmd);
        state.paths.push(file);
        state.args.push(args);
        state.opts.push(opts);
      }
      const answer = respond?.(cmd, args);
      if (answer instanceof Error) cb(answer, "", answer.message);
      else if (typeof answer === "string") cb(null, answer, "");
      else if (pasteError) cb(new Error(`Command failed: ${cmd}\n${pasteError}`), "", pasteError);
      else cb(null, pasteOut, "");
    },
  };
  const realFs = require("node:fs");
  const fsStub = {
    ...realFs,
    accessSync(p, mode) {
      if (tools.some((tool) => p.endsWith(`/${tool}`))) return;
      return realFs.accessSync(p, mode);
    },
  };
  const logger = {
    info() {},
    warn() {},
    error: (...args) => state.logs.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ")),
  };
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "electron") return electron;
    if (request === "node:child_process") return childProcess;
    if (request === "node:fs") return fsStub;
    if (request === "../util/logger") return logger;
    return realLoad.call(this, request, ...rest);
  };
  const file = require.resolve("../main/output/deliver");
  for (const request of [
    file,
    "../main/output/mac-permissions",
    "../main/util/exec-file",
    "../main/util/focus-target",
  ]) {
    delete require.cache[require.resolve(request)];
  }
  try {
    return { ...require(file), state, electron };
  } finally {
    Module._load = realLoad;
  }
}

function onPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

function onMac(t) {
  onPlatform(t, "darwin");
}

// An X11 session whose PATH lookup sees only the tools the stub lists.
function onLinuxX11(t) {
  onPlatform(t, "linux");
  const saved = {
    PATH: process.env.PATH,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
    XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE,
  };
  process.env.PATH = "/earheart-test-bin";
  delete process.env.WAYLAND_DISPLAY;
  process.env.XDG_SESSION_TYPE = "x11";
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

for (const mode of ["paste", "paste-copy"]) {
  test(`untrusted ${mode}: clipboard fallback, no keystroke, one prompt per launch`, async (t) => {
    onMac(t);
    const { deliver, state } = loadDeliver({ trusted: false });
    const cfg = { mode, restoreClipboard: true, pasteDelayMs: 0 };

    const first = await deliver("hello", cfg);
    assert.strictEqual(first.method, "clipboard");
    assert.match(first.note, /Accessibility/);
    assert.match(first.hint, /Fix auto-paste permission/);
    assert.strictEqual(state.clip.text, "hello");
    assert.deepStrictEqual(state.execs, []);

    await deliver("again", cfg);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(state.clip.text, "again");
    assert.deepStrictEqual(state.execs, []);
    assert.deepStrictEqual(state.probes, [], "untrusted: nothing is run to ask about Secure Input either");
    assert.strictEqual(state.prompts, 1);
  });
}

test("startup repair and skipped paste share the once-per-launch permission state", async (t) => {
  onMac(t);
  const { deliver, repairPastePermissions, state } = loadDeliver({ trusted: false });
  assert.strictEqual(await repairPastePermissions(), "already-repaired");
  assert.strictEqual(state.prompts, 1);

  const result = await deliver("after startup", { mode: "paste-copy", pasteDelayMs: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(result.method, "clipboard");
  assert.strictEqual(state.clip.text, "after startup");
  assert.strictEqual(state.prompts, 1);
  assert.deepStrictEqual(state.execs, []);
});

// #427 L6: a voice command's capture watches the clipboard for a slow app's
// late Copy; a dictation's write must end that watch before it lands.
test("before-write hooks run before deliver writes the clipboard", async (t) => {
  onMac(t);
  const { deliver, beforeClipboardWrite, state } = loadDeliver({ trusted: true });
  const seen = [];
  const remove = beforeClipboardWrite(() => seen.push(state.clip.text));
  await deliver("hi", { mode: "paste-copy", pasteDelayMs: 0 });
  assert.deepStrictEqual(seen, ["old"], "ran once, while the clipboard still held the old text");
  remove();
  await deliver("again", { mode: "paste-copy", pasteDelayMs: 0 });
  assert.strictEqual(seen.length, 1);
});

test("trusted paste drives the keystroke", async (t) => {
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true });
  const result = await deliver("hi", { mode: "paste-copy", pasteDelayMs: 0 });
  assert.strictEqual(result.method, "paste-copy");
  assert.deepStrictEqual(state.execs, ["osascript"]);
  assert.deepStrictEqual(state.paths, ["/usr/bin/osascript"], "by absolute path, never from PATH");
  assert.strictEqual(state.prompts, 0);
});

// The script is only ever run on a Mac, and the stubs above never compile
// it. osacompile checks the syntax and System Events' terms without running
// anything, so it needs no permission (CI runs this on macos-latest).
test("the macOS paste script compiles", {
  skip: process.platform !== "darwin" && "needs macOS (osacompile)",
}, async () => {
  const { PASTE_SCRIPT } = require("../main/output/deliver");
  const { execFileSync } = require("node:child_process");
  const out = path.join(require("node:os").tmpdir(), `earheart-paste-${process.pid}.scpt`);
  try {
    execFileSync("osacompile", ["-o", out, ...PASTE_SCRIPT], { timeout: 30000 });
    assert.ok(fs.existsSync(out));
  } finally {
    fs.rmSync(out, { force: true });
  }
});

// The paste script's trailing argv: our pid, then the app to hand the front
// back to ("" for none).
const pasteArgv = (state) => state.args[0].slice(-2);

test("macOS paste passes the take's target app to the paste script", async (t) => {
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true });
  const result = await deliver("hi", { mode: "paste-copy", pasteDelayMs: 0 }, undefined, {
    targetApp: "com.apple.Notes",
  });
  assert.strictEqual(result.method, "paste-copy");
  assert.deepStrictEqual(pasteArgv(state), [String(process.pid), "com.apple.Notes"]);
  // Passed as data, never spliced into the script text.
  assert.ok(!state.args[0].slice(0, -2).some((a) => a.includes("com.apple.Notes")));
});

test("macOS paste never hands the front to Earheart itself or to an unknown app", async (t) => {
  onMac(t);
  for (const targetApp of [undefined, null, "", MAC_BUNDLE_ID, "com.github.Electron"]) {
    const { deliver, state } = loadDeliver({ trusted: true });
    await deliver("hi", { mode: "paste-copy", pasteDelayMs: 0 }, undefined, { targetApp });
    assert.deepStrictEqual(pasteArgv(state), [String(process.pid), ""], String(targetApp));
  }
});

test("a restored front still counts as a paste", async (t) => {
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, pasteOut: "restored\n", clip: { text: "mine" } });
  const result = await deliver("hi", { mode: "paste", restoreClipboard: true, pasteDelayMs: 0 }, undefined, {
    targetApp: "com.apple.Notes",
  });
  assert.strictEqual(result.method, "paste");
  assert.strictEqual(state.clip.text, "hi");
});

test("when the front cannot be handed back, the transcript stays on the clipboard", async (t) => {
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, pasteOut: "lost\n", clip: { text: "mine" } });
  const result = await deliver("hi", { mode: "paste", restoreClipboard: true, pasteDelayMs: 0 }, undefined, {
    targetApp: "com.apple.Notes",
  });
  assert.strictEqual(result.method, "clipboard");
  assert.match(result.note, /⌘V/);
  // Not restored to "mine", now or later: the user still has to paste it.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(state.clip.text, "hi");
});

test("a cancel during the paste delay wins over the permission check", async (t) => {
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: false });
  const controller = new AbortController();
  const pending = deliver("hi", { mode: "paste", pasteDelayMs: 20 }, controller.signal);
  controller.abort();
  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.strictEqual(state.prompts, 0);
});

test("cancelling before paste restores the previous clipboard", async () => {
  const { deliver, state } = loadDeliver({ trusted: true });
  const controller = new AbortController();
  const pending = deliver(
    "new transcript",
    { mode: "paste", restoreClipboard: true, pasteDelayMs: 10 },
    controller.signal
  );
  await flush();
  assert.strictEqual(state.clip.text, "new transcript");
  controller.abort();

  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.strictEqual(state.clip.text, "old");
  assert.deepStrictEqual(state.execs, []);
});

test("cancelling does not overwrite a newer clipboard change", async () => {
  const { deliver, state } = loadDeliver({ trusted: true });
  const controller = new AbortController();
  const pending = deliver(
    "new transcript",
    { mode: "paste", restoreClipboard: true, pasteDelayMs: 10 },
    controller.signal
  );
  await flush();
  state.clip = { text: "copied by another app" };
  controller.abort();

  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.strictEqual(state.clip.text, "copied by another app");
});

test("cancelling paste-copy keeps the transcript on the clipboard", async () => {
  const { deliver, state } = loadDeliver({ trusted: true });
  const controller = new AbortController();
  const pending = deliver(
    "new transcript",
    { mode: "paste-copy", restoreClipboard: true, pasteDelayMs: 10 },
    controller.signal
  );
  controller.abort();

  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.strictEqual(state.clip.text, "new transcript");
});

// Voice commands read PRIMARY as the user's selection (#427), so Earheart's
// own writes must not be left there on Linux.
test("Linux: neither the transcript nor the restored clipboard is left in PRIMARY", async (t) => {
  onPlatform(t, "linux");
  const { deliver, state } = loadDeliver({ trusted: true });
  const controller = new AbortController();
  const pending = deliver(
    "new transcript",
    { mode: "paste", restoreClipboard: true, pasteDelayMs: 10 },
    controller.signal
  );
  await flush();
  assert.strictEqual(state.clip.text, "new transcript", "the paste still has its text on the clipboard");
  assert.strictEqual(state.primary, "");
  controller.abort();
  await pending;
  assert.strictEqual(state.clip.text, "old");
  assert.strictEqual(state.primary, "", "the restore is not left in PRIMARY either");

  const copyOnly = loadDeliver({ trusted: true });
  await copyOnly.deliver("copied transcript", { mode: "clipboard" });
  assert.strictEqual(copyOnly.state.clip.text, "copied transcript");
  assert.strictEqual(copyOnly.state.primary, "");
});

test("Linux: a selection the user made after Earheart's write stays in PRIMARY", async (t) => {
  onPlatform(t, "linux");
  const { forgetOwnPrimary, state } = loadDeliver({ trusted: true, primary: "user selection" });
  await forgetOwnPrimary("transcript");
  assert.strictEqual(state.primary, "user selection");
});

test("outside Linux PRIMARY is never touched", async (t) => {
  onMac(t);
  const { forgetOwnPrimary, state } = loadDeliver({ trusted: true, primary: "same" });
  await forgetOwnPrimary("same");
  assert.strictEqual(state.primary, "same");
});

// A failed paste leaves the text on the clipboard. The note fits the overlay's
// detail row and the hint says how to paste by hand; the tool's stderr is for
// the log only, never the overlay or the notification.
const STDERR = "xdotool: BadWindow (invalid Window parameter) at 0x3a00007";
// macOS runs through explainPasteError's darwin branch; an osascript error
// with no permission code falls through to the generic copy.
for (const [platform, setup, key] of [
  ["win32", (t) => onPlatform(t, "win32"), "Ctrl+V"],
  ["linux", onLinuxX11, "Ctrl+V"],
  ["darwin", onMac, "⌘V"],
]) {
  test(`${platform}: a failed paste shows short copy and logs the stderr`, async (t) => {
    setup(t);
    const { deliver, state } = loadDeliver({ trusted: true, pasteError: STDERR, tools: ["xdotool"] });
    const result = await deliver("my words", { mode: "paste-copy", pasteDelayMs: 0 });
    assert.strictEqual(result.method, "clipboard");
    assert.strictEqual(state.clip.text, "my words");
    assert.ok(result.note.length <= 32, result.note);
    // The overlay card's title already says auto-paste failed, so the note
    // says what to do instead of repeating it.
    assert.strictEqual(result.note, `Paste it with ${key}`);
    assert.ok(result.hint.includes(key), result.hint);
    // Says where the tool's own words went, by the path Settings shows.
    assert.ok(result.hint.includes("Settings ▸ Advanced ▸ Open error log"), result.hint);
    for (const field of [result.note, result.hint]) {
      assert.doesNotMatch(field, /BadWindow|Command failed|xdotool|powershell|osascript/i);
    }
    assert.ok(
      state.logs.some((line) => line.includes(STDERR)),
      state.logs.join("\n")
    );
  });
}

test("linux: no keystroke tool names the tools to install", async (t) => {
  onLinuxX11(t);
  const { deliver, state } = loadDeliver({ trusted: true, tools: [] });
  const result = await deliver("my words", { mode: "paste-copy", pasteDelayMs: 0 });
  assert.strictEqual(result.method, "clipboard");
  assert.strictEqual(state.clip.text, "my words");
  assert.ok(result.note.length <= 32, result.note);
  assert.match(result.hint, /wtype, ydotool or xdotool/);
});

// ---------------------------------------------------------------------------
// Clipboard restore keeps every format (#185). A screenshot, rich text or a
// file copy reads as "" through readText(), so a text-only snapshot restores
// "" and destroys them. These drive a trusted macOS paste on mock timers: the
// paste delay and the 1 s restore window are both setTimeouts, and deliver()
// awaits between them, so each tick is followed by a microtask flush
// (setImmediate stays real). The clipboard calls are async too, so a restore
// the timer starts has landed only after the flush.

const RICH = { text: "old", html: "<b>old</b>", rtf: "{\\rtf1 old}" };
const DELAY = 10;

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Move the mock clock on, then let whatever it started settle.
async function advance(t, ms) {
  t.mock.timers.tick(ms);
  await flush();
}

// Start a restoring paste and run it through the keystroke; returns once
// deliver() has resolved and the restore timer is armed. The flush lets the
// snapshot and the transcript write land so the paste delay is scheduled
// before the clock moves.
async function pasteWithRestore(t, deliver, text, mode = "paste") {
  const pending = deliver(text, { mode, restoreClipboard: true, pasteDelayMs: DELAY });
  await flush();
  t.mock.timers.tick(DELAY);
  await flush();
  return pending;
}

test("restore keeps an image-only clipboard, which reads as no text", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: { image: PNG } });

  const result = await pasteWithRestore(t, deliver, "hello");
  assert.strictEqual(result.method, "paste");
  assert.deepStrictEqual(state.clip, { text: "hello" }, "the transcript is pasted from the clipboard");

  await advance(t, 999);
  assert.deepStrictEqual(state.clip, { text: "hello" }, "the target app gets the full second to paste");
  await advance(t, 1);
  assert.deepStrictEqual(state.clip.image, PNG, "the screenshot is back");
  assert.strictEqual(state.clip.text, undefined, "no text is invented for it");
});

test("restore round-trips text, HTML and RTF together", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: RICH });

  await pasteWithRestore(t, deliver, "hello");
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, RICH);
});

test("cancelling before the keystroke restores every format too", async () => {
  const { deliver, state } = loadDeliver({ trusted: true, clip: RICH });
  const controller = new AbortController();
  const pending = deliver(
    "new transcript",
    { mode: "paste", restoreClipboard: true, pasteDelayMs: DELAY },
    controller.signal
  );
  await flush();
  assert.deepStrictEqual(state.clip, { text: "new transcript" });
  controller.abort();

  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.deepStrictEqual(state.clip, RICH);
});

test("restore skips a clipboard another app changed meanwhile, even to an image", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: { text: "old" } });
  const screenshot = Buffer.from("newer-screenshot");

  await pasteWithRestore(t, deliver, "hello");
  state.clip = { image: screenshot }; // readText() is "" now, not the transcript
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, { image: screenshot });
});

test("a dictation inside the restore window puts the clipboard back first", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: { image: PNG } });

  await pasteWithRestore(t, deliver, "first");
  await advance(t, 500);
  assert.deepStrictEqual(state.clip, { text: "first" });

  // The second dictation cancels the first restore; the screenshot must
  // survive it all the same.
  await pasteWithRestore(t, deliver, "second");
  assert.deepStrictEqual(state.clip, { text: "second" });
  await advance(t, 999);
  assert.deepStrictEqual(state.clip, { text: "second" }, "the first timer must not fire under the second paste");
  await advance(t, 1);
  assert.deepStrictEqual(state.clip.image, PNG);
});

test("restore keeps a file copy's references (text/uri-list)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  // File managers put the paths on the text format as well; the references
  // are what a paste uses, so they are put back on their own.
  const { deliver, state } = loadDeliver({
    trusted: true,
    clip: { text: "/home/me/report.pdf", "text/uri-list": URI_LIST },
  });

  await pasteWithRestore(t, deliver, "hello");
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip["text/uri-list"], URI_LIST);
  assert.strictEqual(state.clip.text, undefined);
});

test("an empty clipboard is left with the transcript, not cleared", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: {} });

  await pasteWithRestore(t, deliver, "hello");
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, { text: "hello" });
});

test("a text-only clipboard never reads image bytes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: { text: "old" } });

  await pasteWithRestore(t, deliver, "hello");
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, { text: "old" });
  assert.ok(!state.typeReads.some((format) => format.startsWith("image/")), state.typeReads.join());
});

test("a dictation while the timer's restore is still writing waits for it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state, electron } = loadDeliver({ trusted: true, clip: { image: PNG } });
  const { write } = electron.clipboard;
  let release;
  electron.clipboard.write = async (items) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return write(items);
  };

  await pasteWithRestore(t, deliver, "first");
  await advance(t, 1000); // the restore has read "first" back and is writing
  assert.strictEqual(typeof release, "function");
  const second = deliver("second", { mode: "paste", restoreClipboard: true, pasteDelayMs: DELAY });
  await flush();
  release();
  await flush();
  // Only now does the second dictation snapshot (the screenshot) and write.
  assert.deepStrictEqual(state.clip, { text: "second" });
  await advance(t, DELAY);
  assert.strictEqual((await second).method, "paste", "its own transcript is not mistaken for a newer copy");
  await advance(t, 1000);
  release();
  await flush();
  assert.deepStrictEqual(state.clip.image, PNG);
});

test("a clipboard restore that throws is logged and never fails the dictation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state, electron } = loadDeliver({ trusted: true, clip: { image: PNG } });
  electron.clipboard.write = async () => {
    throw new Error("clipboard owner went away");
  };

  const first = await pasteWithRestore(t, deliver, "first");
  assert.strictEqual(first.method, "paste");
  // Settled by the next dictation: the failing restore must not reject it.
  const second = await pasteWithRestore(t, deliver, "second");
  assert.strictEqual(second.method, "paste");
  assert.deepStrictEqual(state.clip, { text: "second" }, "the new transcript still went out");
  // And on the timer path it is logged, not thrown at the process.
  await advance(t, 1000);
  assert.strictEqual(state.logs.filter((line) => line.includes("clipboard restore failed")).length, 2);
});

// A clipboard manager re-owning the clipboard between read() and getType()
// makes the live item reject. That costs the restore, never the dictation.
for (const [label, breakRead] of [
  [
    "getType",
    (clipboard) => {
      const read = clipboard.read;
      clipboard.read = async () =>
        (await read()).map((item) => ({ ...item, getType: async () => Promise.reject(new Error("type not present")) }));
    },
  ],
  [
    "read",
    (clipboard) => {
      clipboard.read = async () => {
        throw new Error("clipboard busy");
      };
    },
  ],
]) {
  test(`a snapshot whose ${label} rejects still pastes and keeps the transcript on the clipboard`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    onMac(t);
    const { deliver, state, electron } = loadDeliver({ trusted: true, clip: { text: "old", image: PNG } });
    breakRead(electron.clipboard);

    const result = await pasteWithRestore(t, deliver, "my dictation");
    assert.strictEqual(result.method, "paste");
    assert.deepStrictEqual(state.execs, ["osascript"], "the keystroke went out");
    assert.deepStrictEqual(state.clip, { text: "my dictation" });
    await advance(t, 1000);
    assert.deepStrictEqual(state.clip, { text: "my dictation" }, "no restore without a snapshot");
    assert.ok(
      state.logs.some((line) => line.includes("clipboard snapshot failed")),
      "the failure is logged"
    );
  });
}

test("a dictation inside the restore window leaves a newer copy alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: { text: "old" } });
  const screenshot = Buffer.from("newer-screenshot");

  await pasteWithRestore(t, deliver, "first");
  state.clip = { image: screenshot }; // another app copied meanwhile
  // Settling the first restore must not put "old" back over the screenshot;
  // the second dictation snapshots the screenshot instead and restores it.
  await pasteWithRestore(t, deliver, "second");
  assert.deepStrictEqual(state.clip, { text: "second" });
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, { image: screenshot });
});

test("a file copy that also carries an image keeps the image", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({
    trusted: true,
    clip: { image: PNG, "text/uri-list": URI_LIST },
  });

  await pasteWithRestore(t, deliver, "hello");
  await advance(t, 1000);
  // The richer representation wins over the references.
  assert.deepStrictEqual(state.clip.image, PNG);
  assert.strictEqual(state.clip["text/uri-list"], undefined);
});

test("cancelling before the keystroke puts a screenshot back", async () => {
  const { deliver, state } = loadDeliver({ trusted: true, clip: { image: PNG } });
  const controller = new AbortController();
  const pending = deliver(
    "new transcript",
    { mode: "paste", restoreClipboard: true, pasteDelayMs: DELAY },
    controller.signal
  );
  controller.abort();

  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.deepStrictEqual(state.clip.image, PNG);
  assert.strictEqual(state.clip.text, undefined);
});

test("advertised but empty formats restore nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  // The clipboard lists an image and a file list, but both read back empty.
  const { deliver, state } = loadDeliver({
    trusted: true,
    clip: { image: EMPTY_IMAGE, "text/uri-list": Buffer.alloc(0) },
  });

  await pasteWithRestore(t, deliver, "hello");
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, { text: "hello" }, "no junk is written over the transcript");
});

test("an explicit copy survives a pending restore even when its text is unchanged", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, state } = loadDeliver({ trusted: true, clip: { image: PNG } });
  await pasteWithRestore(t, deliver, "corrected prompt");
  const keystrokes = state.execs.length;
  assert.strictEqual((await deliver("corrected prompt", { mode: "clipboard" })).method, "clipboard");
  await advance(t, 1000);
  assert.deepStrictEqual(state.clip, { text: "corrected prompt" });
  assert.strictEqual(state.execs.length, keystrokes, "explicit copy never simulates a paste");
});

// #291: another app replaces the clipboard during the paste delay (another
// copy, a clipboard manager). Pasting then would type ITS content into the
// target; nothing may be pasted, and the newer copy must be left alone.
for (const mode of ["paste", "paste-copy"]) {
  test(`${mode}: a clipboard taken over before the keystroke pastes nothing and keeps the newer copy`, async (t) => {
    onLinuxX11(t);
    const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool"] });
    const pending = deliver("Dictated agent prompt", { mode, restoreClipboard: true, pasteDelayMs: 30 });
    setTimeout(() => {
      state.clip = { text: "Unrelated text copied during paste delay" };
    }, 5);
    const result = await pending;
    assert.strictEqual(result.method, "clipboard-changed");
    assert.match(result.hint, /nothing was pasted/);
    assert.deepStrictEqual(state.execs, [], "no keystroke");
    assert.strictEqual(state.clip.text, "Unrelated text copied during paste delay");
    // Nor does a later restore put anything over it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await deliver("next", { mode: "clipboard" });
    assert.strictEqual(state.clip.text, "next");
  });
}

test("a clipboard taken over by an image (no text) is not pasted either", async (t) => {
  onLinuxX11(t);
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool"] });
  const pending = deliver("Dictated agent prompt", { mode: "paste", restoreClipboard: true, pasteDelayMs: 30 });
  setTimeout(() => {
    state.clip = { image: Buffer.from("png") };
  }, 5);
  assert.strictEqual((await pending).method, "clipboard-changed");
  assert.deepStrictEqual(state.execs, []);
});

test("a clipboard that reads as empty is no evidence: the paste goes ahead", async (t) => {
  // Some sessions can't read the clipboard from an unfocused window; refusing
  // every paste there would break auto-paste outright.
  onLinuxX11(t);
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool"] });
  const pending = deliver("Dictated agent prompt", { mode: "paste-copy", pasteDelayMs: 30 });
  setTimeout(() => {
    state.clip = {};
  }, 5);
  assert.strictEqual((await pending).method, "paste-copy");
  assert.deepStrictEqual(state.execs, ["xdotool"]);
});

test("an unchanged clipboard still pastes", async (t) => {
  onLinuxX11(t);
  // An identified, ordinary window: plain paste, restore and all.
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool", "xprop"], respond: x11Window("firefox") });
  assert.strictEqual((await deliver("hi", { mode: "paste", restoreClipboard: true, pasteDelayMs: 5 })).method, "paste");
  assert.deepStrictEqual(state.execs, ["xdotool"]);
});

test("a clipboard handing back CRLF for a multi-line transcript is still ours", async (t) => {
  onLinuxX11(t);
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool"] });
  const pending = deliver("first line\nsecond line", { mode: "paste-copy", pasteDelayMs: 30 });
  setTimeout(() => {
    state.clip = { text: "first line\r\nsecond line" };
  }, 5);
  assert.strictEqual((await pending).method, "paste-copy");
  assert.deepStrictEqual(state.execs, ["xdotool"]);
});

test("an empty read with only text formats is an unreadable clipboard, not a takeover", async (t) => {
  // Windows answers "" while another app holds the clipboard open, yet still
  // lists text/plain; refusing to paste then would be a false alarm.
  onLinuxX11(t);
  const { deliver, state, electron } = loadDeliver({ trusted: true, tools: ["xdotool"] });
  const pending = deliver("Dictated agent prompt", { mode: "paste-copy", pasteDelayMs: 30 });
  setTimeout(() => {
    electron.clipboard.readText = async () => "";
  }, 5);
  assert.strictEqual((await pending).method, "paste-copy");
  assert.deepStrictEqual(state.execs, ["xdotool"]);
});

test("on Wayland the takeover check stands aside: an unfocused read can be stale", async (t) => {
  onPlatform(t, "linux");
  const saved = {
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
    XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE,
    PATH: process.env.PATH,
  };
  process.env.WAYLAND_DISPLAY = "wayland-0";
  process.env.XDG_SESSION_TYPE = "wayland";
  process.env.PATH = "/earheart-test-bin";
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["wtype"] });
  const pending = deliver("Dictated agent prompt", { mode: "paste-copy", pasteDelayMs: 30 });
  setTimeout(() => {
    state.clip = { text: "what a stale read might show" };
  }, 5);
  assert.strictEqual((await pending).method, "paste-copy");
  assert.deepStrictEqual(state.execs, ["wtype"], "the paste went ahead, through wtype");
});

test("plain paste still restores a clipboard read back with CRLF", async (t) => {
  onLinuxX11(t);
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool"] });
  const controller = new AbortController();
  const pending = deliver("one\ntwo", { mode: "paste", restoreClipboard: true, pasteDelayMs: 20 }, controller.signal);
  await flush();
  state.clip = { text: "one\r\ntwo" };
  controller.abort();
  assert.deepStrictEqual(await pending, { method: "cancelled" });
  assert.strictEqual(state.clip.text, "old", "the previous clipboard came back");
});

for (const mode of ["paste", "paste-copy"]) {
  test(`untrusted ${mode}: clipboard takeover still offers transcript recovery`, async (t) => {
    onMac(t);
    const { deliver, state, electron } = loadDeliver({ trusted: false });
    // Another app copies right after the transcript is written, while
    // delivery awaits its delay.
    const { writeText } = electron.clipboard;
    electron.clipboard.writeText = async (text) => {
      await writeText(text);
      state.clip = { text: "Newer copy" };
    };
    const result = await deliver("Dictated prompt", { mode, restoreClipboard: true, pasteDelayMs: 0 });
    assert.deepStrictEqual(result, {
      method: "clipboard-changed",
      note: "Copy it from the menu bar icon",
      hint:
        "Another app changed the clipboard before Earheart could paste, so nothing was pasted and that copy was left as it was. " +
        "Copy the transcript from the menu bar icon (Copy last transcription).",
    });
    assert.deepStrictEqual(state.clip, { text: "Newer copy" });
    assert.deepStrictEqual(state.execs, [], "no keystroke");
  });
}

// macOS reports the auto-paste permission failures with unrelated wording; each
// must map to the toggle the user has to flip, with a note short enough for the
// overlay, and anything else must pass through untouched so the log still shows
// the real cause.
test("explainMacPasteError names the macOS permission that blocked the paste", () => {
  const automation = explainMacPasteError(
    new Error("execution error: Not authorized to send Apple events to System Events. (-1743)")
  );
  assert.match(automation.note, /Automation/);
  assert.match(automation.hint, /Privacy & Security ▸ Automation/);

  const accessibility = explainMacPasteError(
    new Error("execution error: System Events got an error: osascript is not allowed to send keystrokes. (1002)")
  );
  assert.match(accessibility.note, /Accessibility/);
  assert.match(accessibility.hint, /Settings ▸ General ▸ Fix auto-paste permission/);
  // The usual cause is an update invalidating the old grant; the hint says so,
  // because the toggle in System Settings still looks on.
  assert.match(accessibility.hint, /update/);

  // Our timeout killed osascript: stderr is empty and the message is the
  // command line, which must not be what the user reads.
  const killed = Object.assign(new Error("Command failed: osascript -e tell application"), {
    killed: true,
  });
  const timedOut = explainMacPasteError(killed);
  assert.match(timedOut.note, /prompt/i);
  assert.doesNotMatch(timedOut.note, /osascript/);

  const other = explainMacPasteError(new Error("Command failed: osascript"));
  // An unrecognised failure gets plain copy; the raw tool output is for the log.
  assert.doesNotMatch(other.note, /osascript|Command failed/);
  assert.doesNotMatch(other.hint, /osascript|Command failed/);
  assert.match(other.hint, /⌘V/);

  // Every note fits the overlay's single detail row.
  for (const r of [automation, accessibility, timedOut, other]) assert.ok(r.note.length <= 32, r.note);
});

// The permission reset clears TCC decisions by bundle identifier; if it drifts
// from the appId the packaged app is built with, the reset silently clears
// nothing and the stale grant stays.
test("the TCC bundle id matches the packaged appId", () => {
  const yml = fs.readFileSync(path.join(__dirname, "..", "electron-builder.yml"), "utf8");
  assert.strictEqual(yml.match(/^appId:\s*(\S+)/m)?.[1], MAC_BUNDLE_ID);
});

// A fake of the macOS permission primitives fixPastePermissions drives, with a
// call log so each test can check what was reset, prompted and opened.
// `reset` is a boolean for every service, or a {service: boolean} map.
function fakeMacPermissions({ trusted = true, automation = ["granted"], reset = true, openFails = false } = {}) {
  const calls = [];
  const statuses = [...automation];
  return {
    calls,
    accessibilityTrusted: (prompt = false) => {
      calls.push(prompt ? "prompt" : "check");
      return trusted;
    },
    automationStatus: async () => {
      calls.push("probe");
      return statuses.length > 1 ? statuses.shift() : statuses[0];
    },
    resetMacPermission: async (service) => {
      calls.push(`reset:${service}`);
      return typeof reset === "object" ? reset[service] : reset;
    },
    openAccessibilitySettings: async () => {
      calls.push("open:accessibility");
      if (openFails) throw new Error("no");
    },
    openAutomationSettings: async () => {
      calls.push("open:automation");
      if (openFails) throw new Error("no");
    },
  };
}

test("fixPastePermissions clears a stale Accessibility grant (and Automation's) before re-prompting", async () => {
  const p = fakeMacPermissions({ trusted: false });
  const result = await fixPastePermissions(p);
  assert.deepStrictEqual(result, { granted: false, pane: "accessibility", reset: true, opened: true });
  assert.deepStrictEqual(p.calls, [
    "check",
    "reset:Accessibility",
    "reset:AppleEvents",
    "prompt",
    "open:accessibility",
  ]);
  // A failed reset leaves Automation alone and still opens the pane.
  const failed = fakeMacPermissions({ trusted: false, reset: false });
  assert.strictEqual((await fixPastePermissions(failed)).reset, false);
  assert.ok(!failed.calls.includes("reset:AppleEvents"));
});

test("fixPastePermissions resets Automation only for a recorded denial", async () => {
  const allowed = fakeMacPermissions({ automation: ["denied", "granted"] });
  assert.deepStrictEqual(await fixPastePermissions(allowed), { granted: true });
  assert.deepStrictEqual(allowed.calls, ["check", "probe", "reset:AppleEvents", "probe"]);

  const stillDenied = fakeMacPermissions({ automation: ["denied"], reset: false });
  assert.deepStrictEqual(await fixPastePermissions(stillDenied), {
    granted: false,
    pane: "automation",
    reset: false,
    automation: "denied",
    opened: true,
  });

  // A timed-out probe is a prompt still waiting: nothing to clear.
  const pending = fakeMacPermissions({ automation: ["pending"] });
  assert.strictEqual((await fixPastePermissions(pending)).automation, "pending");
  assert.ok(!pending.calls.some((c) => c.startsWith("reset:")));

  const granted = fakeMacPermissions();
  assert.deepStrictEqual(await fixPastePermissions(granted), { granted: true });

  const noPane = fakeMacPermissions({ trusted: false, openFails: true });
  assert.strictEqual((await fixPastePermissions(noPane)).opened, false);
});

// The Automation pane has no +/−, and a prompt that is still waiting has no
// entry to toggle: each result must send the user somewhere that exists.
test("permissionFixStatus gives instructions that match the pane", () => {
  assert.strictEqual(permissionFixStatus({ granted: true }).cls, "status ok");

  const accReset = permissionFixStatus({ granted: false, pane: "accessibility", reset: true, opened: true });
  assert.doesNotMatch(accReset.text, /−/);
  const accStale = permissionFixStatus({ granted: false, pane: "accessibility", reset: false, opened: true });
  assert.match(accStale.text, /remove it with −/);

  for (const reset of [true, false]) {
    for (const automation of ["denied", "pending", "error"]) {
      const { text } = permissionFixStatus({ granted: false, pane: "automation", reset, opened: true, automation });
      assert.doesNotMatch(text, /−/, `${automation}/${reset}`);
    }
  }
  assert.match(
    permissionFixStatus({ granted: false, pane: "automation", opened: true, automation: "pending" }).text,
    /Allow/
  );
  assert.match(
    permissionFixStatus({ granted: false, pane: "automation", opened: true, automation: "denied" }).text,
    /System Events on/
  );

  for (const pane of ["accessibility", "automation"]) {
    const closed = permissionFixStatus({ granted: false, pane, opened: false });
    assert.strictEqual(closed.cls, "status err");
    assert.match(closed.text, /manually/);
  }
  // Pane didn't open and the stale entry wasn't cleared: removing it by hand is
  // still the instruction that matters — but never for Automation.
  assert.match(
    permissionFixStatus({ granted: false, pane: "accessibility", reset: false, opened: false }).text,
    /remove it with −/
  );
  assert.doesNotMatch(
    permissionFixStatus({ granted: false, pane: "automation", reset: false, opened: false }).text,
    /−/
  );
});

test("the refocus check moves on to Automation once Accessibility is on", async () => {
  assert.deepStrictEqual(await checkPastePermissions(fakeMacPermissions({ trusted: false })), {
    granted: false,
    accessibility: false,
  });
  const pending = fakeMacPermissions({ automation: ["pending"] });
  assert.deepStrictEqual(await checkPastePermissions(pending), {
    granted: false,
    accessibility: true,
    automation: "pending",
  });
  // Passive: no reset, no prompt, no pane.
  assert.deepStrictEqual(pending.calls, ["check", "probe"]);

  assert.strictEqual(permissionCheckStatus({ granted: false, accessibility: false }), null);
  assert.strictEqual(permissionCheckStatus({ granted: true }).cls, "status ok");
  assert.match(permissionCheckStatus({ granted: false, accessibility: true, automation: "pending" }).text, /Allow/);
  assert.match(permissionCheckStatus({ granted: false, accessibility: true, automation: "denied" }).text, /Automation/);
  assert.strictEqual(
    permissionCheckStatus({ granted: false, accessibility: true, automation: "error" }).cls,
    "status err"
  );
});

// Each Settings refocus asks; an unanswered Automation prompt holds the probe
// for up to 30 s, and every refocus in that time would start another osascript.
test("refocus checks that overlap share one probe", async () => {
  let release;
  let probes = 0;
  const p = {
    accessibilityTrusted: () => true,
    automationStatus: () => {
      probes++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const first = checkPastePermissions(p);
  const second = checkPastePermissions(p);
  release("granted");
  assert.deepStrictEqual(await Promise.all([first, second]), [
    { granted: true, accessibility: true, automation: "granted" },
    { granted: true, accessibility: true, automation: "granted" },
  ]);
  assert.strictEqual(probes, 1);
  // Once it has answered, the next refocus probes afresh.
  const third = checkPastePermissions(p);
  release("denied");
  assert.strictEqual((await third).automation, "denied");
  assert.strictEqual(probes, 2);
});

function fakeMarker(value = "") {
  return {
    value,
    read() {
      return this.value;
    },
    write(v) {
      this.value = v;
    },
  };
}

test("repairPastePermissions clears stale grants once per build, and retries a failed reset", async () => {
  const env = { platform: "darwin", packaged: true, version: "0.32.0" };

  const p = fakeMacPermissions({ trusted: false });
  const marker = fakeMarker("0.31.1");
  assert.strictEqual(await repairPastePermissions({ p, marker, ...env }), "repaired");
  assert.deepStrictEqual(p.calls, ["check", "reset:Accessibility", "reset:AppleEvents", "prompt"]);
  assert.strictEqual(marker.value, "0.32.0");

  // Same build, still untrusted (the user dismissed the prompt): no second
  // reset, just the prompt offer.
  const again = fakeMacPermissions({ trusted: false });
  assert.strictEqual(await repairPastePermissions({ p: again, marker, ...env }), "already-repaired");
  assert.deepStrictEqual(again.calls, ["check", "prompt"]);

  // A failed reset is not recorded, so the next launch tries again.
  const failing = fakeMacPermissions({ trusted: false, reset: false });
  const unrecorded = fakeMarker("0.31.1");
  assert.strictEqual(await repairPastePermissions({ p: failing, marker: unrecorded, ...env }), "reset-failed");
  assert.strictEqual(unrecorded.value, "0.31.1");

  // Accessibility cleared but Automation didn't: not recorded, so a launch
  // that is still untrusted retries both.
  const split = fakeMacPermissions({ trusted: false, reset: { Accessibility: true, AppleEvents: false } });
  const splitMarker = fakeMarker("0.31.1");
  assert.strictEqual(await repairPastePermissions({ p: split, marker: splitMarker, ...env }), "reset-failed");
  assert.strictEqual(splitMarker.value, "0.31.1");
  // Once Accessibility is trusted, never reset blind: that could revoke a
  // grant the user just gave.
  const grantedSince = fakeMacPermissions();
  assert.strictEqual(await repairPastePermissions({ p: grantedSince, marker: splitMarker, ...env }), "not-needed");
  assert.deepStrictEqual(grantedSince.calls, ["check"]);

  // Trusted or not macOS: nothing to do and nothing recorded.
  for (const [over, trusted] of [
    [{}, true],
    [{ platform: "linux" }, false],
  ]) {
    const q = fakeMacPermissions({ trusted });
    const m = fakeMarker();
    assert.strictEqual(await repairPastePermissions({ p: q, marker: m, ...env, ...over }), "not-needed");
    assert.ok(!q.calls.some((c) => c.startsWith("reset:")));
    assert.strictEqual(m.value, "");
  }
  // Unpackaged: nothing of ours to reset, but still prompt.
  const dev = fakeMacPermissions({ trusted: false });
  const devMarker = fakeMarker();
  assert.strictEqual(
    await repairPastePermissions({ p: dev, marker: devMarker, ...env, packaged: false }),
    "already-repaired"
  );
  assert.deepStrictEqual(dev.calls, ["check", "prompt"]);
  assert.strictEqual(devMarker.value, "");
});

// The real adapters, with the child process faked: never touch live TCC.
test("automationStatus and resetMacPermission drive osascript and tccutil correctly", async () => {
  const fail = (props) => async () => {
    throw Object.assign(new Error(props.message ?? ""), props);
  };
  const mac = { platform: "darwin" };
  assert.strictEqual(await automationStatus({ ...mac, run: async () => "System Events" }), "granted");
  assert.strictEqual(await automationStatus({ ...mac, run: fail({ killed: true }) }), "pending");
  assert.strictEqual(
    await automationStatus({
      ...mac,
      run: fail({ message: "Not authorized to send Apple events to System Events. (-1743)" }),
    }),
    "denied"
  );
  assert.strictEqual(await automationStatus({ ...mac, run: fail({ message: "boom" }) }), "error");
  assert.strictEqual(await automationStatus({ platform: "linux", run: fail({ message: "unused" }) }), "granted");

  const runs = [];
  const run = async (cmd, args) => runs.push([cmd, ...args]);
  assert.strictEqual(await resetMacPermission("Accessibility", { ...mac, packaged: true, run }), true);
  // Scoped to our bundle id: without it tccutil resets the service for every app.
  assert.deepStrictEqual(runs, [["/usr/bin/tccutil", "reset", "Accessibility", MAC_BUNDLE_ID]]);
  assert.strictEqual(await resetMacPermission("Accessibility", { ...mac, packaged: false, run }), false);
  assert.strictEqual(await resetMacPermission("Accessibility", { platform: "linux", packaged: true, run }), false);
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(
    await resetMacPermission("AppleEvents", { ...mac, packaged: true, run: fail({ message: "no" }) }),
    false
  );
});

test("overlapping repair requests share one run", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const p = fakeMacPermissions({ trusted: false });
  const resetOnce = p.resetMacPermission;
  p.resetMacPermission = async (service) => {
    await gate;
    return resetOnce(service);
  };
  const marker = fakeMarker();
  let writes = 0;
  const countingMarker = {
    read: () => marker.read(),
    write: (v) => {
      writes++;
      return marker.write(v);
    },
  };
  const env = { p, marker: countingMarker, platform: "darwin", packaged: true, version: "0.32.0" };
  const first = repairPastePermissions(env);
  const second = repairPastePermissions(env);
  release();
  assert.deepStrictEqual(await Promise.all([first, second]), ["repaired", "repaired"]);
  assert.deepStrictEqual(
    p.calls.filter((c) => c !== "check"),
    ["reset:Accessibility", "reset:AppleEvents", "prompt"]
  );
  assert.strictEqual(writes, 1);
});

test("startup repairs only on a returning user's visible launch in a paste mode", () => {
  const base = { smokeTest: false, firstRun: false, hidden: false, mode: "paste" };
  assert.strictEqual(shouldRepairAtStartup(base), true);
  assert.strictEqual(shouldRepairAtStartup({ ...base, mode: "paste-copy" }), true);
  for (const over of [{ smokeTest: true }, { firstRun: true }, { hidden: true }, { mode: "clipboard" }]) {
    assert.strictEqual(shouldRepairAtStartup({ ...base, ...over }), false, JSON.stringify(over));
  }
});

// ---------------------------------------------------------------------------
// A paste tool that exits 0 is no proof anything was pasted (#427): a Linux
// terminal swallows Ctrl+V, macOS Secure Input drops synthetic keystrokes. The
// restore one second later then erased the only copy of the transcript left
// outside History. Terminals get their own chord; wherever the paste can't be
// trusted, the transcript stays on the clipboard instead of the old contents.

// An X11 focused window whose WM_CLASS is `wmClass` (null: unidentifiable).
function x11Window(wmClass) {
  return (cmd, args) => {
    if (cmd === "xdotool" && args[0] === "getactivewindow") return wmClass === null ? new Error("no window") : "4242\n";
    if (cmd === "xdotool" && args[0] === "getwindowpid") return new Error("no _NET_WM_PID");
    if (cmd === "xprop") return `WM_CLASS(STRING) = "${wmClass}", "${wmClass}"\n`;
    return undefined;
  };
}
const keystrokes = (state) => state.args.filter((args) => args[0] === "key");

function onWayland(t) {
  onPlatform(t, "linux");
  const saved = {
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
    XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE,
    PATH: process.env.PATH,
  };
  process.env.WAYLAND_DISPLAY = "wayland-0";
  process.env.XDG_SESSION_TYPE = "wayland";
  process.env.PATH = "/earheart-test-bin";
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

for (const [label, wmClass, chord, restored] of [
  ["a terminal gets Ctrl+Shift+V", "gnome-terminal-server", "ctrl+shift+v", false],
  ["an editor that may show a terminal gets Ctrl+V", "code", "ctrl+v", false],
  ["a window that can't be identified gets Ctrl+V", null, "ctrl+v", false],
  ["an ordinary window gets Ctrl+V and its restore", "firefox", "ctrl+v", true],
]) {
  test(`X11: ${label}${restored ? "" : ", and the transcript stays on the clipboard"}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    onLinuxX11(t);
    const { deliver, state } = loadDeliver({ trusted: true, tools: ["xdotool", "xprop"], respond: x11Window(wmClass) });
    const result = await pasteWithRestore(t, deliver, "hello");
    assert.deepStrictEqual(keystrokes(state), [["key", "--clearmodifiers", chord]]);
    t.mock.timers.tick(1000);
    await flush();
    if (restored) {
      assert.strictEqual(result.method, "paste");
      assert.strictEqual(state.clip.text, "old");
    } else {
      // Pasted, maybe, and certainly still on the clipboard: the card says so.
      assert.strictEqual(result.method, "paste-copy");
      assert.strictEqual(state.clip.text, "hello");
    }
  });
}

test("Wayland: the focused window can't be identified, so the transcript stays on the clipboard", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onWayland(t);
  const { deliver, state } = loadDeliver({ trusted: true, tools: ["wtype"] });
  const result = await pasteWithRestore(t, deliver, "hello");
  assert.deepStrictEqual(state.execs, ["wtype"]);
  t.mock.timers.tick(1000);
  await flush();
  assert.strictEqual(result.method, "paste-copy");
  assert.strictEqual(state.clip.text, "hello");
});

for (const mode of ["paste", "paste-copy"]) {
  // The keystroke may land (a terminal's Secure Keyboard Entry need not stop
  // it), so it is still sent; it may not, so the transcript is kept.
  test(`macOS ${mode}: Secure Input on still pastes, but the transcript stays on the clipboard`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    onMac(t);
    const { deliver, state } = loadDeliver({
      trusted: true,
      clip: { text: "mine" },
      respond: (cmd, args) => (cmd === "osascript" && args[0] === "-l" ? "secure\n" : undefined),
    });
    const result = await pasteWithRestore(t, deliver, "hello", mode);
    assert.strictEqual(result.method, "paste-copy");
    // An aside on the card, not a failure: no note, no notification.
    assert.match(result.info, /Secure input/);
    assert.match(result.info, /⌘V/);
    assert.ok(result.info.length <= 32, result.info);
    assert.strictEqual(result.note, undefined);
    assert.strictEqual(result.hint, undefined);
    assert.ok(
      state.args.some((args) => args.includes("on run argv")),
      "the paste script ran"
    );
    assert.ok(state.probes.some((probe) => probe.some((a) => /IsSecureEventInputEnabled/.test(a))));
    t.mock.timers.tick(1000);
    await flush();
    assert.strictEqual(state.clip.text, "hello");
  });
}

test("Cancel during the focused-window check sends no keystroke and keeps the restore promise", async (t) => {
  onLinuxX11(t);
  const controller = new AbortController();
  const window = x11Window("firefox");
  const { deliver, state } = loadDeliver({
    trusted: true,
    tools: ["xdotool", "xprop"],
    respond: (cmd, args) => {
      if (cmd === "xprop") controller.abort();
      return window(cmd, args);
    },
  });
  const result = await deliver("hello", { mode: "paste", restoreClipboard: true, pasteDelayMs: 0 }, controller.signal);
  assert.deepStrictEqual(result, { method: "cancelled" });
  assert.deepStrictEqual(keystrokes(state), []);
  assert.strictEqual(state.clip.text, "old");
});

// The last await before the keystroke is the takeover check's clipboard read:
// a Cancel landing there must still stop the keystroke, and plain paste keeps
// its promise to put the previous clipboard back.
for (const [platform, setup] of [
  ["linux", onLinuxX11],
  ["win32", (t) => onPlatform(t, "win32")],
]) {
  test(`${platform}: Cancel during the last clipboard check sends no keystroke`, async (t) => {
    setup(t);
    const controller = new AbortController();
    const { deliver, state, electron } = loadDeliver({
      trusted: true,
      tools: ["xdotool", "xprop"],
      respond: x11Window("firefox"),
    });
    const pending = deliver("hello", { mode: "paste", restoreClipboard: true, pasteDelayMs: 5 }, controller.signal);
    await flush();
    const { readText } = electron.clipboard;
    electron.clipboard.readText = async () => {
      electron.clipboard.readText = readText;
      controller.abort();
      return readText();
    };
    assert.deepStrictEqual(await pending, { method: "cancelled" });
    assert.deepStrictEqual(state.execs, [], "no keystroke tool ran");
    assert.strictEqual(state.clip.text, "old");
  });
}

for (const [platform, setup, tool] of [
  ["linux", onLinuxX11, "xdotool"],
  ["win32", (t) => onPlatform(t, "win32"), "powershell.exe"],
]) {
  test(`${platform}: Cancel can kill the paste keystroke in flight`, async (t) => {
    setup(t);
    const controller = new AbortController();
    const { deliver, state } = loadDeliver({
      trusted: true,
      tools: ["xdotool", "xprop"],
      respond: x11Window("firefox"),
    });
    await deliver("hello", { mode: "paste-copy", pasteDelayMs: 0 }, controller.signal);
    const index = state.args.findIndex(
      (args, i) => state.execs[i] === tool && (args[0] === "key" || args.some((a) => /SendWait/.test(a)))
    );
    assert.ok(index >= 0, state.execs.join(","));
    assert.strictEqual(state.opts[index]?.signal, controller.signal);
    if (platform === "win32") {
      // By absolute path, never a powershell.exe found on PATH or in the cwd.
      assert.match(state.paths[index], /^[A-Z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    }
  });
}

// Password managers mark what they copy so clipboard history skips it and
// their own timer can clear it. A restore that dropped the marker would turn
// a secret into an ordinary, recorded, never-cleared copy. Electron 45 lists
// and writes raw platform formats under "electron application/osclipboard"
// (checked under Xvfb: an x-kde-passwordManagerHint written that way reaches
// xclip's TARGETS, and read() lists it back).
for (const marker of [
  'electron application/osclipboard;format="x-kde-passwordManagerHint"',
  'electron application/osclipboard;format="org.nspasteboard.ConcealedType"',
  'electron application/osclipboard;format="ExcludeClipboardContentFromMonitorProcessing"',
]) {
  test(`restore keeps a password manager's marker: ${marker.slice(marker.indexOf('"'))}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    onMac(t);
    const { deliver, state } = loadDeliver({
      trusted: true,
      clip: { text: "hunter2", [marker]: Buffer.from("secret") },
    });
    await pasteWithRestore(t, deliver, "hello");
    t.mock.timers.tick(1000);
    await flush();
    assert.strictEqual(state.clip.text, "hunter2");
    assert.deepStrictEqual(state.clip[marker], Buffer.from("secret"));
  });
}

test("restore keeps a marker with no data (macOS ConcealedType is often empty)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const marker = 'electron application/osclipboard;format="org.nspasteboard.ConcealedType"';
  const { deliver, state } = loadDeliver({ trusted: true, clip: { text: "hunter2", [marker]: Buffer.alloc(0) } });
  await pasteWithRestore(t, deliver, "hello");
  t.mock.timers.tick(1000);
  await flush();
  assert.strictEqual(state.clip.text, "hunter2");
  assert.ok(marker in state.clip, Object.keys(state.clip).join(","));
});

// Quit asks this before letting the process go (main.js before-quit): a quit
// inside the restore window would otherwise leave the transcript on the
// clipboard, and on X11 take ownership of the clipboard with it.
test("restorePending reports an armed restore until it is settled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { deliver, restorePending, settlePendingRestore, state } = loadDeliver({
    trusted: true,
    clip: { text: "mine" },
  });
  assert.strictEqual(restorePending(), false);
  await pasteWithRestore(t, deliver, "dictated");
  assert.strictEqual(restorePending(), true);
  await settlePendingRestore();
  assert.strictEqual(restorePending(), false);
  assert.deepStrictEqual(state.clip, { text: "mine" });
});

// A voice command started inside a dictation's restore window: its selection
// capture snapshotted the transcript, the pending restore then came due while
// the capture's marker was on the clipboard (so it stood down), and the
// capture put the transcript back. The user's own clipboard was gone.
test("a voice command inside the restore window still leaves the user's clipboard", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  onMac(t);
  const { createSelectionCapture } = require("../main/commands/selection");
  const { deliver, snapshotClipboard, restoreSnapshot, settlePendingRestore, electron, state } = loadDeliver({
    trusted: true,
    clip: { text: "mine" },
  });
  await pasteWithRestore(t, deliver, "dictated");
  const capture = createSelectionCapture({
    clipboard: electron.clipboard,
    snapshot: snapshotClipboard,
    restore: restoreSnapshot,
    settleClipboard: settlePendingRestore,
    platform: {
      captureSupport: () => ({ ok: true }),
      secureInputActive: async () => false,
      waitForModifiersReleased: async () => true,
      // The copy takes long enough for the dictation's restore to come due.
      sendCopy: async () => {
        t.mock.timers.tick(1000);
        await flush();
        state.clip = { text: "selected words" };
      },
    },
    modifierWaitMs: 10,
  });
  assert.deepStrictEqual(await capture.capture(), { ok: true, text: "selected words" });
  t.mock.timers.tick(1000);
  await flush();
  assert.deepStrictEqual(state.clip, { text: "mine" });
});

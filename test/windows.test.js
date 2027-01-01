// The overlay window's platform policy: which native calls showOverlay() makes,
// with which options, and in which order.
//
// main/windows.js destructures `electron` at module scope and has never been
// executed by a test before this file — test/overlay-contract.test.js only reads
// it as text for INK_COLOR. It is loaded here against a recording fake
// BrowserWindow using the same Module._load interception test/deliver.test.js
// uses, so the real createOverlay()/showOverlay() control flow runs under plain
// `node --test` with no Electron binary and no window server.
//
// What this file can and cannot prove: it pins the JavaScript — call frequency,
// exact options, ordering, and platform gating. It cannot execute a line of macOS
// window behaviour, so whether the overlay really shows on the active Space is a
// manual check on a Mac: launch the app, switch to another Space (or a full-screen
// app), start dictating, and the overlay must appear there — on every show, across
// several launches. Background: #164.

const { test } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { fromAllowedWindow } = require("./helpers/ipc-sender");
const { readCameraAreas, watchNotch } = require("../main/mac-notch");
const { watchTaskbar } = require("../main/windows-taskbar");

const WINDOWS = require.resolve("../main/windows");

// The overlay floats on Wayland. Don't let the desktop running this decide.
delete process.env.XDG_SESSION_TYPE;
delete process.env.WAYLAND_DISPLAY;

// A BrowserWindow that records every call as [name, ...args], so a test can
// assert not just that something happened but where it happened relative to
// everything else. Geometry answers are fixed: nothing here depends on layout.
function makeFakeWindow(calls, { refuseRejoin = false, webContentsHandlers = {}, loadFails = false } = {}) {
  // Tracks the NSWindow's all-Spaces collection-behaviour bit, so a test can
  // clear it after creation to stand in for the bit being lost at runtime.
  // refuseRejoin stands in for the other failure the production warn
  // distinguishes: the set itself silently not taking.
  let bit = false;
  return class FakeWindow {
    constructor(options) {
      calls.push(["construct", options]);
      this.handlers = {};
      this.visible = options.show !== false;
      this.minimum = [options.minWidth ?? 0, options.minHeight ?? 0];
      // Geometry is tracked so the drag and resize handlers can be driven
      // against a window that really moves.
      this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width, height: options.height };
      this.webContents = {
        getZoomFactor: () => 1,
        on: (event, handler) => {
          webContentsHandlers[event] = handler;
        },
        once: (event, handler) => {
          webContentsHandlers[event] = handler;
        },
        removeListener: (event, handler) => {
          if (webContentsHandlers[event] === handler) delete webContentsHandlers[event];
        },
        setWindowOpenHandler: (handler) => {
          webContentsHandlers.windowOpen = handler;
        },
        send: (channel, payload) => calls.push(["send", channel, payload]),
        isLoading: () => false,
        isCrashed: () => this.crashed === true,
        reload: () => calls.push(["reload"]),
      };
    }
    setAlwaysOnTop(...args) {
      calls.push(["setAlwaysOnTop", ...args]);
    }
    isAlwaysOnTop() {
      return true;
    }
    setVisibleOnAllWorkspaces(visible, options) {
      bit = refuseRejoin ? false : visible;
      calls.push(["setVisibleOnAllWorkspaces", visible, options]);
    }
    isVisibleOnAllWorkspaces() {
      calls.push(["isVisibleOnAllWorkspaces", bit]);
      return bit;
    }
    loadFile(file, options) {
      calls.push(["loadFile", file, options]);
      // Electron rejects with ERR_ABORTED when a load is cut off by a close
      // or another navigation.
      if (loadFails)
        return Promise.reject(Object.assign(new Error("ERR_ABORTED (-3) loading"), { code: "ERR_ABORTED" }));
      return Promise.resolve();
    }
    setBounds(bounds) {
      calls.push(["setBounds", bounds]);
      this.bounds = { ...this.bounds, ...bounds };
    }
    getSize() {
      return [this.bounds.width, this.bounds.height];
    }
    getBounds() {
      return { ...this.bounds };
    }
    getMinimumSize() {
      return this.minimum;
    }
    setMinimumSize(width, height) {
      this.minimum = [width, height];
    }
    getContentBounds() {
      return { ...this.bounds, height: this.bounds.height - 36 };
    }
    isMaximized() {
      return false;
    }
    isMinimized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    isSnapped() {
      return false;
    }
    setSize(w, h) {
      calls.push(["setSize", w, h]);
      this.bounds = { ...this.bounds, width: w, height: h };
    }
    getPosition() {
      return [this.bounds.x, this.bounds.y];
    }
    setPosition(x, y) {
      calls.push(["setPosition", x, y]);
      this.bounds = { ...this.bounds, x, y };
    }
    showInactive() {
      this.visible = true;
      calls.push(["showInactive"]);
    }
    // Present so the test can prove they are never reached: the card must never
    // take focus from the app being dictated into.
    show() {
      calls.push(["show"]);
    }
    focus() {
      calls.push(["focus"]);
    }
    moveTop() {
      calls.push(["moveTop"]);
    }
    hookWindowMessage(message, handler) {
      this.handlers[message] = handler;
    }
    // Queries are recorded too, so "no window call" assertions mean exactly that.
    isDestroyed() {
      calls.push(["isDestroyed"]);
      return this.closed || false;
    }
    setBackgroundColor(color) {
      calls.push(["setBackgroundColor", color]);
    }
    // Tracks show/hide so the wake re-join (#353) can tell a hidden card from
    // one on screen. Created hidden, as createOverlay() asks (show: false).
    isVisible() {
      calls.push(["isVisible"]);
      return this.visible;
    }
    hide() {
      this.visible = false;
      calls.push(["hide"]);
    }
    destroy() {
      calls.push(["destroy"]);
      // Like Electron: no "close", straight to "closed".
      if (!this.closed) {
        this.closed = true;
        this.handlers.closed?.();
      }
    }
    on(name, handler) {
      this.handlers[name] = handler;
    }
    once(name, handler) {
      this.handlers[name] = handler;
    }
    close() {
      let prevented = false;
      this.handlers.close?.({
        preventDefault: () => {
          prevented = true;
        },
      });
      if (!prevented) {
        this.closed = true;
        this.handlers.closed?.();
      }
    }
  };
}

// Load a fresh main/windows.js against fakes. Fresh per test because the module
// keeps the overlay as module-level singleton state.
//
// `displays` is a mutable list of work areas (the first is primary), so a test
// can unplug a monitor mid-run; `stored` is what settings.get() returns, and
// every settings.save() lands in `saved`. ipcMain handlers are captured in
// `ipc` so the overlay's drag/resize channels can be driven directly.
function loadWindows({
  refuseRejoin = false,
  displays = [{ x: 0, y: 0, width: 1920, height: 1080 }],
  primary = {},
  probe = null,
  stored = {},
  confirm = () => 0,
  init = true,
  nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true }),
  save = null,
  loadFails = false,
  isPackaged = false,
} = {}) {
  const calls = [];
  const warnings = [];
  const errors = [];
  const infos = [];
  const webContentsHandlers = {};
  const ipc = {};
  const saved = [];
  // Nearest display: the one containing the point, else the closest by
  // distance to its work area — a fair stand-in for Electron's choice.
  const nearest = ({ x, y }) => {
    const dist = (a) =>
      Math.hypot(Math.max(a.x - x, 0, x - (a.x + a.width - 1)), Math.max(a.y - y, 0, y - (a.y + a.height - 1)));
    return displays.reduce((best, a) => (dist(a) < dist(best) ? a : best));
  };
  // `primary` carries the first display's bounds where they differ.
  const displayOf = (workArea) => ({
    bounds: workArea,
    workArea,
    id: workArea.id,
    scaleFactor: workArea.scaleFactor ?? 1,
    ...(workArea === displays[0] && primary),
  });
  const electron = {
    app: { isPackaged },
    nativeTheme,
    systemPreferences: new EventEmitter(),
    BrowserWindow: makeFakeWindow(calls, { refuseRejoin, webContentsHandlers, loadFails }),
    dialog: {
      showMessageBoxSync: (_win, options) => {
        calls.push(["confirm", options]);
        return confirm();
      },
    },
    ipcMain: {
      on: (channel, handler) => {
        ipc[channel] = fromAllowedWindow(channel, handler);
      },
    },
    screen: Object.assign(new EventEmitter(), {
      getPrimaryDisplay: () => displayOf(displays[0]),
      getAllDisplays: () => displays.map(displayOf),
      getDisplayNearestPoint: (point) => displayOf(nearest(point)),
      getDisplayMatching: ({ x, y, width, height }) => displayOf(nearest({ x: x + width / 2, y: y + height / 2 })),
    }),
  };
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "electron") return electron;
    if (request === "./mac-notch" && probe) {
      return { watchNotch: (screen, changed) => watchNotch(screen, changed, probe) };
    }
    if (request === "./windows-taskbar" && probe) {
      return { watchTaskbar: (electron, win, changed) => watchTaskbar(electron, win, changed, probe) };
    }
    if (request === "./settings") {
      return { get: () => stored, save: save || ((next) => saved.push(next)) };
    }
    if (request === "./util/logger") {
      return {
        info: (msg) => infos.push(msg),
        warn: (...args) => warnings.push(args.join(" ")),
        error: (...args) => errors.push(args.join(" ")),
      };
    }
    return realLoad.call(this, request, ...rest);
  };
  delete require.cache[WINDOWS];
  try {
    const windows = require(WINDOWS);
    if (init) windows.init(); // the overlay's handlers, as main.js registers them
    return {
      windows,
      calls,
      warnings,
      errors,
      infos,
      webContentsHandlers,
      ipc,
      saved,
      displays,
      screen: electron.screen,
      preferences: electron.systemPreferences,
    };
  } finally {
    Module._load = realLoad;
    delete require.cache[WINDOWS];
  }
}

// Pin process.platform for one test, restored afterwards — the pattern
// test/deliver.test.js:50-54 already uses. Both platform guards in
// main/windows.js read process.platform at call time, so no reload is needed.
function onPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

// The opening the "one show on macOS" cases share: load, create, then note where
// the show begins so assertions can slice the calls it made. Cases that assert
// between create and show, or load twice, set themselves up instead — calling
// onPlatform twice in one test would leave the override in place for the rest of
// the file, because t.after hooks run in registration order.
function showOnceOnDarwin(t, options) {
  onPlatform(t, "darwin");
  const { windows, calls, warnings } = loadWindows(options);
  windows.createOverlay();
  const show = calls.length;
  windows.showOverlay();
  return { windows, calls, warnings, show, during: calls.slice(show) };
}

const names = (calls) => calls.map(([name]) => name);
const indexOf = (calls, name) => names(calls).indexOf(name);
const countOf = (calls, name) => names(calls).filter((n) => n === name).length;
// The fake records liveness and visibility reads too; drop them where a test
// means "nothing changed" rather than "nothing was asked".
const withoutQueries = (calls) => calls.filter(([name]) => name !== "isDestroyed" && name !== "isVisible");

test("overlay renderer loss invokes the injected callback before reload", () => {
  const { windows, calls, webContentsHandlers } = loadWindows();
  windows.createOverlay({ onOverlayRendererGone: () => calls.push(["renderer-gone-callback"]) });

  webContentsHandlers["render-process-gone"]();

  const callback = indexOf(calls, "renderer-gone-callback");
  const reloaded = indexOf(calls, "reload");
  assert.ok(callback >= 0, "renderer loss should notify the injected callback");
  assert.ok(reloaded > callback, "the callback must run before renderer reload");
});

test("overlay renderer loss replays the exact error status after reload", () => {
  const status = {
    status: "error",
    detail: { message: "Recording lost because the overlay stopped unexpectedly" },
  };
  const { windows, calls, webContentsHandlers } = loadWindows();
  windows.createOverlay({
    onOverlayRendererGone: () => {
      calls.push(["renderer-gone-callback"]);
      windows.sendToOverlay("pipeline:status", status);
    },
  });

  webContentsHandlers["render-process-gone"]();

  assert.strictEqual(
    countOf(calls.slice(indexOf(calls, "reload")), "send"),
    0,
    "the error status must not be sent to the dead renderer"
  );
  webContentsHandlers["did-finish-load"]();

  const replay = calls.find(([name, channel]) => name === "send" && channel === "pipeline:status");
  assert.deepStrictEqual(replay, ["send", "pipeline:status", status]);
});

// Audit L4: the reloading flag was cleared only by the reload's did-finish-load.
// A reload that failed left it set, and from then on every error card was held
// for a load that would never come.
test("overlay renderer loss: a failed reload doesn't swallow later error cards", () => {
  const { windows, calls, webContentsHandlers } = loadWindows();
  windows.createOverlay({ onOverlayRendererGone: () => {} });
  webContentsHandlers["render-process-gone"]();
  webContentsHandlers["did-fail-load"]({}, -6, "ERR_FILE_NOT_FOUND", "file:///overlay.html", true);
  assert.strictEqual(webContentsHandlers["did-finish-load"], undefined, "the finish listener is let go");

  const status = { status: "error", detail: { message: "a later failure" } };
  windows.sendToOverlay("pipeline:status", status);
  const sent = calls.find(([name, channel]) => name === "send" && channel === "pipeline:status");
  assert.deepStrictEqual(sent, ["send", "pipeline:status", status]);
});

// Audit L4: a renderer that keeps dying used to be reloaded at once, every
// time, forever. The first crash still reloads at once; a crash soon after
// waits (1 s, 2 s, 4 s), and past that the overlay stops reloading and says so.
function crashLoopRig(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const rig = loadWindows();
  rig.gaveUp = 0;
  rig.windows.createOverlay({ onOverlayRendererGone() {}, onOverlayCrashLoop: () => rig.gaveUp++ });
  rig.crash = () => {
    rig.webContentsHandlers["render-process-gone"]();
  };
  rig.reloads = () => countOf(rig.calls, "reload");
  rig.loaded = () => rig.webContentsHandlers["did-finish-load"]?.();
  return rig;
}

test("overlay crash loop: later crashes in the window back off before reloading", (t) => {
  const rig = crashLoopRig(t);
  rig.crash();
  assert.strictEqual(rig.reloads(), 1, "the first crash reloads at once");
  rig.loaded();
  for (const [n, delay] of [
    [2, 1000],
    [3, 2000],
    [4, 4000],
  ]) {
    rig.crash();
    assert.strictEqual(rig.reloads(), n - 1, `crash ${n} doesn't reload at once`);
    t.mock.timers.tick(delay - 1);
    assert.strictEqual(rig.reloads(), n - 1, `crash ${n} waits ${delay} ms`);
    t.mock.timers.tick(1);
    assert.strictEqual(rig.reloads(), n, `crash ${n} reloads after ${delay} ms`);
    rig.loaded();
  }
  assert.strictEqual(rig.gaveUp, 0);
});

test("overlay crash loop: past the limit it stops reloading, says so, and lets error cards through", (t) => {
  const rig = crashLoopRig(t);
  for (let i = 0; i < 4; i++) {
    rig.crash();
    t.mock.timers.tick(10_000);
    rig.loaded();
  }
  assert.strictEqual(rig.reloads(), 4);
  rig.crash();
  t.mock.timers.tick(60_000);
  assert.strictEqual(rig.reloads(), 4, "the fifth crash in a minute is not reloaded");
  assert.strictEqual(rig.gaveUp, 1, "the crash-loop hook runs once");
  const status = { status: "error", detail: { message: "a later failure" } };
  rig.windows.sendToOverlay("pipeline:status", status);
  assert.deepStrictEqual(
    rig.calls.find(([name, channel]) => name === "send" && channel === "pipeline:status"),
    ["send", "pipeline:status", status],
    "no error card is held for a reload that won't come"
  );
});

test("overlay crash loop: crashes spread beyond the window start the count again", (t) => {
  const rig = crashLoopRig(t);
  for (let i = 0; i < 6; i++) {
    rig.crash();
    assert.strictEqual(rig.reloads(), i + 1, `crash ${i + 1}, a minute after the last, reloads at once`);
    rig.loaded();
    t.mock.timers.tick(61_000);
  }
  assert.strictEqual(rig.gaveUp, 0);
});

// A renderer that dies mid-reload reports neither did-finish-load nor
// did-fail-load for that reload (checked on Electron 45 by
// scripts/overlay-crash-smoke.js), so its listeners used to stay attached and
// fire on some later load.
test("overlay crash loop: a crash mid-reload lets go of that reload's listeners", (t) => {
  const rig = crashLoopRig(t);
  rig.crash();
  assert.ok(rig.webContentsHandlers["did-finish-load"], "the reload waits for its load");
  rig.crash(); // before that load finished; this one waits 1 s
  assert.strictEqual(
    rig.webContentsHandlers["did-finish-load"],
    undefined,
    "the dead reload's finish listener is gone"
  );
  assert.strictEqual(rig.webContentsHandlers["did-fail-load"], undefined, "and its fail listener");
  t.mock.timers.tick(1000);
  assert.strictEqual(rig.reloads(), 2);
  assert.ok(rig.webContentsHandlers["did-finish-load"], "the new reload waits for its own load");
});

test("overlay crash loop: a new dictation during the wait reloads now", (t) => {
  const rig = crashLoopRig(t);
  rig.crash();
  rig.loaded();
  rig.crash();
  assert.strictEqual(rig.reloads(), 1);
  rig.windows.createOverlay();
  assert.strictEqual(rig.reloads(), 2, "the user asked for the overlay: no point waiting");
  t.mock.timers.tick(60_000);
  assert.strictEqual(rig.reloads(), 2, "the cancelled timer doesn't reload again");
});

test("overlay crash loop: after giving up, a new dictation gets a fresh overlay window", (t) => {
  const rig = crashLoopRig(t);
  for (let i = 0; i < 5; i++) {
    rig.crash();
    t.mock.timers.tick(10_000);
    rig.loaded();
  }
  assert.strictEqual(rig.gaveUp, 1);
  const before = countOf(rig.calls, "construct");
  rig.windows.createOverlay();
  assert.strictEqual(countOf(rig.calls, "construct"), before + 1, "the dead window is replaced");
  assert.ok(names(rig.calls).includes("destroy"), "the dead window is destroyed");
  // The fresh window gets a full budget, and the same hooks.
  rig.crash();
  assert.strictEqual(countOf(rig.calls, "reload"), 5, "its first crash reloads at once");
});

test("a window load cut off by a close is logged, not left as an unhandled rejection", async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    const { windows, warnings } = loadWindows({ loadFails: true });
    windows.createOverlay();
    windows.openSettings();
    windows.openCorrection({ text: "x" });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(unhandled, []);
    assert.ok(warnings.filter((line) => /ERR_ABORTED/.test(line)).length >= 3, warnings.join("\n"));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a drag-end whose settings save fails is logged instead of throwing out of the IPC listener", () => {
  const { windows, ipc, warnings } = loadWindows({
    save: () => {
      throw new Error("EACCES: permission denied");
    },
  });
  windows.createOverlay();
  ipc["overlay:drag-start"]({}, { x: 0, y: 0 });
  ipc["overlay:drag"]({}, { x: 10, y: 10 });
  assert.doesNotThrow(() => ipc["overlay:drag-end"]({}, { cancelled: false }));
  assert.ok(warnings.some((line) => /EACCES/.test(line)));
});

// --- The guarantees that predate the Spaces fix -----------------------------
// These three pin behaviour the per-show re-assertion must leave alone: Linux
// and Windows make no all-Spaces call on show (Windows keeping its topmost-band
// sequence), and the macOS card never takes focus. They fail if the recording
// fake stops seeing real calls, so the Spaces tests below cannot pass vacuously.

test("linux: showOverlay() makes no all-Spaces call; creation still makes exactly one", (t) => {
  onPlatform(t, "linux");
  const { windows, calls } = loadWindows();
  windows.createOverlay();
  const afterCreate = calls.length;
  windows.showOverlay();

  assert.strictEqual(
    countOf(calls.slice(0, afterCreate), "setVisibleOnAllWorkspaces"),
    1,
    "createOverlay() must keep its single all-Spaces call on Linux"
  );
  assert.strictEqual(
    countOf(calls.slice(afterCreate), "setVisibleOnAllWorkspaces"),
    0,
    "showOverlay() must not touch workspace behaviour on Linux"
  );
});

test("win32: showOverlay() makes no all-Spaces call and keeps the topmost-band sequence", (t) => {
  onPlatform(t, "win32");
  const { windows, calls } = loadWindows();
  windows.createOverlay();
  const show = calls.length;
  windows.showOverlay();
  const during = calls.slice(show);

  assert.strictEqual(
    countOf(during, "setVisibleOnAllWorkspaces"),
    0,
    "showOverlay() must not touch workspace behaviour on Windows, where it is a no-op anyway"
  );
  // Leaving the topmost band and re-entering it is what puts the card back on
  // top; moveTop() alone does not. Order matters, so assert the sequence.
  assert.deepStrictEqual(
    during
      .filter(([n]) => n === "setAlwaysOnTop" || n === "moveTop" || n === "showInactive")
      .map(([n, ...args]) => [n, ...args]),
    [["showInactive"], ["setAlwaysOnTop", false], ["setAlwaysOnTop", true, "screen-saver"], ["moveTop"]],
    "the Windows topmost-band refresh must still run, in order, after showInactive()"
  );
});

// A click on a focusable:false window still activated Earheart on macOS, and
// the paste after it landed in Earheart. A non-activating panel takes the click
// without activating the app. macOS only: elsewhere "panel" is not a type
// (Linux reads unknown types as normal; Windows only knows "toolbar").
for (const platform of ["darwin", "linux", "win32"]) {
  test(`${platform}: the overlay and the command card are non-activating panels only on macOS`, (t) => {
    onPlatform(t, platform);
    const { windows, calls } = loadWindows();
    windows.createOverlay();
    windows.openCommand();
    const constructed = calls.filter(([name]) => name === "construct").map(([, options]) => options);
    assert.strictEqual(constructed.length, 2);
    for (const options of constructed) {
      assert.strictEqual(options.type, platform === "darwin" ? "panel" : undefined);
      assert.strictEqual(options.focusable, false);
    }
  });
}

// Runs on darwin, but the constructor options it asserts are unconditional and
// Linux shares its size nudge. Windows has a nudge of its own, tested below.
test("darwin: the card never takes focus", (t) => {
  onPlatform(t, "darwin");
  const { windows, calls } = loadWindows();
  windows.createOverlay();
  const [, options] = calls.find(([name]) => name === "construct");

  assert.strictEqual(options.focusable, false, "the card must never take keyboard focus");
  assert.strictEqual(
    options.acceptFirstMouse,
    true,
    "macOS swallows the first click on an inactive window without this"
  );

  windows.showOverlay();
  assert.strictEqual(countOf(calls, "show"), 0, "the overlay must be shown with showInactive()");
  assert.strictEqual(countOf(calls, "focus"), 0, "the overlay must never be focused");
});

// Transparent frameless windows do not hit-test until their bounds change while
// visible, so the nudge has to follow showInactive(), not precede it.
test("the hit-testing nudge survives, and never pushes a dock past its edge", () => {
  for (const [overlay, by] of [
    [{ x: 710, y: 400 }, 1],
    [{ x: 0, y: 588, edge: "left", along: 0.6 }, -1],
  ]) {
    const { windows, calls } = loadWindows(bareDesktop(overlay));
    const win = windows.createOverlay();
    windows.showOverlay();
    const nudge = calls.slice(indexOf(calls, "showInactive")).filter(([name]) => name === "setBounds");
    assert.deepStrictEqual(
      nudge.map(([, bounds]) => bounds),
      [{ ...win.bounds, height: win.bounds.height + by }, win.bounds]
    );
    windows.destroyOverlay();
  }
});

// --- The macOS Spaces fix ---------------------------------------------------
// createOverlay() asserts the all-Spaces collection behaviour exactly once, at
// launch, on a window that has never been ordered in. These pin the per-show
// re-assertion that replaces that one frozen sample.

test("darwin: every show re-asserts all-Spaces, after setBounds and before the window is ordered in", (t) => {
  const { during } = showOnceOnDarwin(t);

  assert.strictEqual(
    countOf(during, "setVisibleOnAllWorkspaces"),
    1,
    "showOverlay() must re-assert all-Spaces exactly once per show on macOS"
  );
  // Ordering is the assertion, not presence. A window that is not all-Spaces at
  // the moment it is ordered in goes to the Space it remembers, so re-asserting
  // after showInactive() would be a visible jump off the user's Space at best.
  const bounds = indexOf(during, "setBounds");
  const rejoin = indexOf(during, "setVisibleOnAllWorkspaces");
  const shown = indexOf(during, "showInactive");
  assert.ok(bounds >= 0 && rejoin >= 0 && shown >= 0, "all three calls must happen");
  assert.ok(bounds < rejoin, "the re-assert must follow setBounds");
  assert.ok(rejoin < shown, "the re-assert must precede showInactive()");
});

test("darwin: creation stays on the default path that establishes the process type", (t) => {
  onPlatform(t, "darwin");
  const { windows, calls } = loadWindows();
  windows.createOverlay();

  const [, visible, options] = calls.find(([name]) => name === "setVisibleOnAllWorkspaces");
  assert.strictEqual(visible, true);
  // The other half of the two-phase contract, and the half that is silent when it
  // breaks: adding skipTransformProcessType here would skip the transform that
  // rejoinActiveSpace() then relies on having happened, leaving the per-show call
  // resting on a process type nothing ever established. Pin the absence of the key,
  // not just the presence of the call.
  assert.deepStrictEqual(options, { visibleOnFullScreen: true });
});

test("darwin: the re-assert skips the process-type transform", (t) => {
  const { during } = showOnceOnDarwin(t);

  const [, visible, options] = during.find(([name]) => name === "setVisibleOnAllWorkspaces");
  assert.strictEqual(visible, true);
  // Without skipTransformProcessType the default path transforms the process
  // between UIElementApplication and ForegroundApplication, which Electron
  // documents as hiding the window and the Dock for a short time every call —
  // once per dictation. createOverlay() has already done that transform once,
  // which is what makes skipping it here correct.
  assert.deepStrictEqual(options, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
});

test("darwin: a second show re-asserts again rather than caching the first", (t) => {
  const { windows, calls, show } = showOnceOnDarwin(t);
  windows.hideOverlay();
  windows.showOverlay();
  windows.destroyOverlay();

  assert.strictEqual(
    countOf(calls.slice(show), "setVisibleOnAllWorkspaces"),
    2,
    "the state must be re-established per show, not remembered from the first one"
  );
});

test("darwin: a show that supersedes a fade-out still re-asserts", (t) => {
  const { windows, calls } = showOnceOnDarwin(t);
  // A fade-out is in flight; this show cancels it and takes the early branch
  // through showOverlay(). The re-assert must not live in a cold-start path.
  windows.hideOverlay();
  const resume = calls.length;
  windows.showOverlay();
  windows.destroyOverlay();

  assert.strictEqual(
    countOf(calls.slice(resume), "setVisibleOnAllWorkspaces"),
    1,
    "superseding a fade-out is still a show and must re-assert"
  );
});

test("darwin: losing the bit is logged with what re-applying achieved; holding it is silent", (t) => {
  onPlatform(t, "darwin");

  const quiet = loadWindows();
  quiet.windows.createOverlay();
  quiet.windows.showOverlay();
  assert.deepStrictEqual(quiet.warnings, [], "a healthy window must not warn on every dictation");

  const lost = loadWindows();
  const win = lost.windows.createOverlay();
  win.setVisibleOnAllWorkspaces(false); // the bit is cleared after creation
  const show = lost.calls.length;
  lost.windows.showOverlay();

  assert.strictEqual(lost.warnings.length, 1, "losing the bit must be reported once");
  assert.match(lost.warnings[0], /all-Spaces/);
  // The read-back after the set is the only thing that separates "the bit was
  // lost and we put it back" from "the set itself did not take", which is what
  // a bug report needs to decide whether re-asserting is even the right repair.
  assert.match(lost.warnings[0], /now true/);
  // The diagnostic must never become a gate: the repair runs either way.
  assert.strictEqual(countOf(lost.calls.slice(show), "setVisibleOnAllWorkspaces"), 1);
});

test("darwin: a re-apply that does not take is reported as such, not as a repair", (t) => {
  const { calls, warnings, show } = showOnceOnDarwin(t, { refuseRejoin: true });

  // The warn's two outcomes mean different things and route to different repairs:
  // "now true" is the bit having been cleared and put back, "now false" is the set
  // itself not taking — which the escalation treats as a different bug entirely.
  // Without this case only the first half is reachable, so a regression in the
  // second half would ship unnoticed.
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /now false/);
  assert.strictEqual(countOf(calls.slice(show), "setVisibleOnAllWorkspaces"), 1);
});

// --- Replacing the overlay window after sleep/wake (#353) ---------------------
// main/wake.js calls replaceOverlayAfterWake() on powerMonitor resume and
// unlock-screen (test/wake.test.js). The wake itself makes no window call.
// Idle with the card hidden, the stale window is replaced 2 s later, off the
// hotkey path; otherwise 2 s after the card next fades out with the pipeline
// idle, or by the next createOverlay() (a take's start) if that comes first.
// Never off macOS, and never while an update prompt pins the card.

// Anything that would tear down or replace the overlay's renderer.
const TEARDOWN = ["construct", "reload", "destroy", "loadFile", "hide", "show", "showInactive"];
const WAKE_REPLACE_MS = 2000;
const mockTimers = (t) => t.mock.timers.enable({ apis: ["setTimeout"] });

test("darwin: an idle wake replaces the hidden window 2 s later, and logs both windows", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows, calls, infos } = loadWindows();
  const old = windows.createOverlay();
  assert.strictEqual(windows.createOverlay(), old, "no wake: the window is reused");
  const wake = calls.length;
  assert.strictEqual(windows.replaceOverlayAfterWake("resume"), true);
  assert.deepStrictEqual(calls.slice(wake), [], "no window call at the wake itself");
  assert.strictEqual(infos.at(-1), "wake (resume): the overlay window will be replaced");

  t.mock.timers.tick(WAKE_REPLACE_MS - 1);
  assert.strictEqual(old.closed, undefined);
  windows.replaceOverlayAfterWake("unlock-screen"); // restarts the wait
  t.mock.timers.tick(WAKE_REPLACE_MS - 1);
  assert.strictEqual(old.closed, undefined);
  const replace = calls.length;
  t.mock.timers.tick(1);
  assert.strictEqual(old.closed, true, "the stale window is destroyed");
  const during = names(calls.slice(replace));
  assert.ok(during.indexOf("destroy") < during.indexOf("construct"), "destroyed before the new one is built");
  assert.strictEqual(countOf(calls.slice(replace), "construct"), 1, "one replacement for two wake events");
  assert.ok(infos.includes("overlay: replacing the window after unlock-screen"));
  assert.ok(infos.some((line) => line.startsWith("overlay before the unlock-screen replacement: {")));

  // The take reuses the fresh window, and its first show logs the state once.
  const take = calls.length;
  const fresh = windows.createOverlay();
  assert.notStrictEqual(fresh, old);
  assert.deepStrictEqual(
    names(calls.slice(take)).filter((n) => TEARDOWN.includes(n)),
    []
  );
  windows.showOverlay();
  const shown = infos.filter((line) => line.startsWith("overlay shown after the unlock-screen replacement: "));
  assert.strictEqual(shown.length, 1);
  const fact = JSON.parse(shown[0].slice(shown[0].indexOf("{")));
  // primary is the display's bounds, which this fake screen leaves out.
  for (const key of ["requested", "actual", "visible", "allSpaces", "notch"]) assert.ok(key in fact, key);
  assert.deepStrictEqual(fact.requested, fact.actual);
  assert.strictEqual(fact.visible, true);
  fresh.hide();
  windows.showOverlay();
  assert.strictEqual(infos.filter((line) => line.startsWith("overlay shown after")).length, 1);
  windows.destroyOverlay();
});

test("darwin: a wake during a dictation touches no window and the next take gets a fresh one", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows, calls, infos } = loadWindows();
  const old = windows.createOverlay();
  windows.showOverlay(); // the dictation's card
  const wake = calls.length;
  assert.strictEqual(windows.replaceOverlayAfterWake("unlock-screen", { deferOnly: true }), true);
  t.mock.timers.tick(WAKE_REPLACE_MS * 2);
  assert.deepStrictEqual(calls.slice(wake), [], "no window call of any kind while recording");
  assert.match(infos.at(-1), /^wake \(unlock-screen\): a dictation is in progress; .* replaced after it$/);

  old.hide(); // the dictation ended
  const fresh = windows.createOverlay();
  assert.notStrictEqual(fresh, old);
  assert.strictEqual(old.closed, true);
  assert.strictEqual(windows.createOverlay(), fresh, "replaced once");
  windows.destroyOverlay();
});

test("darwin: after a wake mid-dictation, the window is replaced 2 s after the card fades out", (t) => {
  // So the take after it finds the fresh window with the notch already
  // measured, instead of floating until the probe lands.
  onPlatform(t, "darwin");
  mockTimers(t);
  let busy = true;
  const { windows, calls } = loadWindows();
  const old = windows.createOverlay();
  windows.showOverlay(); // the dictation's card
  windows.replaceOverlayAfterWake("resume", { deferOnly: true, isBusy: () => busy });
  busy = false; // the take is done
  windows.hideOverlay();
  const fade = calls.length;
  t.mock.timers.tick(200); // the fade-out
  assert.deepStrictEqual(names(calls.slice(fade)), ["isDestroyed", "isVisible", "hide"], "hidden, not yet replaced");
  t.mock.timers.tick(WAKE_REPLACE_MS - 1);
  assert.strictEqual(old.closed, undefined);
  t.mock.timers.tick(1);
  assert.strictEqual(old.closed, true);
  const fresh = windows.createOverlay();
  assert.notStrictEqual(fresh, old, "the next take gets the fresh window");
  assert.strictEqual(windows.createOverlay(), fresh, "replaced once");
  windows.destroyOverlay();
});

test("darwin: a hidden card with the pipeline still busy is not replaced until it is idle", (t) => {
  // A voice command hides its card, then keeps processing.
  onPlatform(t, "darwin");
  mockTimers(t);
  let busy = true;
  const { windows } = loadWindows();
  const old = windows.createOverlay();
  windows.replaceOverlayAfterWake("resume", { isBusy: () => busy });
  t.mock.timers.tick(WAKE_REPLACE_MS * 3);
  assert.strictEqual(old.closed, undefined, "kept while busy");
  busy = false;
  t.mock.timers.tick(WAKE_REPLACE_MS);
  assert.strictEqual(old.closed, true, "replaced once idle");
  windows.destroyOverlay();
});

test("darwin: a fade-out without a pending wake replaces nothing", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows } = loadWindows();
  const win = windows.createOverlay();
  windows.showOverlay();
  windows.hideOverlay();
  t.mock.timers.tick(WAKE_REPLACE_MS * 2);
  assert.strictEqual(win.closed, undefined);
  assert.strictEqual(windows.createOverlay(), win);
});

test("darwin: an idle wake with the card on screen waits for the next take", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows, calls } = loadWindows();
  const old = windows.createOverlay();
  windows.showOverlay(); // e.g. a failed take's card, the pipeline idle
  windows.replaceOverlayAfterWake("resume");
  const tick = calls.length;
  t.mock.timers.tick(WAKE_REPLACE_MS);
  assert.deepStrictEqual(
    names(calls.slice(tick)).filter((n) => TEARDOWN.includes(n)),
    [],
    "kept while on screen"
  );
  assert.notStrictEqual(windows.createOverlay(), old, "the take's createOverlay replaces it");
  windows.destroyOverlay();
});

test("darwin: a replacement drops the old card's pending fade-out", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows } = loadWindows();
  windows.createOverlay();
  windows.showOverlay();
  windows.hideOverlay(); // fade-out timer running
  windows.replaceOverlayAfterWake("resume", { deferOnly: true });
  const fresh = windows.createOverlay();
  windows.showOverlay();
  t.mock.timers.tick(1000);
  assert.strictEqual(windows.isOverlayVisible(), true, "the old fade-out does not hide the new card");
  windows.destroyOverlay();
  assert.strictEqual(fresh.closed, true);
});

test("darwin: an update prompt pinned on screen keeps its window until it is unpinned", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows } = loadWindows();
  const old = windows.createOverlay();
  windows.showOverlay();
  windows.setOverlayPinned(true);
  windows.replaceOverlayAfterWake("resume");
  t.mock.timers.tick(WAKE_REPLACE_MS);
  assert.strictEqual(windows.createOverlay(), old, "pinned: kept");
  windows.setOverlayPinned(false);
  assert.notStrictEqual(windows.createOverlay(), old, "unpinned: the pending replacement runs");
  windows.destroyOverlay();
});

for (const platform of ["linux", "win32"]) {
  test(`${platform}: a wake changes nothing and the window is kept`, (t) => {
    onPlatform(t, platform);
    mockTimers(t);
    const { windows, calls, infos } = loadWindows();
    const win = windows.createOverlay();
    const wake = calls.length;
    assert.strictEqual(windows.replaceOverlayAfterWake("resume"), false);
    assert.strictEqual(windows.replaceOverlayAfterWake("resume", { deferOnly: true }), false);
    t.mock.timers.tick(WAKE_REPLACE_MS);
    assert.deepStrictEqual(calls.slice(wake), []);
    assert.strictEqual(windows.createOverlay(), win);
    assert.deepStrictEqual(infos, []);
  });
}

test("darwin: a wake before the overlay exists builds the first window normally", (t) => {
  onPlatform(t, "darwin");
  mockTimers(t);
  const { windows, calls, infos } = loadWindows();
  windows.replaceOverlayAfterWake("resume");
  t.mock.timers.tick(WAKE_REPLACE_MS);
  assert.deepStrictEqual(calls, []);
  windows.createOverlay();
  assert.strictEqual(countOf(calls, "construct"), 1);
  assert.strictEqual(countOf(calls, "destroy"), 0);
  assert.ok(!infos.some((line) => line.startsWith("overlay: replacing")));
});

// --- The shared window factory (#193, #217) ----------------------------------
// Every window is built by one factory, so each gets context isolation, the
// sandbox, its own preload role and the navigation guard — none can be added
// later without them.

test("every app window gets its role, isolation and the navigation guard", () => {
  for (const [open, role] of [
    ["createOverlay", "overlay"],
    ["openSettings", "settings"],
    ["openWizard", "wizard"],
  ]) {
    const { windows, calls, webContentsHandlers } = loadWindows();
    windows[open]();
    const [, options] = calls.find(([name]) => name === "construct");
    const prefs = options.webPreferences;
    assert.deepStrictEqual(prefs.additionalArguments, [`--earheart-role=${role}`], role);
    assert.strictEqual(prefs.contextIsolation, true, role);
    assert.strictEqual(prefs.nodeIntegration, false, role);
    assert.strictEqual(prefs.sandbox, true, role);
    assert.match(prefs.preload, /preload\.js$/, role);
    assert.strictEqual(prefs.spellcheck, false, `${role}: no spellchecker, so no dictionary download`);

    const event = { url: "file:///tmp/evil.html", isSameDocument: false, prevented: false };
    event.preventDefault = () => (event.prevented = true);
    webContentsHandlers["will-navigate"](event);
    assert.ok(event.prevented, `${role}: navigation away must be refused`);
    assert.deepStrictEqual(webContentsHandlers.windowOpen({ url: "https://example.com/" }), { action: "deny" }, role);
  }
});

// Every window main creates is registered with the IPC guard under the role
// the preload is given, so its own channels pass the main-side sender check —
// and the roles are exactly the ones the preload knows.
test("every window main creates is registered with the guard under its preload role", () => {
  const { senderRole } = require("../main/ipc-guard");
  const roles = [];
  for (const open of [
    (w) => w.createOverlay(),
    (w) => w.openSettings(),
    (w) => w.openWizard(),
    (w) => w.openCorrection({ id: "e1", text: "words" }),
    (w) => w.createPaletteWindow(),
    (w) => w.openCommand(),
  ]) {
    const { windows, calls } = loadWindows();
    const win = open(windows);
    const constructs = calls.filter(([name]) => name === "construct");
    assert.strictEqual(constructs.length, 1, "one window per opener");
    const [arg] = constructs[0][1].webPreferences.additionalArguments;
    const role = arg.replace("--earheart-role=", "");
    assert.strictEqual(senderRole({ sender: win.webContents }).role, role, `${role} is registered with the guard`);
    if (role === "palette") {
      assert.ok(!calls.some(([name]) => name === "loadFile"), "palette waits for its controller");
      windows.loadPalette(win);
    }
    const loads = calls.filter(([name]) => name === "loadFile");
    assert.deepStrictEqual(
      loads.map(([, file]) => path.basename(file)),
      [`${role}.html`]
    );
    roles.push(role);
  }
  assert.deepStrictEqual(roles.sort(), Object.keys(require("../main/ipc-roles").ROLES).sort());
});

// DevTools in a packaged build would let anyone at the keyboard drive the
// window's bridge (settings:get and the rest); in development they stay.
test("app windows get DevTools in development only", () => {
  for (const isPackaged of [false, true]) {
    const { windows, calls } = loadWindows({ isPackaged });
    windows.createOverlay();
    windows.openSettings();
    windows.openWizard();
    windows.openCorrection({ id: "e1", text: "words" });
    windows.createPaletteWindow();
    windows.openCommand();
    const constructs = calls.filter(([name]) => name === "construct");
    assert.strictEqual(constructs.length, 6);
    for (const [, options] of constructs) {
      assert.strictEqual(options.webPreferences.devTools, !isPackaged, options.webPreferences.additionalArguments[0]);
    }
  }
});

test("the overlay keeps backgroundThrottling off; the forms keep their framed options", () => {
  const { windows, calls } = loadWindows();
  windows.createOverlay();
  windows.openSettings();
  windows.openWizard();
  const [overlay, settingsWin, wizard] = calls.filter(([name]) => name === "construct").map(([, o]) => o);
  assert.strictEqual(overlay.webPreferences.backgroundThrottling, false);
  assert.strictEqual(overlay.backgroundColor, undefined, "the transparent overlay must not get the ink background");
  for (const form of [settingsWin, wizard]) {
    assert.strictEqual(form.autoHideMenuBar, true);
    assert.strictEqual(form.backgroundColor, "#090b0c", "dark palette: the dark ink");
    assert.match(form.icon, /icon\.png$/);
  }
  assert.strictEqual(settingsWin.title, "Earheart");
  assert.strictEqual(wizard.title, "Welcome to Earheart");
});

// The framed windows are created painted in their palette's --ink, so a
// mismatch is a flash of the wrong ink before the stylesheet lands (#348).
test("Settings and the wizard are created in their palette's --ink", () => {
  const palettes = require("../scripts/theme-contrast").readPalettes();
  for (const [scheme, dark] of [
    ["dark", true],
    ["light", false],
  ]) {
    const { windows, calls } = loadWindows({ nativeTheme: { shouldUseDarkColors: dark } });
    windows.openSettings();
    windows.openWizard();
    const forms = calls.filter(([name]) => name === "construct").map(([, options]) => options);
    assert.strictEqual(forms.length, 2);
    for (const form of forms) {
      assert.strictEqual(form.backgroundColor.toLowerCase(), palettes[scheme].get("--ink").toLowerCase(), scheme);
    }
  }
});

test("wizard fits the active step, including zoom and frame, and contracts when details close", () => {
  const { windows, calls, ipc, screen } = loadWindows();
  const win = windows.openWizard();
  const fit = (height) => ipc["wizard:resize"]({ sender: win.webContents }, { height });
  win.setPosition(100, 200);
  win.webContents.getZoomFactor = () => 1.25;
  const initial = win.getBounds();
  ipc["wizard:resize"]({}, { height: 900 });
  assert.deepEqual(win.getBounds(), initial, "ignore a different window");
  fit(640);
  assert.deepEqual(win.getBounds(), { ...initial, height: 836, y: 122 });
  fit(640);
  assert.equal(calls.filter(([op]) => op === "setBounds").length, 1, "stable measurements do not move the frame");
  fit(300);
  assert.deepEqual(win.getBounds(), { ...initial, height: 716, y: 182 });
  win.close();
  assert.equal(screen.listenerCount("display-metrics-changed"), 0);
  windows.openWizard();
  fit(840);
  assert.equal(calls.filter(([op]) => op === "setBounds").length, 2, "ignore stale messages after a reopen");
});

test("wizard uses the current display's work area and keeps the footer on short desktops", () => {
  const displays = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: -1280, y: -40, width: 1280, height: 700 },
  ];
  const { windows, ipc, screen } = loadWindows({ displays });
  const win = windows.openWizard();
  win.setPosition(-1080, 40);
  ipc["wizard:resize"]({ sender: win.webContents }, { height: 5000 });
  assert.deepEqual(win.getBounds(), { x: -1080, y: -28, width: 700, height: 676 });
  displays[1].height = 550;
  screen.emit("display-metrics-changed");
  assert.equal(win.getSize()[1], 526);
  assert.equal(win.getMinimumSize()[1], 526);
  win.setPosition(600, 150);
  win.handlers.moved();
  assert.deepEqual(win.getBounds(), { x: 600, y: 12, width: 700, height: 1056 });
});

test("wizard never fights a user resize, snapped layout, or maximized window", (t) => {
  onPlatform(t, "win32");
  const { windows, ipc, calls } = loadWindows();
  const win = windows.openWizard();
  const fit = () => ipc["wizard:resize"]({ sender: win.webContents }, { height: 910 });
  for (const state of ["isMaximized", "isMinimized", "isFullScreen", "isSnapped"]) {
    win[state] = () => true;
    fit();
    win[state] = () => false;
  }
  assert.ok(!calls.some(([op]) => op === "setBounds"));
  win.handlers.unmaximize();
  assert.equal(win.getSize()[1], 946);
  win.handlers["will-resize"]({}, { ...win.getBounds(), height: 600 });
  win.setSize(730, 600);
  fit();
  assert.deepEqual(win.getSize(), [730, 600]);
});

test("re-opening Settings or the wizard shows the existing window instead of a second one", () => {
  const { windows, calls } = loadWindows();
  const first = windows.openSettings();
  const again = windows.openSettings();
  assert.strictEqual(again, first);
  const wizard = windows.openWizard();
  assert.strictEqual(windows.openWizard(), wizard);
  assert.strictEqual(countOf(calls, "construct"), 2);
  assert.strictEqual(countOf(calls, "show"), 2);
  assert.strictEqual(countOf(calls, "focus"), 2);
});

test("re-opening Settings from the wizard pushes navigation without reloading drafts", () => {
  const { windows, calls } = loadWindows();
  windows.openSettings();
  const loadsBefore = countOf(calls, "loadFile");
  windows.openSettings({ fromWizard: true, section: "stt", model: true });
  assert.strictEqual(countOf(calls, "loadFile"), loadsBefore);
  assert.deepStrictEqual(
    calls.findLast(([name]) => name === "send"),
    ["send", "settings:navigate", { fromWizard: true, section: "stt", model: true }]
  );
});
test("Settings validates initial destination and exposes model targeting", () => {
  const { windows, calls } = loadWindows();
  windows.openSettings({ section: "cleanup", model: true });
  assert.deepStrictEqual(calls.find(([name]) => name === "loadFile")[2], { query: { section: "cleanup", model: "1" } });
});

/* ---------------- overlay placement ---------------- */

// The default spot on a 1920x1080 primary display: bottom-center, 24 px up.
const DEFAULT_SPOT = { x: 710, y: 961 };
const constructedAt = (calls) => {
  const [, options] = calls.find(([name]) => name === "construct");
  return { x: options.x, y: options.y };
};
const lastOf = (calls, name) => calls.filter(([n]) => n === name).at(-1);

// AppKit's two usable rectangles leave a 180 × 32 gap in the middle.
const panel = () => ({ id: 1, internal: true, rotation: 0, bounds: { x: 0, y: 0, width: 1512, height: 982 } });
const measured = { width: 1512, height: 982, left: 666, right: 666, top: 32 };
const laptop = () => ({
  primary: panel(),
  displays: [{ x: 0, y: 32, width: 1512, height: 900 }],
  probe: async () => measured,
});
const measuredDisplay = () => new Promise((resolve) => setImmediate(resolve));

const desktop = () => ({
  primary: { id: 1, scaleFactor: 1.25, bounds: { x: 0, y: 0, width: 1536, height: 864 } },
  displays: [{ x: 0, y: 0, width: 1536, height: 816 }],
  probe: async () => [0, 1020, 1920, 1080, 0x452919, 0x452919, 0x452919],
});

test("win32: dock above the scaled taskbar, grow upward and float for pinned updates", async (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc, screen, preferences } = loadWindows(desktop());
  const win = windows.createOverlay();
  windows.showOverlay(); // No wait for PowerShell on the hotkey path.
  assert.strictEqual(win.bounds.width, 500);
  await measuredDisplay();
  const compact = { x: 555, y: 766, width: 426, height: 50 };
  assert.deepStrictEqual(win.bounds, compact);
  assert.deepStrictEqual(lastOf(calls, "send")[2].taskbar, {
    color: "rgb(25 41 69)",
    dark: true,
    muted: true,
    edge: "bottom",
  });
  ipc["overlay:resize"]({}, { height: 138.9 });
  assert.deepStrictEqual(win.bounds, { ...compact, y: 677, height: 139 });
  ipc["overlay:resize"]({}, { height: 4 });
  assert.deepStrictEqual(win.bounds, compact);
  windows.setOverlayPinned(true);
  assert.strictEqual(win.bounds.width, 500);
  assert.strictEqual(lastOf(calls, "send")[2].taskbar, undefined);
  windows.setOverlayPinned(false);
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, compact);
  // Resize handles would sit on the card, and shrink the drag surface.
  assert.strictEqual(lastOf(calls, "construct")[1].resizable, false);
  windows.destroyOverlay();
  assert.strictEqual(screen.listenerCount("display-metrics-changed"), 0);
  assert.strictEqual(preferences.listenerCount("accent-color-changed"), 0);
});

test("win32: drag away, restore the saved spot, then re-dock after the cue resizes a live take", async (t) => {
  onPlatform(t, "win32");
  const { windows, ipc, saved } = loadWindows(desktop());
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  ipc["overlay:drag-start"]({}, { x: 768, y: 790 });
  ipc["overlay:drag"]({}, { x: 768, y: 780 });
  assert.strictEqual(win.bounds.width, 426, "stay docked through a nudge");
  ipc["overlay:drag"]({}, { x: 568, y: 590 });
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.deepStrictEqual(saved, [{ overlay: { x: 318, y: 521 } }]);
  const next = loadWindows({ ...desktop(), stored: saved[0] });
  const bar = next.windows.createOverlay();
  await measuredDisplay();
  next.windows.showOverlay();
  assert.deepStrictEqual(bar.bounds, { x: 318, y: 521, width: 500, height: 95 });
  const send = (channel, payload) => next.ipc[`overlay:${channel}`]({}, payload);
  const layout = () => lastOf(next.calls, "send")[2];
  send("resize", { height: 160 });
  send("drag-start", { x: 568, y: 590 });
  send("drag", { x: 768, y: 790 });
  assert.strictEqual(layout().edgeHint, "taskbar");
  send("resize", { height: 195 });
  send("drag-end", { cancelled: true });
  assert.strictEqual(layout().edgeHint, undefined);
  assert.strictEqual(bar.bounds.width, 500);
  send("drag-start", { x: 768, y: 790 });
  send("drag", { x: 768, y: 780 });
  send("resize", { height: 156 });
  send("drag-end", { cancelled: false });
  assert.deepStrictEqual(bar.bounds, { x: 555, y: 766, width: 426, height: 50 });
  assert.deepStrictEqual(next.saved.at(-1), { overlay: { x: 518, y: 711, edge: "bottom", along: 0.5, display: 1 } });
});

test("win32: reflow between press and first movement keeps the taskbar drop zone fixed", async (t) => {
  onPlatform(t, "win32");
  const { windows, ipc, saved } = loadWindows(desktop());
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  ipc["overlay:resize"]({}, { height: 139 });
  ipc["overlay:drag-start"]({}, { x: 768, y: 790 });
  ipc["overlay:resize"]({}, { height: 50 });
  ipc["overlay:drag"]({}, { x: 768, y: 780 });
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.strictEqual(win.bounds.width, 426, "a small nudge must not undock when the transcript shrinks");
  assert.deepStrictEqual(saved, []);
  ipc["overlay:drag-start"]({}, { x: 768, y: 790 });
  ipc["overlay:resize"]({}, { height: 139 });
  ipc["overlay:drag"]({}, { x: 768, y: 760 });
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.deepStrictEqual(saved, [{ overlay: { x: 518, y: 691 } }], "the bottom should follow the 30px pull");
});

test("win32: discard stale taskbar coordinates immediately when the primary display shrinks", async (t) => {
  onPlatform(t, "win32");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const options = desktop();
  const { windows, screen } = loadWindows(options);
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  assert.strictEqual(win.bounds.y, 766);
  Object.assign(options.primary.bounds, { width: 1024, height: 600 });
  Object.assign(options.displays[0], { width: 1024, height: 552 });
  screen.emit("display-metrics-changed");
  assert.ok(win.bounds.y + win.bounds.height <= 552, "keep a visible take on screen during detection");
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, { x: 262, y: 433, width: 500, height: 95 });
  windows.destroyOverlay();
});

test("win32: slow taskbar checks coalesce changes and never repaint from stale samples", async (t) => {
  onPlatform(t, "win32");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = [];
  const { windows, calls, ipc, preferences, screen, displays } = loadWindows({
    ...desktop(),
    probe: (signal) => new Promise((resolve) => pending.push({ resolve, signal })),
  });
  const win = windows.createOverlay();
  windows.showOverlay();
  for (let i = 0; i < 10; i++) {
    preferences.emit("accent-color-changed");
    preferences.emit("color-changed");
    t.mock.timers.tick(350);
  }
  assert.strictEqual(pending.length, 1, "no overlapping probes even after each debounce expires");
  pending[0].resolve(await desktop().probe());
  await measuredDisplay();
  assert.strictEqual(win.bounds.width, 500, "ignore the old colour while waiting for the latest");
  assert.strictEqual(pending.length, 2, "one trailing probe for all ten changes");
  pending[1].resolve([0, 1020, 1920, 1080, 0xf9ebe2, 0xf9ebe2, 0xf9ebe2]);
  await measuredDisplay();
  assert.strictEqual(lastOf(calls, "send")[2].taskbar.dark, false);
  assert.strictEqual(win.bounds.width, 426);
  ipc["overlay:resize"]({}, { height: 136 });
  win.handlers[0x001a](Buffer.from([0x14, 0, 0, 0]));
  t.mock.timers.tick(300);
  pending[2].resolve(await desktop().probe());
  await measuredDisplay();
  assert.strictEqual(lastOf(calls, "send")[2].taskbar.dark, true);
  assert.strictEqual(win.bounds.height, 136);
  displays[0].height = 863;
  screen.emit("display-metrics-changed");
  t.mock.timers.tick(300);
  assert.strictEqual(win.bounds.width, 500, "auto-hide switches back to floating");
  displays[0].height = 816;
  screen.emit("display-metrics-changed");
  t.mock.timers.tick(300);
  preferences.emit("color-changed");
  t.mock.timers.tick(300);
  windows.destroyOverlay();
  const count = calls.length;
  assert.ok(pending[3].signal.aborted, "stop the running check on teardown");
  pending[3].resolve(await desktop().probe());
  await measuredDisplay();
  assert.strictEqual(pending.length, 4, "teardown drops the queued refresh");
  assert.strictEqual(calls.length, count);
});

test("win32: a failed taskbar check respects a newer debounce and releases the next check", async (t) => {
  onPlatform(t, "win32");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = [];
  const { windows, preferences } = loadWindows({
    ...desktop(),
    probe: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });
  const win = windows.createOverlay();
  windows.showOverlay();
  preferences.emit("color-changed");
  t.mock.timers.tick(300);
  preferences.emit("color-changed");
  pending[0].reject(new Error("timeout"));
  await measuredDisplay();
  t.mock.timers.tick(299);
  assert.strictEqual(pending.length, 1, "the newer debounce still owns the refresh");
  t.mock.timers.tick(1);
  assert.strictEqual(pending.length, 2);
  pending[1].resolve(await desktop().probe());
  await measuredDisplay();
  assert.strictEqual(win.bounds.width, 426);
  windows.destroyOverlay();
});

test("win32: an auto-hidden, non-bottom, stale or unavailable taskbar leaves dictation floating", async (t) => {
  onPlatform(t, "win32");
  for (const options of [
    { displays: [{ x: 0, y: 0, width: 1536, height: 863 }] },
    { displays: [{ x: 0, y: 48, width: 1536, height: 816 }] },
    { probe: async () => [0, 1020, 1910, 1080] },
    { probe: async () => [] },
    {
      probe: async () => {
        throw new Error("blocked");
      },
    },
  ]) {
    const { windows, calls } = loadWindows({ ...desktop(), ...options });
    const win = windows.createOverlay();
    await measuredDisplay();
    windows.showOverlay();
    assert.strictEqual(win.bounds.width, 500);
    assert.strictEqual(lastOf(calls, "send")[2].taskbar, undefined);
  }
});

// Windows with a taskbar that hides itself: nothing reserves space, so the
// work area is the whole screen and there is no taskbar to report.
const bareDesktop = (overlay = {}) => ({
  primary: { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  displays: [{ x: 0, y: 0, width: 1920, height: 1080 }],
  probe: async () => assert.fail("a hidden taskbar has no colour to measure"),
  stored: { overlay },
});
// Press at one point of the screen, move to another, and let go.
const press = (ipc, x, y) => ipc["overlay:drag-start"]({}, { x, y });
const moveTo = (ipc, x, y) => ipc["overlay:drag"]({}, { x, y });
const release = (ipc, cancelled = false) => ipc["overlay:drag-end"]({}, { cancelled });
const drag = (ipc, from, to, cancelled) => {
  press(ipc, ...from);
  moveTo(ipc, ...to);
  release(ipc, cancelled);
};
const resize = (ipc, height) => ipc["overlay:resize"]({}, { height });

for (const platform of ["win32", "darwin", "linux"])
  test(`${platform}: on a bare screen, a drop docks at every edge and comes back after a restart`, async (t) => {
    onPlatform(t, platform);
    // The pointer goes on to the edge while the window stops at the screen. The
    // last two pixels stay clear, so a hidden taskbar or panel can still be
    // opened. macOS doesn't need them.
    const gap = platform === "darwin" ? 0 : 2;
    for (const [edge, pointer, docked, grown] of [
      ["bottom", [560, 1079], { x: 347, y: 1030 - gap, width: 426, height: 50 }, { y: 941 - gap, height: 139 }],
      ["top", [560, 0], { x: 347, y: gap, width: 426, height: 50 }, { y: gap, height: 139 }],
      ["left", [100, 647], { x: gap, y: 625, width: 406, height: 70 }, { y: 536, height: 159 }],
      ["right", [1900, 647], { x: 1514 - gap, y: 625, width: 406, height: 70 }, { y: 536, height: 159 }],
    ]) {
      const { windows, calls, ipc, saved } = loadWindows(bareDesktop({ x: 710, y: 400 }));
      const win = windows.createOverlay();
      await measuredDisplay();
      windows.showOverlay();
      assert.deepStrictEqual(win.bounds, { x: 710, y: 400, width: 500, height: 95 }, "a saved spot floats");
      press(ipc, 960, 447);
      moveTo(ipc, ...pointer);
      assert.strictEqual(lastOf(calls, "send")[2].edgeHint, edge);
      assert.strictEqual(win.bounds.width, 500, "float until it is released");
      release(ipc);
      assert.deepStrictEqual(win.bounds, docked, edge);
      assert.deepStrictEqual(lastOf(calls, "send")[2], {
        notchHeight: 0,
        notchHint: null,
        taskbar: { color: "#090b0c", dark: true, muted: true, edge },
      });
      assert.strictEqual(saved.at(-1).overlay.edge, edge);
      resize(ipc, grown.height);
      assert.deepStrictEqual(win.bounds, { ...docked, ...grown }, `${edge}: the keys stay where they were`);
      resize(ipc, 1);
      assert.deepStrictEqual(win.bounds, docked);
      windows.destroyOverlay();

      const next = loadWindows(bareDesktop(saved.at(-1).overlay));
      const bar = next.windows.createOverlay();
      next.windows.showOverlay(); // No taskbar check to wait for.
      assert.deepStrictEqual(bar.bounds, docked, `${edge} after a restart`);
      next.windows.destroyOverlay();
    }
  });

test("win32: a docked card slides along its edge, then floats when pulled away", async (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc, saved } = loadWindows(bareDesktop({ x: 0, y: 588, edge: "left", along: 0.6 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  const at = (y, height = 70) => ({ x: 2, y, width: 406, height });
  assert.deepStrictEqual(win.bounds, at(613));
  drag(ipc, [200, 650], [203, 653]);
  drag(ipc, [200, 650], [212, 650]);
  assert.deepStrictEqual(saved, [], "a nudge changes nothing");
  drag(ipc, [200, 650], [210, 550]);
  assert.deepStrictEqual(win.bounds, at(505), "settle in the middle of the edge");
  assert.strictEqual(saved.at(-1).overlay.along, 0.5);
  drag(ipc, [200, 540], [200, 740]);
  assert.deepStrictEqual(win.bounds, at(705));
  assert.deepStrictEqual(saved.at(-1), { overlay: { x: 2, y: 680, edge: "left", along: 740 / 1080, display: 1 } });
  drag(ipc, [200, 740], [200, 0]);
  assert.deepStrictEqual(win.bounds, at(132), "leave room for the words above the keys");
  resize(ipc, 184);
  assert.deepStrictEqual(win.bounds, at(18, 184));
  resize(ipc, 70);
  drag(ipc, [200, 160], [500, 460], true);
  assert.strictEqual(win.bounds.width, 500);
  assert.strictEqual(lastOf(calls, "send")[2].taskbar, undefined);
  assert.strictEqual(saved.at(-1).overlay.edge, undefined);
  drag(ipc, [500, 460], [0, 460], true);
  assert.strictEqual(win.bounds.width, 500, "a cancelled drag never docks");
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, undefined);
});

test("win32: only the pointer picks the edge, never the words growing under it", async (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc } = loadWindows(bareDesktop({ x: 700, y: 400 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  const hint = () => lastOf(calls, "send")[2].edgeHint;
  for (const [edge, x, y] of [
    ["bottom", 950, 1079],
    ["top", 950, 10],
    ["left", 200, 540],
    ["right", 1700, 540],
  ]) {
    const { x: left, y: top } = win.bounds;
    press(ipc, left + 200, top + 40);
    moveTo(ipc, 960, 540);
    assert.strictEqual(hint(), undefined);
    for (const height of [127, 1032, 95, 160]) {
      resize(ipc, height);
      assert.ok(win.bounds.y >= 0 && win.bounds.y + win.bounds.height <= 1080);
    }
    moveTo(ipc, 960, 600);
    assert.strictEqual(hint(), undefined, "a tall card touching the top is not a drop there");
    moveTo(ipc, x, y);
    for (const height of [127, 160, 128, 1032, 95]) resize(ipc, height);
    assert.strictEqual(hint(), edge);
    release(ipc);
    assert.strictEqual(lastOf(calls, "send")[2].taskbar.edge, edge);
  }
});

test("win32: in a corner the edge the pointer pushes against wins", async (t) => {
  onPlatform(t, "win32");
  for (const [edge, x, y] of [
    ["left", 30, 100],
    ["top", 240, 0],
    ["right", 1900, 990],
    ["bottom", 1680, 1079],
  ]) {
    const { windows, calls, ipc } = loadWindows(bareDesktop({ x: 710, y: 400 }));
    windows.createOverlay();
    windows.showOverlay();
    drag(ipc, [960, 447], [x, y]);
    assert.strictEqual(lastOf(calls, "send")[2].taskbar?.edge, edge);
    windows.destroyOverlay();
  }
});

test("win32: a drag never grows the window, though Windows reads it back larger at 125%", async (t) => {
  onPlatform(t, "win32");
  const { windows, ipc } = loadWindows(bareDesktop({ x: 700, y: 400 }));
  const win = windows.createOverlay();
  win.getSize = () => [win.bounds.width + 2, win.bounds.height + 2];
  windows.showOverlay();
  press(ipc, 900, 440);
  for (let x = 900; x < 1200; x += 5) moveTo(ipc, x, 440);
  assert.deepStrictEqual([win.bounds.width, win.bounds.height], [500, 95]);
  moveTo(ipc, 1900, 440);
  release(ipc);
  windows.showOverlay();
  assert.deepStrictEqual([win.bounds.width, win.bounds.height], [406, 70]);
});

test("win32: a docked take follows the taskbar as it hides and returns, and floats in high contrast", async (t) => {
  onPlatform(t, "win32");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const nativeTheme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
    shouldUseDarkColorsForSystemIntegratedUI: true,
  });
  const { windows, calls, displays, screen } = loadWindows({
    ...desktop(),
    nativeTheme,
    stored: { overlay: { x: 100, y: 721, edge: "bottom", along: 350 / 1536 } },
  });
  const win = windows.createOverlay();
  windows.showOverlay();
  const tint = () => lastOf(calls, "send")[2].taskbar;
  const docked = { x: 137, y: 766, width: 426, height: 50 };
  assert.deepStrictEqual(win.bounds, docked);
  assert.deepStrictEqual(tint(), { color: null, dark: true, muted: true, edge: "bottom" }, "before it is measured");
  await measuredDisplay();
  assert.strictEqual(tint().color, "rgb(25 41 69)");
  displays[0].height = 864;
  screen.emit("display-metrics-changed");
  assert.deepStrictEqual(win.bounds, { ...docked, y: 811 }, "at once, down to the bare edge");
  assert.deepStrictEqual(tint(), { color: "#ffffff", dark: false, muted: true, edge: "bottom" });
  nativeTheme.shouldUseHighContrastColors = true;
  nativeTheme.emit("updated");
  assert.strictEqual(win.bounds.width, 500);
  assert.strictEqual(tint(), undefined);
  nativeTheme.shouldUseHighContrastColors = false;
  nativeTheme.emit("updated");
  t.mock.timers.tick(300);
  assert.deepStrictEqual(win.bounds, { ...docked, y: 811 });
  displays[0].height = 816;
  screen.emit("display-metrics-changed");
  t.mock.timers.tick(300);
  await measuredDisplay();
  assert.deepStrictEqual(win.bounds, docked);
  assert.strictEqual(tint().color, "rgb(25 41 69)");
  windows.destroyOverlay();
});

test("win32: a dock keeps its edge through a resolution change and on the display that is left", async (t) => {
  onPlatform(t, "win32");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const options = bareDesktop({ x: 3340, y: 300, edge: "right", along: 0.35 });
  options.displays.push({ x: 1920, y: 0, width: 1920, height: 1040 });
  const { windows, displays, screen } = loadWindows(options);
  const win = windows.createOverlay();
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, { x: 3432, y: 329, width: 406, height: 70 });
  displays[1] = { x: 1920, y: 0, width: 1280, height: 720 };
  screen.emit("display-metrics-changed");
  assert.deepStrictEqual(win.bounds, { x: 2792, y: 217, width: 406, height: 70 }, "without waiting for the taskbar");
  displays.pop();
  screen.emit("display-removed");
  assert.deepStrictEqual(win.bounds, { x: 1512, y: 343, width: 406, height: 70 });
  windows.destroyOverlay();
  for (const event of ["display-added", "display-removed", "display-metrics-changed"]) {
    assert.strictEqual(screen.listenerCount(event), 0);
  }
});

test("win32: the display under the pointer owns the drop", async (t) => {
  onPlatform(t, "win32");
  const options = bareDesktop({ x: 710, y: 400 });
  options.displays.push({ x: 1920, y: 0, width: 1920, height: 1080 });
  const { windows, calls, ipc } = loadWindows(options);
  const win = windows.createOverlay();
  windows.showOverlay();
  press(ipc, 960, 447);
  moveTo(ipc, 1900, 447);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "right");
  moveTo(ipc, 1950, 447);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "left");
  assert.strictEqual(win.bounds.x, 1920, "the card is on the screen the pointer is on");
  release(ipc);
  assert.deepStrictEqual(win.bounds, { x: 1922, y: 505 - 80, width: 406, height: 70 });
  drag(ipc, [2000, 460], [1990, 460]);
  assert.strictEqual(win.bounds.x, 1922, "a nudge does not hop to the next display");
  drag(ipc, [2000, 460], [2600, 460]);
  assert.strictEqual(win.bounds.width, 500);
});

test("win32: moving an update prompt or a high-contrast bar keeps the saved dock", async (t) => {
  onPlatform(t, "win32");
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
  const dock = { edge: "right", along: 0.25, display: 1 };
  const { windows, calls, ipc, saved } = loadWindows({ ...bareDesktop({ x: 1420, y: 200, ...dock }), nativeTheme });
  const win = windows.createOverlay();
  windows.showOverlay();
  const docked = win.bounds;
  windows.setOverlayPinned(true);
  assert.deepStrictEqual(win.bounds, { x: 1420, y: 200, width: 500, height: 95 });
  drag(ipc, [1600, 240], [1600, 1079]);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, undefined, "a prompt never docks");
  assert.deepStrictEqual(saved.at(-1), { overlay: { x: 1420, y: 985, ...dock } });
  windows.setOverlayPinned(false);
  nativeTheme.shouldUseHighContrastColors = true;
  windows.showOverlay();
  drag(ipc, [1600, 1000], [1500, 900]);
  assert.deepStrictEqual(saved.at(-1), { overlay: { x: 1320, y: 885, ...dock } });
  nativeTheme.shouldUseHighContrastColors = false;
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, docked);
});

test("win32: a drag cut short by the card hiding or a crash leaves the dock where it was", async (t) => {
  onPlatform(t, "win32");
  for (const interrupt of ["hide", "crash"]) {
    const { windows, ipc, saved, webContentsHandlers } = loadWindows(
      bareDesktop({ x: 0, y: 588, edge: "left", along: 0.6 })
    );
    const win = windows.createOverlay();
    windows.showOverlay();
    const docked = win.bounds;
    press(ipc, 200, 650);
    moveTo(ipc, 900, 300);
    assert.strictEqual(win.bounds.width, 500);
    if (interrupt === "hide") windows.hideOverlay();
    else webContentsHandlers["render-process-gone"]();
    moveTo(ipc, 950, 350);
    release(ipc);
    windows.showOverlay();
    assert.deepStrictEqual(win.bounds, docked, interrupt);
    assert.deepStrictEqual(saved, []);
    windows.destroyOverlay();
  }
});

test("win32: an update prompt leaves a bar pulled off its dock in the user's hand", (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc, saved } = loadWindows(bareDesktop({ x: 0, y: 588, edge: "left", along: 0.6 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  press(ipc, 200, 650);
  moveTo(ipc, 900, 300);
  const held = win.bounds;
  windows.setOverlayPinned(true);
  assert.deepStrictEqual(win.bounds, held);
  moveTo(ipc, 950, 350);
  assert.deepStrictEqual(win.bounds, { ...held, x: held.x + 50, y: held.y + 50 });
  // Over an edge as the prompt arrives: the cue goes, and the drop floats.
  windows.setOverlayPinned(false);
  moveTo(ipc, 950, 1079);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "bottom");
  windows.setOverlayPinned(true);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, undefined);
  moveTo(ipc, 950, 350);
  release(ipc);
  windows.setOverlayPinned(false);
  windows.showOverlay();
  assert.deepStrictEqual(saved, [{ overlay: { x: win.bounds.x, y: win.bounds.y } }]);
  assert.strictEqual(win.bounds.x, held.x + 50);
  windows.destroyOverlay();
});

test("win32: a tall dock held by its words stays put when nudged, and slides with the pointer", (t) => {
  onPlatform(t, "win32");
  for (const [edge, height] of [
    ["bottom", 164],
    ["top", 164],
    ["left", 160],
    ["right", 160],
  ]) {
    const { windows, calls, ipc, saved } = loadWindows(bareDesktop({ x: 0, y: 700, edge, along: 0.7 }));
    const win = windows.createOverlay();
    windows.showOverlay();
    resize(ipc, height);
    const docked = win.bounds;
    const side = edge === "left" || edge === "right";
    for (const from of [15, 80, height - 15]) {
      const x = docked.x + 200;
      const y = docked.y + from;
      drag(ipc, [x, y], side ? [x + 7, y] : [x, y + 7]);
      assert.deepStrictEqual(win.bounds, docked, `${edge}, held ${from} px down`);
      assert.deepStrictEqual(saved, []);
      // Along its edge it moves exactly as far as the pointer, then back.
      const [dx, dy] = side ? [0, 40] : [40, 0];
      press(ipc, x, y);
      moveTo(ipc, x + dx, y + dy);
      assert.deepStrictEqual(win.bounds, { ...docked, x: docked.x + dx, y: docked.y + dy });
      moveTo(ipc, x, y);
      release(ipc, true);
      assert.deepStrictEqual(win.bounds, docked);
      saved.length = 0;
    }
    assert.strictEqual(lastOf(calls, "send")[2]?.edgeHint, undefined);
    windows.destroyOverlay();
  }
});

test("win32: a bar grown by live words follows the pointer and docks", (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc } = loadWindows(bareDesktop({ x: 710, y: 780 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  resize(ipc, 600);
  press(ipc, 960, 295); // 20 px below its top
  moveTo(ipc, 960, 375);
  assert.deepStrictEqual(win.bounds, { x: 710, y: 355, width: 500, height: 600 });
  moveTo(ipc, 960, 0);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "top");
  release(ipc);
  resize(ipc, 139);
  drag(ipc, [960, 25], [960, 425]);
  assert.deepStrictEqual(win.bounds, { x: 710, y: 358, width: 500, height: 139 });
  windows.destroyOverlay();
});

test("win32: an update prompt stays on screen when its display goes away", (t) => {
  onPlatform(t, "win32");
  const { windows, ipc, displays, screen } = loadWindows({
    ...bareDesktop({ x: 2500, y: 500 }),
    displays: [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 1920, height: 1080 },
    ],
  });
  const win = windows.createOverlay();
  windows.showOverlay();
  windows.setOverlayPinned(true);
  resize(ipc, 200);
  assert.strictEqual(win.bounds.x, 2500);
  displays.pop();
  screen.emit("display-removed");
  resize(ipc, 180);
  assert.deepStrictEqual(win.bounds, { x: 1420, y: 415, width: 500, height: 180 });
  windows.destroyOverlay();
});

test("win32: a taskbar that appears during a drag changes the cue and moves the bar in hand clear of it", (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc, displays, screen } = loadWindows(bareDesktop({ x: 710, y: 400 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  press(ipc, 960, 447);
  moveTo(ipc, 960, 1079);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "bottom");
  displays[0].height = 1032;
  screen.emit("display-metrics-changed");
  assert.deepStrictEqual(win.bounds, { x: 710, y: 937, width: 500, height: 95 }, "float until it is released");
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "taskbar");
  windows.destroyOverlay();
});

test("a display unplugged during a drag can't take the bar in hand with it", (t) => {
  onPlatform(t, "linux");
  const options = bareDesktop({ x: 710, y: 400 });
  options.displays.push({ id: 2, x: 0, y: 1080, width: 1920, height: 1080 });
  const { windows, ipc, displays, screen, saved } = loadWindows(options);
  const win = windows.createOverlay();
  windows.showOverlay();
  press(ipc, 960, 447);
  moveTo(ipc, 960, 1600);
  assert.strictEqual(win.bounds.y, 1553);
  displays.pop();
  screen.emit("display-removed");
  assert.strictEqual(win.bounds.y, 985);
  release(ipc);
  assert.strictEqual(win.bounds.x, 747, "dock where the cue said");
  assert.strictEqual(saved.at(-1).overlay.edge, "bottom");
});

test("win32: a dock stays on its display when that one shrinks under the saved position", (t) => {
  onPlatform(t, "win32");
  const setup = {
    ...bareDesktop({ x: 710, y: 400 }),
    primary: undefined,
    displays: [
      { id: 1, x: 0, y: 0, width: 1920, height: 1080 },
      { id: 2, x: 0, y: 1080, width: 1920, height: 1080 },
    ],
  };
  const { windows, ipc, saved, displays, screen } = loadWindows(setup);
  const win = windows.createOverlay();
  windows.showOverlay();
  drag(ipc, [960, 447], [960, 1079]);
  assert.deepStrictEqual(win.bounds, { x: 747, y: 1028, width: 426, height: 50 });
  // From 100% to 125%: the display below now starts above the saved position.
  Object.assign(displays[0], { width: 1536, height: 864 });
  Object.assign(displays[1], { y: 864 });
  screen.emit("display-metrics-changed");
  const docked = { x: 555, y: 812, width: 426, height: 50 };
  assert.deepStrictEqual(win.bounds, docked);
  windows.destroyOverlay();
  const again = loadWindows({ ...setup, displays, stored: saved.at(-1) });
  const restarted = again.windows.createOverlay();
  again.windows.showOverlay();
  assert.deepStrictEqual(restarted.bounds, docked);
  again.windows.destroyOverlay();
});

test("win32: a top dock pulled loose by its words stays under the pointer", (t) => {
  onPlatform(t, "win32");
  const { windows, ipc } = loadWindows(bareDesktop({ x: 710, y: 0, edge: "top", along: 0.5 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  resize(ipc, 139);
  for (const from of [10, 60, 95, 112, 135]) {
    press(ipc, 960, from);
    moveTo(ipc, 960, 540);
    const { y, height } = win.bounds;
    assert.ok(540 >= y + 12 && 540 <= y + height - 12, `held at ${from}: ${y} to ${y + height}`);
    moveTo(ipc, 960, 0);
    release(ipc);
    assert.strictEqual(win.bounds.y, 2);
    resize(ipc, 139);
  }
  windows.destroyOverlay();
});

test("win32: a bar that crosses to a display with another scale is sized twice", (t) => {
  onPlatform(t, "win32");
  const { windows, calls, ipc } = loadWindows({
    ...bareDesktop({ x: 1300, y: 500 }),
    displays: [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 1920, height: 1080, scaleFactor: 1.5 },
    ],
  });
  windows.createOverlay();
  windows.showOverlay();
  press(ipc, 1500, 550);
  const moved = (x) => {
    const before = calls.length;
    moveTo(ipc, x, 550);
    return calls.slice(before).filter(([name]) => name === "setBounds");
  };
  assert.strictEqual(moved(1600).length, 1);
  // Windows resizes the window after the first one.
  const [first, second] = moved(2300);
  assert.deepStrictEqual(second, first);
  assert.strictEqual(moved(2310).length, 1);
  windows.destroyOverlay();
});

test("win32: a dock saved on a display that is gone starts at the same edge of another", (t) => {
  onPlatform(t, "win32");
  const { windows } = loadWindows(bareDesktop({ x: 2500, y: 500, edge: "left", along: 0.4 }));
  const win = windows.createOverlay();
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, { x: 2, y: 397, width: 406, height: 70 });
  windows.destroyOverlay();
});

test("linux: on Wayland the card always floats, wherever it was saved or dropped", (t) => {
  onPlatform(t, "linux");
  process.env.XDG_SESSION_TYPE = "wayland";
  t.after(() => delete process.env.XDG_SESSION_TYPE);
  const { windows, calls, ipc } = loadWindows({ stored: { overlay: { x: 0, y: 600, edge: "left", along: 0.6 } } });
  const win = windows.createOverlay();
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, { x: 0, y: 600, width: 500, height: 95 });
  drag(ipc, [200, 640], [200, 0]);
  assert.deepStrictEqual(win.bounds, { x: 0, y: 0, width: 500, height: 95 });
  assert.deepStrictEqual(lastOf(calls, "send")[2], { notchHeight: 0, notchHint: null });
});

// The menu bar and the Dock reserve space like a taskbar, but have no colour to
// match, and the cue must not call them one.
test("darwin: beside the notch the bar docks below the menu bar, and slides on to the notch", async (t) => {
  onPlatform(t, "darwin");
  const { windows, calls, ipc, saved } = loadWindows({ ...laptop(), stored: { overlay: { x: 106, y: 400 } } });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  drag(ipc, [356, 440], [400, 10]);
  const beside = { x: 187, y: 32, width: 426, height: 50 };
  assert.deepStrictEqual(win.bounds, beside);
  assert.deepStrictEqual(lastOf(calls, "send")[2], {
    notchHeight: 0,
    notchHint: "drag",
    taskbar: { color: "#090b0c", dark: true, muted: true, edge: "top" },
  });
  assert.strictEqual(saved.at(-1).overlay.edge, "top");
  resize(ipc, 139);
  assert.deepStrictEqual(win.bounds, { ...beside, height: 139 });
  resize(ipc, 50);
  press(ipc, 400, 50);
  moveTo(ipc, 500, 50);
  assert.deepStrictEqual(win.bounds, { ...beside, x: 287 });
  moveTo(ipc, 756, 50);
  assert.strictEqual(lastOf(calls, "send")[2].notchHint, "release");
  moveTo(ipc, 1000, 50);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "top");
  moveTo(ipc, 756, 50);
  release(ipc);
  assert.deepStrictEqual(win.bounds, { x: 562, y: 0, width: 388, height: 80 });
  assert.deepStrictEqual(saved.at(-1), { overlay: { notchDockedOnce: true } });
});

test("darwin: only the display with the camera has the notch as a target", async (t) => {
  onPlatform(t, "darwin");
  const options = laptop();
  options.displays.push({ id: 2, x: 0, y: -900, width: 1512, height: 900 });
  const { windows, calls, ipc } = loadWindows({ ...options, stored: { overlay: { x: 506, y: 400 } } });
  windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  press(ipc, 756, 440);
  moveTo(ipc, 756, -500);
  assert.strictEqual(lastOf(calls, "send")[2].notchHint, "drag");
  moveTo(ipc, 756, 40);
  assert.strictEqual(lastOf(calls, "send")[2].notchHint, "release");
});

test("darwin: with the menu bar hidden, a top dock still clears the camera", async (t) => {
  onPlatform(t, "darwin");
  const options = laptop();
  options.displays[0] = { x: 0, y: 0, width: 1512, height: 982 };
  const { windows, calls, ipc } = loadWindows({ ...options, stored: { overlay: { x: 106, y: 400 } } });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  drag(ipc, [356, 440], [600, 0]); // close enough for the bar to reach behind the camera
  const docked = { x: 387, y: 32, width: 426, height: 50 };
  assert.deepStrictEqual(win.bounds, docked);
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, docked);
  drag(ipc, [600, 50], [603, 60]);
  assert.strictEqual(lastOf(calls, "send")[2].taskbar?.edge, "top", "a nudge doesn't undock it");
  drag(ipc, [600, 50], [756, 50]);
  assert.strictEqual(win.bounds.y, 0, "the notch is still a dock");
  assert.strictEqual(win.bounds.width, 388);
});

test("darwin: a camera that comes back pushes out whatever is behind it", async (t) => {
  onPlatform(t, "darwin");
  // Docked at the top beside the middle, floating there, and an update prompt.
  for (const [overlay, pinned, settled] of [
    [{ x: 350, y: 0, edge: "top", along: 600 / 1512, display: 1 }, false, { x: 387, y: 32, width: 426, height: 50 }],
    [{ x: 700, y: 0 }, false, { x: 700, y: 32, width: 500, height: 95 }],
    [{ x: 506, y: 0 }, true, { x: 506, y: 32, width: 500, height: 95 }],
  ]) {
    const options = laptop();
    options.displays[0] = { x: 0, y: 0, width: 1512, height: 982 }; // the menu bar is hidden
    options.primary.internal = false;
    const { windows, screen } = loadWindows({ ...options, stored: { overlay } });
    const win = windows.createOverlay();
    await measuredDisplay();
    windows.setOverlayPinned(pinned);
    windows.showOverlay();
    assert.strictEqual(win.bounds.y, 0);
    options.primary.internal = true;
    screen.emit("display-metrics-changed");
    await measuredDisplay();
    assert.deepStrictEqual(win.bounds, settled);
    windows.destroyOverlay();
  }
});

test("darwin: Increase contrast doesn't stop the bar from docking", (t) => {
  onPlatform(t, "darwin");
  const nativeTheme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: true,
    shouldUseHighContrastColors: true,
  });
  const { windows, calls, ipc } = loadWindows({ ...bareDesktop({ x: 710, y: 400 }), nativeTheme });
  windows.createOverlay();
  windows.showOverlay();
  drag(ipc, [960, 447], [100, 647]);
  assert.strictEqual(lastOf(calls, "send")[2].taskbar?.edge, "left");
});

test("darwin: nothing but a pull or a display change takes the bar off the notch", async (t) => {
  onPlatform(t, "darwin");
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
  const { windows, ipc, screen, saved } = loadWindows({ ...laptop(), nativeTheme });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  const docked = { x: 562, y: 0, width: 388, height: 80 };
  nativeTheme.emit("updated");
  screen.emit("display-metrics-changed");
  await measuredDisplay();
  assert.deepStrictEqual(win.bounds, docked);
  // New words during a press that is still in the drop zone.
  press(ipc, 756, 50);
  moveTo(ipc, 756, 60);
  resize(ipc, 160);
  assert.deepStrictEqual(win.bounds, { ...docked, height: 160 });
  // Held by those words, the pulled bar is under the pointer.
  moveTo(ipc, 756, 60);
  release(ipc);
  press(ipc, 756, 150);
  moveTo(ipc, 700, 450);
  assert.strictEqual(win.bounds.width, 500);
  assert.ok(win.bounds.y <= 450 && win.bounds.y + win.bounds.height >= 450, JSON.stringify(win.bounds));
  // The take ends with the bar in hand: the notch is still its place.
  windows.hideOverlay();
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, docked);
  assert.deepStrictEqual(saved, []);
});

test("a dock off Windows keeps the app's colours beside a panel, and follows the appearance", async (t) => {
  onPlatform(t, "linux");
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
  const { windows, calls, ipc } = loadWindows({
    displays: [{ x: 0, y: 0, width: 1920, height: 1032 }],
    primary: { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    stored: { overlay: { x: 710, y: 400 } },
    nativeTheme,
  });
  const win = windows.createOverlay();
  windows.showOverlay();
  press(ipc, 960, 447);
  moveTo(ipc, 560, 1079);
  assert.strictEqual(lastOf(calls, "send")[2].edgeHint, "bottom");
  release(ipc);
  assert.deepStrictEqual(win.bounds, { x: 347, y: 982, width: 426, height: 50 });
  const tint = () => lastOf(calls, "send")[2].taskbar;
  const dark = tint();
  assert.deepStrictEqual(dark, { color: "#090b0c", dark: true, muted: true, edge: "bottom" });
  nativeTheme.shouldUseDarkColors = false;
  nativeTheme.emit("updated");
  assert.strictEqual(tint().dark, false);
  assert.notStrictEqual(tint().color, dark.color);
  windows.destroyOverlay();
  assert.strictEqual(nativeTheme.listenerCount("updated"), 0);
});

// Exercise the real JavaScript for Automation bridge on the Mac CI runner.
// A virtual display has no camera and reports zero-sized auxiliary areas.
test("AppKit returns screen and camera dimensions in points", { skip: process.platform !== "darwin" }, async () => {
  const { width, height, left, right, top } = await readCameraAreas();
  assert.ok(width > 0 && height > 0);
  assert.ok(left >= 0 && right >= 0 && top >= 0);
});

test("darwin: the overlay straddles the camera and grows down without moving the keys", async (t) => {
  onPlatform(t, "darwin");
  const { windows, calls, ipc, saved } = loadWindows(laptop());
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  const docked = { x: 562, y: 0, width: 388, height: 80 };
  assert.deepStrictEqual(win.bounds, docked);
  assert.deepStrictEqual(lastOf(calls, "send"), ["send", "overlay:show", { notchHeight: 32, notchHint: null }]);
  assert.strictEqual(lastOf(calls, "construct")[1].enableLargerThanScreen, true);
  ipc["overlay:resize"]({}, { height: 161.7 });
  assert.deepStrictEqual(win.bounds, { ...docked, height: 162 });
  ipc["overlay:resize"]({}, { height: 20 });
  assert.deepStrictEqual(win.bounds, docked);
  assert.deepStrictEqual(saved, []);

  ipc["overlay:drag-start"]({}, { x: 756, y: 50 });
  windows.setOverlayPinned(true); // an attached update releases the menu bar and drops any drag
  assert.deepStrictEqual(win.bounds, { x: 506, y: 813, width: 500, height: 95 });
  ipc["overlay:drag"]({}, { x: 756, y: 200 });
  assert.deepStrictEqual(win.bounds, { x: 506, y: 813, width: 500, height: 95 });
  windows.showOverlay(); // a standalone prompt also stays out of the notch
  assert.deepStrictEqual(lastOf(calls, "send"), ["send", "overlay:show", { notchHeight: 0, notchHint: null }]);
  windows.setOverlayPinned(false);
  windows.showOverlay();
  assert.deepStrictEqual(win.bounds, docked);
});

test("darwin: teach the gesture until a successful drop, even across restarts", async (t) => {
  onPlatform(t, "darwin");
  const { windows, ipc, saved, calls } = loadWindows({ ...laptop(), stored: { overlay: { x: 106, y: 400 } } });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  const hint = () => lastOf(calls, "send")[2].notchHint;
  const edge = () => lastOf(calls, "send")[2].edgeHint;
  assert.deepStrictEqual(win.getPosition(), [106, 400]);
  assert.strictEqual(hint(), "drag");
  const drag = (x, y, endX, endY) => {
    ipc["overlay:drag-start"]({}, { x, y });
    ipc["overlay:drag"]({}, { x: endX, y: endY });
    ipc["overlay:drag-end"]({}, { cancelled: false });
  };
  ipc["overlay:drag-start"]({}, { x: 356, y: 420 });
  ipc["overlay:drag"]({}, { x: 756, y: 10 });
  assert.strictEqual(hint(), "release");
  assert.strictEqual(edge(), undefined, "the notch wins over the edge it is on");
  ipc["overlay:drag"]({}, { x: 605, y: 10 });
  assert.deepStrictEqual([hint(), edge()], [null, "top"], "beside the notch is the top edge");
  ipc["overlay:drag"]({}, { x: 605, y: 212 });
  assert.deepStrictEqual([hint(), edge()], ["drag", undefined]);
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.deepStrictEqual(saved.at(-1), { overlay: { x: 355, y: 192 } });

  ipc["overlay:drag-start"]({}, { x: 605, y: 212 });
  ipc["overlay:drag"]({}, { x: 756, y: 10 });
  assert.strictEqual(hint(), "release");
  ipc["overlay:drag-end"]({}, { cancelled: true });
  assert.strictEqual(hint(), "drag");
  assert.deepStrictEqual(saved.at(-1), { overlay: { x: 506, y: 32 } });
  drag(756, 52, 757, 53);
  assert.strictEqual(saved.length, 2, "click jitter cannot confirm a drop");
  windows.showOverlay();
  assert.strictEqual(hint(), "drag");
  drag(756, 52, 756, 10);
  assert.deepStrictEqual(win.getPosition(), [562, 0]);
  assert.strictEqual(hint(), null);
  assert.deepStrictEqual(saved.at(-1), { overlay: { notchDockedOnce: true } });
  drag(756, 50, 758, 51);
  assert.strictEqual(saved.length, 3, "click jitter must not detach the card");
  drag(756, 50, 656, 350);
  assert.deepStrictEqual(win.bounds, { x: 406, y: 300, width: 500, height: 95 });
  assert.deepStrictEqual(saved.at(-1), { overlay: { x: 406, y: 300, notchDockedOnce: true } });
  assert.strictEqual(hint(), null);
  ipc["overlay:drag-start"]({}, { x: 656, y: 350 });
  ipc["overlay:drag"]({}, { x: 756, y: 10 });
  assert.strictEqual(hint(), "release", "the cue for a drop stays, only the tip goes");
  ipc["overlay:drag"]({}, { x: 656, y: 350 });
  ipc["overlay:drag-end"]({}, { cancelled: false });

  const restarted = loadWindows({ ...laptop(), stored: saved.at(-1) });
  const next = restarted.windows.createOverlay();
  await measuredDisplay();
  restarted.windows.showOverlay();
  assert.deepStrictEqual(next.getPosition(), [406, 300]);
  assert.strictEqual(lastOf(restarted.calls, "send")[2].notchHint, null);
});

test("darwin: automatic placement never teaches the gesture and the cue tracks display availability", async (t) => {
  onPlatform(t, "darwin");
  const display = laptop();
  const { windows, ipc, screen, calls, saved } = loadWindows(display);
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  const hint = () => lastOf(calls, "send")[2].notchHint;
  assert.strictEqual(hint(), null);
  // Greater than click jitter, but never pulled clear of the snap zone.
  ipc["overlay:drag-start"]({}, { x: 756, y: 50 });
  ipc["overlay:drag"]({}, { x: 756, y: 60 });
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.strictEqual(win.bounds.width, 388);
  assert.deepStrictEqual(saved, [], "a nudge at the notch cannot confirm a manual drop");
  ipc["overlay:drag-start"]({}, { x: 756, y: 50 });
  ipc["overlay:drag"]({}, { x: 756, y: 350 });
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.strictEqual(hint(), "drag");
  assert.deepStrictEqual(saved, [{ overlay: { x: 506, y: 300 } }]);
  display.primary.internal = false;
  screen.emit("display-metrics-changed");
  await measuredDisplay();
  assert.strictEqual(hint(), null);
  display.primary.internal = true;
  screen.emit("display-metrics-changed");
  await measuredDisplay();
  assert.strictEqual(hint(), "drag");
  assert.strictEqual(saved.length, 1);
});

test("darwin: a crashed renderer cannot leave a release cue or drag active on the next take", async (t) => {
  onPlatform(t, "darwin");
  const { windows, ipc, calls, webContentsHandlers } = loadWindows({
    ...laptop(),
    stored: { overlay: { x: 506, y: 420 } },
  });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  ipc["overlay:drag-start"]({}, { x: 756, y: 440 });
  ipc["overlay:drag"]({}, { x: 756, y: 20 });
  assert.strictEqual(lastOf(calls, "send")[2].notchHint, "release");
  webContentsHandlers["render-process-gone"]();
  webContentsHandlers["did-finish-load"]();
  windows.showOverlay();
  assert.strictEqual(lastOf(calls, "send")[2].notchHint, "drag");
  ipc["overlay:drag"]({}, { x: 756, y: 540 });
  assert.strictEqual(win.bounds.y, 32);
});

test("darwin: a reflow between the release cue and pointer-up cannot move the bar out of the target", async (t) => {
  onPlatform(t, "darwin");
  const { windows, ipc, saved, calls } = loadWindows({ ...laptop(), stored: { overlay: { x: 506, y: 430 } } });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  ipc["overlay:resize"]({}, { height: 142 });
  ipc["overlay:drag-start"]({}, { x: 756, y: 405 });
  ipc["overlay:drag"]({}, { x: 756, y: 20 });
  assert.strictEqual(lastOf(calls, "send")[2].notchHint, "release");
  ipc["overlay:resize"]({}, { height: 124 });
  assert.deepStrictEqual(win.getPosition(), [506, 32]);
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.deepStrictEqual(win.getPosition(), [562, 0]);
  assert.deepStrictEqual(saved, [{ overlay: { notchDockedOnce: true } }]);
});

test("darwin: a display change during a take undocks the same window and drops stale probes", async (t) => {
  onPlatform(t, "darwin");
  const { primary, displays } = laptop();
  let resolveFirst;
  const first = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const replies = [first, measured];
  const { windows, screen, calls, ipc } = loadWindows({ primary, displays, probe: () => replies.shift() });
  const win = windows.createOverlay();
  windows.showOverlay(); // capture never waits for AppKit
  assert.strictEqual(win.bounds.width, 500);
  primary.internal = false;
  screen.emit("display-removed");
  resolveFirst(measured);
  await measuredDisplay();
  assert.strictEqual(win.bounds.width, 500);
  primary.internal = true;
  screen.emit("display-added");
  await measuredDisplay();
  assert.strictEqual(win.bounds.width, 388);
  // A press that hasn't moved yet must not block a display change.
  ipc["overlay:drag-start"]({}, { x: 756, y: 50 });
  primary.internal = false;
  screen.emit("display-metrics-changed");
  await measuredDisplay();
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.strictEqual(win.bounds.width, 500);
  assert.strictEqual(countOf(calls, "construct"), 1);
  assert.strictEqual(countOf(calls, "showInactive"), 1);
  windows.destroyOverlay();
  assert.strictEqual(screen.listenerCount("display-added"), 0);
});

test("darwin: a transient probe failure can recover without a new primary display", async (t) => {
  onPlatform(t, "darwin");
  let probes = 0;
  const { windows, screen } = loadWindows({
    ...laptop(),
    probe: async () => {
      if (++probes === 1) throw new Error("timeout");
      return measured;
    },
  });
  const win = windows.createOverlay();
  await measuredDisplay();
  windows.showOverlay();
  assert.strictEqual(win.bounds.width, 500);
  screen.emit("display-metrics-changed");
  await measuredDisplay();
  assert.strictEqual(win.bounds.width, 388);
  screen.emit("display-metrics-changed");
  await measuredDisplay();
  assert.strictEqual(probes, 2, "a successful measurement stays cached");
});

test("darwin: no camera, stale dimensions, and failed probes all keep the floating card", async (t) => {
  onPlatform(t, "darwin");
  for (const result of [{ ...measured, top: 0 }, { ...measured, width: 1728 }, {}, null]) {
    const probe = async () => {
      if (!result) throw new Error("timeout");
      return result;
    };
    const { windows } = loadWindows({ ...laptop(), probe });
    const win = windows.createOverlay();
    await measuredDisplay();
    windows.showOverlay();
    assert.deepStrictEqual(win.bounds, { x: 506, y: 813, width: 500, height: 95 });
  }
});

test("a saved overlay position that still fits a display is restored", () => {
  // A spot on a second monitor to the right of the primary.
  const { windows, calls } = loadWindows({
    displays: [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 1920, height: 1080 },
    ],
    stored: { overlay: { x: 2500, y: 100 } },
  });
  windows.createOverlay();
  assert.deepStrictEqual(constructedAt(calls), { x: 2500, y: 100 });
});

test("a saved overlay position off every display falls back to bottom-center", () => {
  // The monitor it was saved on is unplugged.
  const gone = loadWindows({ stored: { overlay: { x: 2500, y: 100 } } });
  gone.windows.createOverlay();
  assert.deepStrictEqual(constructedAt(gone.calls), DEFAULT_SPOT);

  // Partly off-screen is not good enough either: the whole card must fit.
  const straddling = loadWindows({ stored: { overlay: { x: 1500, y: 100 } } });
  straddling.windows.createOverlay();
  assert.deepStrictEqual(constructedAt(straddling.calls), DEFAULT_SPOT);

  // A malformed saved position is ignored rather than trusted.
  const malformed = loadWindows({ stored: { overlay: { x: "10", y: 20 } } });
  malformed.windows.createOverlay();
  assert.deepStrictEqual(constructedAt(malformed.calls), DEFAULT_SPOT);
});

test("showing the overlay re-clamps a remembered spot after the display shrinks", () => {
  const { windows, calls, displays } = loadWindows({ stored: { overlay: { x: 1400, y: 900 } } });
  windows.createOverlay();
  assert.deepStrictEqual(constructedAt(calls), { x: 1400, y: 900 });

  displays[0] = { x: 0, y: 0, width: 1280, height: 720 }; // resolution dropped
  const show = calls.length;
  windows.showOverlay();

  const [, bounds] = calls.slice(show).find(([name]) => name === "setBounds");
  assert.deepStrictEqual(bounds, { x: 1280 - 500, y: 720 - 95, width: 500, height: 95 });
});

test("dragging a grown overlay keeps it on-screen and saves its bottom-anchored spot", (t) => {
  onPlatform(t, "linux");
  const { windows, calls, ipc, saved } = loadWindows({ stored: { output: { mode: "paste" } } });
  const win = windows.createOverlay();
  // A live transcript grows the card upward to 200 px.
  ipc["overlay:resize"]({}, { height: 200 });
  assert.deepStrictEqual(lastOf(calls, "setBounds")[1], { x: 710, y: 856, width: 500, height: 200 });

  ipc["overlay:drag-start"]({}, { x: 800, y: 900 });
  ipc["overlay:drag"]({}, { x: 5000, y: 5000 }); // far past the bottom-right corner

  // Clamped with the grown height, so the window's bottom edge stays on-screen.
  assert.deepStrictEqual(win.getPosition(), [1920 - 500, 1080 - 200]);
  assert.strictEqual(saved.length, 0, "nothing is written while the drag is in flight");

  ipc["overlay:drag-end"]({}, { cancelled: false });
  // Saved where a base-height card would sit with the same bottom edge, and
  // merged into the current settings rather than replacing them.
  assert.deepStrictEqual(saved, [{ output: { mode: "paste" }, overlay: { x: 1420, y: 1080 - 95 } }]);

  // The next show resets to base height at that spot: same bottom edge.
  const show = calls.length;
  windows.showOverlay();
  const [, bounds] = calls.slice(show).find(([name]) => name === "setBounds");
  assert.deepStrictEqual(bounds, { x: 1420, y: 985, width: 500, height: 95 });
});

test("dragging clamps to an offset work area's top-left corner", (t) => {
  onPlatform(t, "linux");
  const { windows, ipc, saved } = loadWindows({
    displays: [{ x: 100, y: 50, width: 1600, height: 900 }],
  });
  const win = windows.createOverlay();
  ipc["overlay:drag-start"]({}, { x: 0, y: 0 });
  ipc["overlay:drag"]({}, { x: -5000, y: -5000 });
  assert.deepStrictEqual(win.getPosition(), [100, 50]);
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.deepStrictEqual(saved.at(-1).overlay, { x: 100, y: 50 });
});

test("drag events without a drag-start, and a drag-end without a move, change nothing", () => {
  const { windows, calls, ipc, saved } = loadWindows();
  windows.createOverlay();
  ipc["overlay:drag"]({}, { x: 10, y: 10 });
  assert.strictEqual(lastOf(calls, "setBounds"), undefined);
  ipc["overlay:drag-start"]({}, { x: 0, y: 0 });
  ipc["overlay:drag-end"]({}, { cancelled: false });
  assert.deepStrictEqual(saved, []);
});

test("overlay resize is capped by the work area and floored at the base height", () => {
  const { windows, calls, ipc } = loadWindows();
  windows.createOverlay();
  const bottom = DEFAULT_SPOT.y + 95;

  // A runaway transcript: capped 48 px short of the work-area height, growing
  // upward from a fixed bottom edge.
  ipc["overlay:resize"]({}, { height: 5000 });
  assert.deepStrictEqual(lastOf(calls, "setBounds")[1], {
    x: 710,
    y: bottom - (1080 - 48),
    width: 500,
    height: 1080 - 48,
  });

  // Shrinking below the base card is floored at the base height.
  ipc["overlay:resize"]({}, { height: 10 });
  assert.deepStrictEqual(lastOf(calls, "setBounds")[1], { x: 710, y: 961, width: 500, height: 95 });

  // An unchanged height or a non-number is a no-op.
  const before = calls.length;
  ipc["overlay:resize"]({}, { height: 95 });
  ipc["overlay:resize"]({}, { height: "300" });
  assert.deepStrictEqual(withoutQueries(calls.slice(before)), []);
});

test("overlay growth near the top of the screen is floored at the work-area top", (t) => {
  onPlatform(t, "linux");
  const { windows, calls, ipc } = loadWindows();
  const win = windows.createOverlay();
  ipc["overlay:drag-start"]({}, { x: 0, y: 0 });
  ipc["overlay:drag"]({}, { x: 0, y: -2000 }); // card pinned to the top edge
  assert.deepStrictEqual(win.getPosition(), [710, 0]);

  ipc["overlay:resize"]({}, { height: 400 });
  // Growing upward would push the top off-screen; it stays at y = 0 and the
  // window extends downward instead.
  assert.deepStrictEqual(lastOf(calls, "setBounds")[1], { x: 710, y: 0, width: 500, height: 400 });
});

test("uncopied corrections require confirmation on native close and quit", () => {
  let response = 0;
  const { windows, calls } = loadWindows({ confirm: () => response });
  const win = windows.openCorrection({ text: "original" });
  windows.setCorrectionDirty({}, true);
  assert.strictEqual(windows.confirmCorrectionClose(), true, "other renderers cannot mark this draft dirty");
  assert.strictEqual(calls.filter(([name]) => name === "confirm").length, 0);
  windows.setCorrectionDirty(win.webContents, true);
  win.close();
  assert.strictEqual(win.isDestroyed(), false);
  assert.strictEqual(windows.getCorrectionText(), "original");
  assert.strictEqual(windows.confirmCorrectionClose(), false, "quit asks the same question");
  response = 1;
  win.close();
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(windows.getCorrectionText(), "");
});

// Review C6: a quit for an update installer that is already running must not
// be cancelled by the editor's own close prompt.
test("discardCorrection closes a dirty editor without asking, so a quit for an install can't be cancelled", () => {
  const { windows, calls } = loadWindows({ confirm: () => 0 }); // "Keep editing", were it asked
  const win = windows.openCorrection({ text: "original" });
  windows.setCorrectionDirty(win.webContents, true);
  windows.discardCorrection();
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(calls.filter(([name]) => name === "confirm").length, 0);
  assert.strictEqual(windows.confirmCorrectionClose(), true);
  windows.discardCorrection(); // nothing open: a no-op
});

test("a successfully copied draft closes without discard confirmation", () => {
  const { windows, calls } = loadWindows();
  const win = windows.openCorrection({ text: "original" });
  windows.setCorrectionDirty(win.webContents, true);
  windows.setCorrectionDirty(win.webContents, false);
  windows.closeCorrection();
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(calls.filter(([name]) => name === "confirm").length, 0);
});

test("opening another transcript keeps the active draft and explains why", () => {
  const { windows, calls } = loadWindows();
  const first = windows.openCorrection({ text: "first" });
  assert.strictEqual(windows.openCorrection({ text: "second" }), first);
  assert.strictEqual(windows.getCorrectionText(), "first");
  assert.ok(
    calls.some(
      ([name, channel, text]) =>
        name === "send" && channel === "correction:notice" && text.includes("current correction is still open")
    )
  );
});

// #204: the overlay's IPC handlers are registered by init() from the
// composition root, never as a side effect of requiring the module.
test("requiring windows.js registers no IPC handler until init(), which is idempotent", () => {
  const { windows, ipc } = loadWindows({ init: false });
  assert.deepStrictEqual(Object.keys(ipc), []);
  windows.init();
  const channels = Object.keys(ipc).sort();
  assert.deepStrictEqual(channels, [
    "overlay:drag",
    "overlay:drag-end",
    "overlay:drag-start",
    "overlay:resize",
    "wizard:resize",
  ]);
  const handlers = channels.map((c) => ipc[c]);
  windows.init();
  assert.deepStrictEqual(
    channels.map((c) => ipc[c]),
    handlers,
    "a second init registers nothing new"
  );
});

test("each framed window is created in the current palette's ink (#348)", () => {
  for (const [dark, ink] of [
    [true, "#090b0c"],
    [false, "#ffffff"],
  ]) {
    const { windows, calls } = loadWindows({ nativeTheme: { shouldUseDarkColors: dark } });
    windows.openSettings();
    windows.openWizard();
    windows.openCorrection({ text: "draft" });
    const forms = calls.filter(([name]) => name === "construct").map(([, o]) => o);
    assert.strictEqual(forms.length, 3);
    for (const form of forms) assert.strictEqual(form.backgroundColor, ink, `dark=${dark}`);
    assert.strictEqual(windows.inkColor(), ink);
  }
});

test("refreshInk repaints only the open framed windows, never the overlay (#348)", () => {
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
  const { windows, calls } = loadWindows({ nativeTheme });
  const painted = () => calls.filter(([n]) => n === "setBackgroundColor").map(([, c]) => c);
  windows.refreshInk(); // nothing open yet: nothing to paint, nothing thrown
  assert.deepStrictEqual(painted(), []);

  windows.createOverlay();
  const settingsWin = windows.openSettings();
  const wizard = windows.openWizard();
  const correction = windows.openCorrection({ text: "draft" });
  nativeTheme.shouldUseDarkColors = false;
  windows.refreshInk();
  assert.deepStrictEqual(
    painted(),
    ["#ffffff", "#ffffff", "#ffffff"],
    "Settings, the wizard and the correction window repaint; the transparent overlay does not"
  );

  // A window destroyed under its reference (closed, or destroyed before its
  // closed handler ran) is skipped, and the others still repaint.
  calls.length = 0;
  wizard.close();
  correction.closed = true; // destroyed without its closed handler running
  nativeTheme.shouldUseDarkColors = true;
  assert.doesNotThrow(() => windows.refreshInk());
  assert.deepStrictEqual(painted(), ["#090b0c"], "only the live Settings window repaints");
  assert.ok(!settingsWin.isDestroyed());
});

test("History navigation requested during Settings load reaches its ready document", () => {
  const { windows, calls, webContentsHandlers } = loadWindows();
  const win = windows.openSettings();
  win.webContents.isLoading = () => true;
  windows.openSettings({ section: "history", query: "", entryId: "selected" });
  assert.equal(calls.filter(([name, channel]) => name === "send" && channel === "settings:navigate").length, 0);
  webContentsHandlers["did-stop-loading"]();
  assert.deepEqual(
    calls.findLast(([name]) => name === "send"),
    [
      "send",
      "settings:navigate",
      {
        fromWizard: false,
        section: "history",
        model: false,
        query: "",
        entryId: "selected",
      },
    ]
  );
});

// M2 (epic #427), under live apply: Settings asks nothing on close. Its X
// closes at once (the page sends a change still pending as it unloads); only
// a quit or an update install, which can't count on that message landing
// before the app goes, is held while the page sends it.
test("Settings' X closes at once, with nothing asked, even with a change pending", () => {
  const { windows, calls } = loadWindows();
  const win = windows.openSettings();
  windows.setSettingsDirty({}, true);
  assert.strictEqual(
    windows.requestSettingsClose({ onClosed: () => {} }),
    true,
    "other renderers cannot mark Settings pending"
  );
  windows.setSettingsDirty(win.webContents, true);
  assert.strictEqual(windows.requestSettingsClose(), true, "a plain close is never held");
  const before = calls.length;
  win.close();
  assert.strictEqual(win.isDestroyed(), true);
  assert.deepStrictEqual(
    calls.slice(before).filter(([name, channel]) => name === "send" && channel === "settings:close-request"),
    []
  );
  assert.strictEqual(calls.filter(([name]) => name === "confirm").length, 0, "no native dialog");
});

test("a quit held for a pending change asks the page to send it, then closes Settings and goes on", () => {
  const { windows, calls } = loadWindows();
  let win = windows.openSettings();
  windows.setSettingsDirty(win.webContents, true);
  let quits = 0;
  const before = calls.length;
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), false);
  assert.deepStrictEqual(
    calls.slice(before).filter(([name]) => name === "send"),
    [["send", "settings:close-request", undefined]]
  );
  assert.strictEqual(win.isDestroyed(), false, "held while the page sends its change");
  windows.setSettingsDirty({}, false);
  assert.strictEqual(win.isDestroyed(), false, "only the Settings page can release the hold");
  // The page sent its change: nothing pending, so the window closes itself.
  windows.setSettingsDirty(win.webContents, false);
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(quits, 1, "the quit goes on once Settings has closed");

  // Nothing pending: nothing held.
  win = windows.openSettings();
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), true);
  assert.strictEqual(windows.requestSettingsClose(), true);
  win.close();
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), true, "no Settings window");
});

// A hung Settings page must not hold a quit (or an update install) forever:
// one that hasn't sent its change within SETTINGS_ANSWER_MS is closed, the
// change lost and logged.
test("a quit held for a Settings page that never sends its change goes on after the deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { windows, warnings } = loadWindows();
  const win = windows.openSettings();
  windows.setSettingsDirty(win.webContents, true);
  let quits = 0;
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), false);
  t.mock.timers.tick(windows.SETTINGS_ANSWER_MS - 1);
  assert.strictEqual(quits, 0);
  assert.strictEqual(win.isDestroyed(), false);
  t.mock.timers.tick(1);
  assert.strictEqual(win.isDestroyed(), true, "the window goes, without the page");
  assert.strictEqual(quits, 1, "the quit goes on");
  assert.ok(
    warnings.some((w) => /change is lost/i.test(w)),
    "the lost change is logged"
  );
  assert.strictEqual(windows.requestSettingsClose(), true);
});

test("a page still reporting a change pending doesn't stretch the deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { windows } = loadWindows();
  const win = windows.openSettings();
  windows.setSettingsDirty(win.webContents, true);
  let quits = 0;
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), false);
  t.mock.timers.tick(windows.SETTINGS_ANSWER_MS / 2);
  windows.setSettingsDirty(win.webContents, true); // a save still in flight
  t.mock.timers.tick(windows.SETTINGS_ANSWER_MS / 2);
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(quits, 1);
});

test("an unresponsive Settings page lets a held quit go on at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { windows } = loadWindows();
  const win = windows.openSettings();
  windows.setSettingsDirty(win.webContents, true);
  let quits = 0;
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), false);
  windows.setSettingsDirty(win.webContents, true); // still saving, then hung
  win.handlers.unresponsive?.();
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(quits, 1);
});

test("a crashed Settings page holds nothing, and one that dies while sending releases the quit", () => {
  const { windows, webContentsHandlers } = loadWindows();
  let win = windows.openSettings();
  windows.setSettingsDirty(win.webContents, true);
  win.crashed = true;
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => {} }), true, "nothing to ask a dead page");
  win.close();

  win = windows.openSettings();
  windows.setSettingsDirty(win.webContents, true);
  let quits = 0;
  assert.strictEqual(windows.requestSettingsClose({ onClosed: () => quits++ }), false);
  webContentsHandlers["render-process-gone"]?.();
  assert.strictEqual(win.isDestroyed(), true);
  assert.strictEqual(quits, 1);
});

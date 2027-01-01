// App lifecycle of main/main.js: the single-instance lock, second-instance
// forwarding, the startup sequence, the hotkey-failure path, smoke launches
// and quit cleanup.
//
// main.js takes the single-instance lock and calls main() at require time, so
// it is loaded fresh per test against a controllable Electron `app` and stubs
// for its main-process neighbours (the require.cache pattern of
// test/updates-init.test.js). hotkeys.js and setup-notices.js stay real, so a
// test sees the actual registration and the actual startup-notice policy, with
// only Electron's globalShortcut and Notification faked underneath them.

const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { withStubs } = require("./helpers/stub-modules");
const { pathToFileURL } = require("node:url");

const MAIN = require.resolve("../main/main");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(MAIN)] });
// Real modules whose state must not leak between loads.
const FRESH = [MAIN, resolveFrom("./hotkeys"), resolveFrom("./setup-notices")];

const RECORD = "CommandOrControl+Shift+Space";
const PAUSE = "CommandOrControl+Alt+P";

function makeCfg(overrides = {}) {
  return {
    hotkey: RECORD,
    pauseHotkey: PAUSE,
    paletteHotkey: "CommandOrControl+Shift+K",
    startOnBoot: false,
    output: { mode: "paste" },
    stt: { engine: "builtin" },
    ...overrides,
  };
}

/**
 * Load a fresh main/main.js against fakes and wait for its whenReady handler.
 * Every observable side effect lands, in order, in `events`.
 */
async function loadMain({
  argv = [],
  gotLock = true,
  cfg = makeCfg(),
  firstRun = false,
  wizardFocused = false,
  occupied = [], // accelerators globalShortcut refuses
  updatesInit = () => {},
  updatesHandedOff = false, // updates.installHandedOff(): the installer is running
  notificationsSupported = true,
  pipelineState = "idle",
  canCloseCorrection = true,
  // requestSettingsClose: false = Settings holds unsaved edits and asked its
  // page; the `onClosed` it was given is kept in settingsCloseThen.
  canCloseSettings = true,
  pruned = () => [], // ids a kept-recordings prune (#343) removes
  ducking = {},
  sttReadiness = { ok: true },
  cleanupReadiness = { ok: true },
  windowsInit = () => {}, // throws to fail startup part-way
  getSttReadiness = () => sttReadiness, // throws to fail startup late
  openedAtLogin = false, // macOS: launched by the login item
  logPath = "/home/u/.config/Earheart/logs/earheart.log",
  settingsInit = async () => {}, // settings.init(): startup awaits it
  commandAccelerator = "", // the key main/commands holds
  // main/commands' applyHotkey binds through the shared globalShortcut fake
  // (a key this app already holds is refused, as Electron does).
  bindCommandHotkey = false,
  loadProblem = null, // settings.takeLoadProblem(): an unusable file moved aside
  isPackaged = false,
  chromiumSwitches = [], // what app.commandLine.hasSwitch() reports
  deliver = {}, // overrides for main/output/deliver
  pressEnter = async () => "pressed", // main/output/press-enter
} = {}) {
  const events = [];
  const settingsCloseThen = [];
  const appHandlers = {};
  const shortcuts = new Map();
  const ipcInit = {};
  const recordingsHooks = {};
  // settings.onChanged subscribers: main's reactions to every save.
  const settingsListeners = [];
  let pipelineSettingsChanged = 0;
  const updatesSettingsChanged = [];
  const notices = [];
  const overlayOptions = []; // what main passed windows.createOverlay
  let permissionHandler = null;
  let stateListener = null;
  let captureListener = null;
  const powerHandlers = {};
  let state = pipelineState;
  let wizardOpen = false;
  let openCommands;
  const repairChecks = [];

  class FakeNotification {
    static isSupported() {
      return notificationsSupported;
    }
    constructor(note) {
      this.note = note;
      notices.push(note);
    }
    on() {}
    show() {
      events.push(`notify:${this.note.title}`);
    }
  }

  const stubs = {
    electron: {
      app: {
        requestSingleInstanceLock: () => {
          events.push("requestSingleInstanceLock");
          return gotLock;
        },
        exit: (code) => events.push(`app.exit:${code}`),
        quit: () => events.push("app.quit"),
        on: (event, handler) => {
          appHandlers[event] = handler;
        },
        whenReady: () => Promise.resolve(),
        isPackaged,
        commandLine: { hasSwitch: (name) => chromiumSwitches.includes(name) },
      },
      Menu: {
        buildFromTemplate: (template) => ({ template }),
        setApplicationMenu: (menu) => events.push(`setApplicationMenu:${menu.template.map((m) => m.role).join(",")}`),
      },
      dialog: {
        showErrorBox: (title, content) => events.push(`errorBox:${title}:${content}`),
      },
      session: {
        defaultSession: {
          setPermissionRequestHandler: (handler) => {
            permissionHandler = handler;
          },
          setPermissionCheckHandler() {},
          setDevicePermissionHandler() {},
          setSpellCheckerEnabled: (on) => events.push(`spellchecker:${on}`),
          setSpellCheckerLanguages: (langs) => events.push(`spellchecker-languages:${langs.length}`),
        },
      },
      ipcMain: { handle() {} },
      Notification: FakeNotification,
      powerMonitor: {
        on: (event, handler) => {
          events.push(`powerMonitor.on:${event}`);
          powerHandlers[event] = handler;
        },
      },
      globalShortcut: {
        register(accelerator, callback) {
          events.push(`register:${accelerator}`);
          if (occupied.includes(accelerator)) return false;
          shortcuts.set(accelerator, callback);
          return true;
        },
        unregister(accelerator) {
          events.push(`unregister:${accelerator}`);
          shortcuts.delete(accelerator);
        },
        unregisterAll() {
          events.push("unregisterAll");
          shortcuts.clear();
        },
      },
    },
    "./settings": {
      isFirstRun: () => firstRun,
      init: () => settingsInit(),
      takeLoadProblem: () => loadProblem,
      get: () => cfg,
      onChanged: (fn) => {
        settingsListeners.push(fn);
        return () => {};
      },
      cleanupPromptOffer: () => null,
    },
    "./windows": {
      init: () => {
        events.push("windows.init");
        windowsInit();
      },
      handleWizardShortcut: (force = false) => {
        if (wizardFocused) events.push(force ? "wizard.toggle" : "wizard.press");
        return wizardFocused;
      },
      isWizardOpen: () => wizardOpen,
      createPaletteWindow: () => {
        events.push("palette.create");
        const win = new EventEmitter();
        win.webContents = new EventEmitter();
        let destroyed = false;
        win.isDestroyed = () => destroyed;
        win.destroy = () => {
          destroyed = true;
          win.emit("closed");
        };
        win.show = () => events.push("palette.show");
        win.focus = () => {};
        return win;
      },
      loadPalette: async () => {},
      createOverlay: (opts) => {
        overlayOptions.push(opts);
        events.push("createOverlay");
      },
      replaceOverlayAfterWake: (reason, opts) => events.push(`rejoin:${reason}:${JSON.stringify(opts)}`),
      destroyOverlay: () => events.push("destroyOverlay"),
      openSettings: (opts) => events.push(opts?.section === "usage" ? "openUsage" : "openSettings"),
      confirmCorrectionClose: () => canCloseCorrection,
      requestSettingsClose: ({ onClosed } = {}) => {
        settingsCloseThen.push(onClosed);
        return canCloseSettings;
      },
      closeCorrection: () => events.push("closeCorrection"),
      discardCorrection: () => events.push("discardCorrection"),
      openWizard: () => {
        wizardOpen = true;
        events.push("openWizard");
      },
      openCorrection: (entry) => events.push(`correct:${entry.text}`),
      sendToSettings: (channel, payload) => events.push(`settings:${channel}:${JSON.stringify(payload ?? null)}`),
    },
    "./appearance": { init: () => events.push("appearance.init") },
    "./commands": {
      init: () => events.push("commands.init"),
      begin: () => events.push("commands.begin"),
      suspend: () => {},
      applyHotkey: (key) => {
        if (!bindCommandHotkey) return { ok: true, empty: true };
        if (!key || key === commandAccelerator) return { ok: true };
        if (shortcuts.has(key)) return { ok: false, error: "held" };
        shortcuts.set(key, () => events.push("commands.begin"));
        if (commandAccelerator) shortcuts.delete(commandAccelerator);
        commandAccelerator = key;
        return { ok: true };
      },
      capabilities: () => ({}),
      getHotkeyStatus: () => ({ ok: true, empty: true }),
      getAccelerator: () => commandAccelerator,
      isRecording: () => false,
    },
    "./recordings": {
      startPruning: (_getCfg, onPruned) => {
        events.push("recordings.startPruning");
        recordingsHooks.onPruned = onPruned;
      },
      prune: (cfg, previous) => {
        events.push("recordings.prune");
        recordingsHooks.lastPrune = { cfg, previous };
        return pruned();
      },
    },
    "./history": { list: () => [{ text: "last transcript" }] },
    "./pipeline": {
      getState: () => state,
      isPaletteIdle: () => state === "idle",
      setPaletteGuard() {},
      init: () => events.push("pipeline.init"),
      toggle: () => events.push("pipeline.toggle"),
      pauseToggle: () => events.push("pipeline.pauseToggle"),
      discard: () => events.push("pipeline.discard"),
      retryFailedTake: () => events.push("pipeline.retryFailedTake"),
      stopFromEnter: () => events.push("pipeline.stopFromEnter"),
      onStateChange: (listener) => {
        stateListener = listener;
      },
      onCaptureChange: (listener) => {
        captureListener = listener;
      },
      onSettingsChanged: () => {
        pipelineSettingsChanged += 1;
      },
      onOverlayRendererGone: () => {},
    },
    "./usage": { init: () => {} },
    "./status-file": {
      init: () => events.push("statusFile.init"),
      set: (phase) => events.push(`statusFile.set:${phase}`),
      dispose: () => events.push("statusFile.dispose"),
    },
    "./tray": {
      init: () => events.push("tray.init"),
      refresh: () => {},
      setOpenCommands: (open) => {
        openCommands = open;
      },
      correctLast: () => {
        if (state === "idle") events.push("correct:last transcript");
      },
    },
    "./ipc": {
      init: (opts) => {
        Object.assign(ipcInit, opts);
        events.push("ipc.init");
      },
      startDownload: async (req) => {
        events.push(`download:${req.kind}:${req.modelId}`);
        return { ok: true };
      },
    },
    "./engines": {
      getSttReadiness: (...args) => getSttReadiness(...args),
      getCleanupReadiness: () => cleanupReadiness,
      stop: () => events.push("engines.stop"),
    },
    "./autostart": {
      apply: () => events.push("autostart.apply"),
      reconcile: () => events.push("autostart.reconcile"),
      wasOpenedAtLogin: () => openedAtLogin,
    },
    "./mic-probe": { init: () => events.push("micProbe.init") },
    "./ducking": {
      init: () => events.push("ducking.init"),
      setCapturing: (owner, live) => events.push(`ducking.capture:${owner}:${live}`),
      refresh: () => events.push("ducking.refresh"),
      holding: () => false,
      shutdown: async () => events.push("ducking.shutdown"),
      close: () => events.push("ducking.close"),
      ...ducking,
    },
    "./updates": {
      init: (...args) => {
        events.push("updates.init");
        return updatesInit(...args);
      },
      dispose: () => events.push("updates.dispose"),
      onSettingsChanged: () => updatesSettingsChanged.push(cfg.updates),
      installNow: () => events.push("updates.installNow"),
      installHandedOff: () => updatesHandedOff,
    },
    "./util/logger": {
      init: () => events.push("logger.init"),
      info: () => {},
      warn: (...args) => events.push(`warn:${args.join(" ")}`),
      error: (...args) => events.push(`error:${args.map((a) => a?.message ?? a).join(" ")}`),
      getLogPath: () => logPath,
    },
    "./output/deliver": {
      shouldRepairAtStartup: (opts) => {
        repairChecks.push(opts);
        return false;
      },
      repairPastePermissions: async () => {},
      restorePending: () => false,
      settlePendingRestore: async () => {},
      ...deliver,
    },
    "./output/press-enter": {
      pressEnter: async () => {
        events.push("pressEnter");
        return pressEnter();
      },
    },
    "./engines/host": {
      createHost: () => ({ request: async () => ({ stt: true, cleanup: true }), stop() {} }),
      LOADCHECK_TIMEOUT_MS: 1000,
    },
  };

  const resolved = Object.fromEntries(Object.entries(stubs).map(([spec, exports]) => [resolveFrom(spec), exports]));

  const originalArgv = process.argv;
  process.argv = [...originalArgv.slice(0, 2), ...argv];
  try {
    withStubs(resolved, FRESH, () => require(MAIN));
  } finally {
    // isSmokeTest and startHidden are read at load time.
    process.argv = originalArgv;
  }
  // Let the whenReady().then(...) startup body run.
  await new Promise((resolve) => setImmediate(resolve));
  return {
    events,
    overlayOptions,
    settingsCloseThen,
    appHandlers,
    shortcuts,
    ipcInit,
    openCommands: () => openCommands(),
    recordingsHooks,
    notices,
    permissionHandler: () => permissionHandler,
    changeState: (state) => stateListener(state),
    changeCapture: (live) => captureListener(live),
    cfg,
    powerHandlers,
    repairChecks,
    setPipelineState: (next) => {
      state = next;
    },
    pipelineSettingsChanged: () => pipelineSettingsChanged,
    updatesSettingsChanged,
    // A save from any writer, as settings.save() reports it.
    changeSettings: (previous = cfg, current = cfg) => {
      for (const fn of settingsListeners) fn({ previous, current });
    },
  };
}

const before = (events, a, b) => {
  const ia = events.indexOf(a);
  const ib = events.indexOf(b);
  assert.ok(ia >= 0, `${a} should happen`);
  assert.ok(ib >= 0, `${b} should happen`);
  assert.ok(ia < ib, `${a} should happen before ${b}: ${events.join(", ")}`);
};

test("a second instance that loses the lock exits without starting the app", async () => {
  const { events, appHandlers } = await loadMain({ gotLock: false });
  assert.deepStrictEqual(events, ["requestSingleInstanceLock", "app.exit:0"]);
  assert.deepStrictEqual(Object.keys(appHandlers), [], "no lifecycle handlers are wired");
});

// Debugging switches are for development: a release exits before it takes
// the single-instance lock or opens anything.
test("a packaged build started with a debugging switch exits at once; development runs", async () => {
  for (const launch of [
    { argv: ["--remote-debugging-port=9333"] },
    { argv: ["--hidden", "--", "--remote-debugging-pipe"] },
    { argv: ["--inspect"] },
    { chromiumSwitches: ["remote-debugging-port"] },
  ]) {
    const { events, appHandlers } = await loadMain({ isPackaged: true, ...launch });
    assert.deepStrictEqual(events, ["app.exit:1"], JSON.stringify(launch));
    assert.deepStrictEqual(Object.keys(appHandlers), [], "no lifecycle handlers are wired");
  }
  const dev = await loadMain({ argv: ["--remote-debugging-port=9333"] });
  assert.ok(dev.events.includes("tray.init"), "npm start keeps its debugging switches");
  const plain = await loadMain({ isPackaged: true, argv: ["--hidden"] });
  assert.ok(plain.events.includes("tray.init"));
});

// The default menu's View > Reload and Toggle DevTools stay reachable in a
// packaged build (Alt shows the hidden menu bar): reload drops a correction
// draft with no confirm. Development keeps the default menu.
test("a packaged build replaces the default menu; development keeps it", async () => {
  const packaged = await loadMain({ isPackaged: true });
  const installed = packaged.events.filter((e) => e.startsWith("setApplicationMenu:"));
  assert.strictEqual(installed.length, 1, packaged.events.join(", "));
  assert.match(installed[0], /editMenu/);
  assert.doesNotMatch(installed[0], /viewMenu/);
  const dev = await loadMain();
  assert.ok(!dev.events.some((e) => e.startsWith("setApplicationMenu:")));
});

test("the first instance forwards a second instance's --toggle and --pause", async () => {
  const { events, appHandlers } = await loadMain();
  const secondInstance = appHandlers["second-instance"];
  assert.strictEqual(typeof secondInstance, "function");

  events.length = 0;
  secondInstance({}, ["/opt/Earheart/earheart", "--toggle"]);
  secondInstance({}, ["/opt/Earheart/earheart", "--pause"]);
  // Launched again with no action (e.g. from the app menu): show Settings.
  secondInstance({}, ["/opt/Earheart/earheart"]);
  assert.deepStrictEqual(events, ["pipeline.toggle", "pipeline.pauseToggle", "openSettings"]);
});

// Startup awaits settings.init() (async safeStorage; a keyring may prompt):
// a relaunch in that window must not reach a pipeline, windows or hotkeys
// that aren't wired yet, nor be lost.
test("a second instance launched while settings still load is answered once startup is done", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { events, appHandlers } = await loadMain({ settingsInit: () => gate });
  assert.ok(!events.includes("windows.init"), "startup is waiting on settings");
  appHandlers["second-instance"]({}, ["/opt/Earheart/earheart", "--toggle"]);
  assert.ok(!events.includes("pipeline.toggle"), "nothing runs before the app is wired");

  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(events.filter((e) => e === "pipeline.toggle").length, 1);
  before(events, "windows.init", "pipeline.toggle");
  before(events, `register:${RECORD}`, "pipeline.toggle");
});

test("a save cannot move a dictation hotkey onto the voice command hotkey's key", async () => {
  const { ipcInit, shortcuts } = await loadMain({ commandAccelerator: "CommandOrControl+Alt+K" });
  const results = ipcInit.applyHotkeys(makeCfg({ pauseHotkey: "Alt+CmdOrCtrl+K" }));
  assert.strictEqual(results.pauseHotkey.ok, false);
  assert.match(results.pauseHotkey.error, /already used by the voice command hotkey/);
  assert.ok(shortcuts.has(PAUSE), "pause keeps its binding");
});

// Audit L4: an overlay renderer that keeps dying stops being reloaded, and
// the user is told, with where the details are.
test("an overlay crash loop raises a notice naming the log file", async () => {
  const logPath = "/home/u/.config/Earheart/logs/earheart.log";
  const { overlayOptions, notices } = await loadMain({ logPath });
  assert.strictEqual(overlayOptions.length, 1);
  assert.strictEqual(typeof overlayOptions[0].onOverlayRendererGone, "function");
  const before = notices.length;
  overlayOptions[0].onOverlayCrashLoop();
  const [note] = notices.slice(before);
  assert.strictEqual(note.title, "Earheart: the recording window keeps crashing");
  assert.strictEqual(
    note.body,
    `Earheart stopped reloading it. Press the shortcut to try again. Details are in the log file:\n${logPath}`
  );
});

test("a healthy launch registers both hotkeys and announces ready", async () => {
  const { events, shortcuts, ipcInit, permissionHandler } = await loadMain();

  assert.strictEqual(events[1], "logger.init", "logging starts before anything can fail");
  before(events, "pipeline.init", "ipc.init");
  // The overlay's IPC is registered before the overlay exists (#204).
  before(events, "windows.init", "createOverlay");
  // The palette is set before any window exists, so none paints the wrong one.
  before(events, "appearance.init", "windows.init");
  // No dictionary download from Google's CDN (window-guard.js).
  before(events, "spellchecker:false", "windows.init");
  before(events, "spellchecker-languages:0", "windows.init");
  before(events, "createOverlay", "tray.init");
  before(events, `register:${RECORD}`, "notify:Earheart is ready");
  assert.ok(events.includes(`register:${PAUSE}`));
  assert.ok(events.includes("updates.init"));
  assert.ok(!events.includes("openSettings") && !events.includes("openWizard"));

  // The registered shortcuts drive the pipeline.
  events.length = 0;
  shortcuts.get(RECORD)();
  shortcuts.get(PAUSE)();
  assert.deepStrictEqual(events, ["pipeline.toggle", "pipeline.pauseToggle"]);

  // Settings reads the launch's hotkey status through ipc.
  assert.deepStrictEqual(ipcInit.getHotkeyStatus(), {
    hotkey: { ok: true, accelerator: RECORD },
    pauseHotkey: { ok: true, accelerator: PAUSE },
    discardHotkey: { ok: true, empty: true, accelerator: "" },
    correctHotkey: { ok: true, empty: true, accelerator: "" },
    paletteHotkey: { ok: true, accelerator: "CommandOrControl+Shift+K" },
    commandsHotkey: { ok: true, empty: true },
  });

  // Only the microphone and clipboard writes from app pages are granted.
  const appUrl = pathToFileURL(path.join(__dirname, "../renderer/overlay.html")).href;
  const decide = (permission, requestingUrl = appUrl) => {
    let granted;
    permissionHandler()(
      null,
      permission,
      (ok) => {
        granted = ok;
      },
      { requestingUrl }
    );
    return granted;
  };
  assert.strictEqual(decide("media"), true);
  assert.strictEqual(decide("clipboard-sanitized-write"), true);
  assert.strictEqual(decide("geolocation"), false);
  assert.strictEqual(decide("media", "https://example.com/"), false);
  assert.strictEqual(decide("clipboard-sanitized-write", "https://example.com/"), false);
});

test("discard is armed during a dictation and released on idle", async () => {
  const discardHotkey = "CommandOrControl+Alt+Escape";
  const { events, shortcuts, changeState } = await loadMain({ cfg: makeCfg({ discardHotkey }) });
  assert.ok(!shortcuts.has(discardHotkey), "idle leaves the shortcut available");
  changeState("recording");
  assert.ok(shortcuts.has(discardHotkey));
  events.length = 0;
  shortcuts.get(discardHotkey)();
  assert.deepStrictEqual(events, ["pipeline.discard"]);
  changeState("transcribing");
  assert.ok(shortcuts.has(discardHotkey), "processing remains discardable");
  changeState("idle");
  assert.ok(!shortcuts.has(discardHotkey));
});

// The main link of each overlay key's keyboard route
// (test/helpers/keyboard-routes.js): the key's hotkey setting and its
// `earheart --<flag>` reach the pipeline entry that drives the key, and a
// failed take's flags reach theirs.
test("each overlay key's hotkey and CLI flag, and the failed take's flags, reach their pipeline entry", async () => {
  const { KEYBOARD_ROUTES, PANEL_ROUTES } = require("./helpers/keyboard-routes");
  const accelerators = {};
  for (const route of Object.values(KEYBOARD_ROUTES)) {
    accelerators[route.setting] = `CommandOrControl+Alt+F${Object.keys(accelerators).length + 1}`;
  }
  const { events, shortcuts, appHandlers, changeState } = await loadMain({ cfg: makeCfg(accelerators) });
  changeState("recording"); // discard is held only while a dictation is live
  for (const route of Object.values(KEYBOARD_ROUTES)) {
    events.length = 0;
    shortcuts.get(accelerators[route.setting])();
    assert.deepStrictEqual(events, [`pipeline.${route.entry}`], `the ${route.setting} hotkey`);
    events.length = 0;
    appHandlers["second-instance"]({}, ["/opt/Earheart/earheart", route.flag]);
    assert.deepStrictEqual(events, [`pipeline.${route.entry}`], `earheart ${route.flag}`);
  }
  for (const route of Object.values(PANEL_ROUTES)) {
    events.length = 0;
    appHandlers["second-instance"]({}, ["/opt/Earheart/earheart", route.flag]);
    assert.deepStrictEqual(events, [`pipeline.${route.flagEntry}`], `earheart ${route.flag}`);
  }
});

test("launch logs each rejected shortcut in presentation order", async () => {
  const cfg = makeCfg({ discardHotkey: "F8", correctHotkey: "F9" });
  const keys = ["hotkey", "pauseHotkey", "discardHotkey", "paletteHotkey", "correctHotkey"];
  const { events, ipcInit } = await loadMain({ cfg, occupied: keys.map((key) => cfg[key]) });
  const status = ipcInit.getHotkeyStatus();
  assert.deepStrictEqual(
    events.filter((event) => event.startsWith("warn:")),
    keys.map((key) => `warn:${status[key].error}`)
  );
});

test("a record hotkey that fails to register opens Settings instead of a ready notice", async () => {
  const { events, notices } = await loadMain({ occupied: [RECORD] });
  assert.ok(events.includes("openSettings"), events.join(", "));
  assert.deepStrictEqual(notices, [], "no 'press X to dictate' notice is shown");
  assert.ok(
    events.some((e) => e.startsWith("warn:") && e.includes("Could not register")),
    "the failure is logged"
  );
});

test("a hidden launch with a failed record hotkey shows a notice instead of Settings", async () => {
  const { events, notices } = await loadMain({ argv: ["--hidden"], occupied: [RECORD] });
  assert.ok(!events.includes("openSettings"), "autostart does not pop a window");
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0].title, "Earheart: hotkey not working");
});

test("record and both CLI shortcuts stay in focused setup while the normal pipeline is idle", async () => {
  const { events, shortcuts, appHandlers } = await loadMain({ firstRun: true, wizardFocused: true });
  events.length = 0;
  shortcuts.get(RECORD)();
  appHandlers["second-instance"]({}, ["earheart", "--tap"]);
  appHandlers["second-instance"]({}, ["earheart", "--toggle"]);
  assert.deepStrictEqual(events, ["wizard.press", "wizard.press", "wizard.toggle"]);
});

test("a first run opens the setup wizard", async () => {
  const { events } = await loadMain({ firstRun: true });
  assert.ok(events.includes("openWizard"));
  assert.ok(!events.includes("openSettings"));
});

test("hotkeys still register when updates.init throws", async () => {
  const { events, shortcuts } = await loadMain({
    updatesInit: () => {
      throw new Error("EACCES: permission denied");
    },
  });
  assert.ok(shortcuts.has(RECORD), `record hotkey registered: ${events.join(", ")}`);
  assert.ok(shortcuts.has(PAUSE), "pause hotkey registered");
  assert.ok(events.includes("notify:Earheart is ready"), "startup still announces");
  assert.ok(
    events.some((e) => e.startsWith("warn:") && e.includes("EACCES")),
    "the update failure is logged"
  );
});

// A throw part-way through startup used to escape as an unhandled rejection
// (logged, nothing more): the app stayed up with no hotkeys, no tray and no
// word to the user.
test("a startup failure is logged, shown with the log path, and the app exits", async () => {
  const { events } = await loadMain({
    windowsInit: () => {
      throw new Error("boom: overlay preload missing");
    },
  });
  assert.ok(!events.includes("tray.init"), "startup stopped at the failure");
  assert.ok(
    events.some((e) => e.startsWith("error:") && e.includes("boom: overlay preload missing")),
    `the failure is logged: ${events.join(", ")}`
  );
  const box = events.find((e) => e.startsWith("errorBox:"));
  assert.ok(box, "the user is told");
  assert.ok(box.includes("boom: overlay preload missing"), box);
  assert.ok(box.includes("/home/u/.config/Earheart/logs/earheart.log"), "the dialog names the log file");
  before(events, box, "app.exit:1");
  // Whatever did register is released before the (blocking) dialog.
  before(events, "unregisterAll", box);
});

// Once the tray and the hotkeys exist the app can dictate; a failure in what
// is left (notices, downloads) is reported without taking that away.
test("a startup failure after the hotkeys keeps the app up and says so in a notice", async () => {
  const { events, shortcuts, notices } = await loadMain({
    getSttReadiness: () => {
      throw new Error("models dir unreadable");
    },
  });
  assert.ok(shortcuts.has(RECORD), "the record hotkey stays registered");
  assert.ok(events.includes("tray.init"));
  assert.ok(!events.some((e) => e.startsWith("app.exit") || e.startsWith("errorBox:")), events.join(", "));
  assert.ok(events.some((e) => e.startsWith("error:") && e.includes("models dir unreadable")));
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0].title, "Earheart: startup incomplete");
  assert.match(notices[0].body, /models dir unreadable/);
  assert.match(notices[0].body, /earheart\.log/);
});

// The app that stays up must keep answering `earheart --toggle` and friends:
// on Wayland without the shortcuts portal they are the hotkeys.
test("after a late startup failure, second-instance launches are still answered", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { events, appHandlers } = await loadMain({
    settingsInit: () => gate,
    getSttReadiness: () => {
      throw new Error("models dir unreadable");
    },
  });
  // One arrives while startup is still under way...
  appHandlers["second-instance"]({}, ["/opt/Earheart/earheart", "--pause"]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(events.some((e) => e.startsWith("error:") && e.includes("models dir unreadable")));
  assert.deepStrictEqual(
    events.filter((e) => e === "pipeline.pauseToggle"),
    ["pipeline.pauseToggle"],
    "the queued launch is answered"
  );
  // ...and one after the failure.
  events.length = 0;
  appHandlers["second-instance"]({}, ["/opt/Earheart/earheart", "--toggle"]);
  assert.deepStrictEqual(events, ["pipeline.toggle"]);
});

test("a startup failure in a smoke test exits non-zero without a blocking dialog", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
  const { events } = await loadMain({
    argv: ["--smoke-test"],
    windowsInit: () => {
      throw new Error("boom");
    },
  });
  assert.ok(!events.some((e) => e.startsWith("errorBox:")), "CI has nobody to click OK");
  assert.ok(events.includes("app.exit:1"), events.join(", "));
  assert.ok(
    errors.some((line) => line.includes("startup failed") && line.includes("boom")),
    errors.join("\n")
  );
});

// macOS ignores the login item's --hidden argument; Electron reports a login
// launch through getLoginItemSettings().wasOpenedAtLogin instead.
test("a macOS login launch counts as hidden: no ready notice, no permission repair", async () => {
  const { events, repairChecks } = await loadMain({ openedAtLogin: true });
  assert.ok(!events.includes("notify:Earheart is ready"), events.join(", "));
  assert.strictEqual(repairChecks.length, 1);
  assert.strictEqual(repairChecks[0].hidden, true);

  const visible = await loadMain();
  assert.ok(visible.events.includes("notify:Earheart is ready"));
  assert.strictEqual(visible.repairChecks[0].hidden, false);
});

test("a smoke-test launch skips updates and notices, then quits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));
  const { events, shortcuts } = await loadMain({ argv: ["--smoke-test"] });

  assert.ok(!events.includes("updates.init"), "no update checks in CI");
  assert.ok(shortcuts.has(RECORD), "hotkeys are still exercised");
  assert.ok(!events.some((e) => e.startsWith("notify:") || e === "openSettings" || e === "openWizard"));
  assert.ok(!events.includes("app.quit"));

  t.mock.timers.tick(1500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(events.includes("app.quit"));
  // CI greps for this exact line.
  assert.ok(logged.includes("[earheart] smoke test OK"), logged.join("\n"));
});

test("quitting destroys the overlay, then releases hotkeys, engines, updates and the volume tool", async () => {
  const { events, appHandlers } = await loadMain();

  // A tray app stays alive with every window closed.
  events.length = 0;
  appHandlers["window-all-closed"]();
  assert.deepStrictEqual(events, []);

  appHandlers["before-quit"]();
  appHandlers["will-quit"]();
  assert.deepStrictEqual(events, [
    "destroyOverlay",
    "unregisterAll",
    "engines.stop",
    "updates.dispose",
    "ducking.close",
    "statusFile.dispose",
  ]);
});

test("the Stream Deck status file starts with the current phase and follows every change", async () => {
  const { events, changeState } = await loadMain({ pipelineState: "processing" });
  const at = events.indexOf("statusFile.init");
  assert.ok(at >= 0, "statusFile.init should happen");
  assert.equal(events[at + 1], "statusFile.set:processing");
  events.length = 0;
  changeState("recording");
  changeState("idle");
  assert.deepStrictEqual(
    events.filter((e) => e.startsWith("statusFile.")),
    ["statusFile.set:recording", "statusFile.set:idle"]
  );
});

test("the pipeline's capture signal drives ducking, and saving settings refreshes it", async () => {
  const { events, changeCapture, changeSettings, cfg } = await loadMain();
  assert.ok(events.includes("ducking.init"));
  events.length = 0;
  changeCapture(true);
  changeCapture(false);
  changeSettings({ ...cfg, recordings: { keep: true } }, cfg);
  // A save also applies kept-recording limits (#343) before ducking refreshes.
  assert.deepStrictEqual(events, [
    "ducking.capture:dictation:true",
    "ducking.capture:dictation:false",
    "recordings.prune",
    "ducking.refresh",
  ]);
});

test("quitting while other audio is lowered waits for the restore, then quits again", async () => {
  let holding = true;
  let finish;
  const { events, appHandlers } = await loadMain({
    ducking: {
      holding: () => holding,
      shutdown: (ms) => {
        events.push(`ducking.shutdown:${ms}`);
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
  });
  events.length = 0;
  let prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, true, "the first quit waits for the restore");
  assert.deepStrictEqual(events, ["destroyOverlay", "ducking.shutdown:2000"]);
  holding = false;
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(events.slice(-1), ["app.quit"]);
  // The second pass finds nothing held and lets the quit through.
  prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, false);
});

// Quitting inside a paste's 1 s restore window left the transcript on the
// clipboard (and on X11 without a clipboard manager, no clipboard at all).
test("quitting inside a paste's restore window puts the clipboard back first, then quits", async () => {
  let pending = true;
  let finish;
  const { events, appHandlers } = await loadMain({
    deliver: {
      restorePending: () => pending,
      settlePendingRestore: () => {
        events.push("deliver.settle");
        pending = false;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
  });
  events.length = 0;
  let prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, true, "the first quit waits for the restore");
  assert.deepStrictEqual(events, ["destroyOverlay", "deliver.settle"]);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(events.slice(-1), ["app.quit"]);
  prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, false, "the second pass lets the quit through");
});

test("a clipboard restore that never settles holds the quit only briefly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pending = true;
  const { events, appHandlers } = await loadMain({
    deliver: {
      restorePending: () => pending,
      settlePendingRestore: () => {
        pending = false;
        return new Promise(() => {});
      },
    },
  });
  events.length = 0;
  appHandlers["before-quit"]({ preventDefault() {} });
  assert.ok(!events.includes("app.quit"));
  t.mock.timers.tick(1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(events.slice(-1), ["app.quit"]);
});

test("correction hotkey and desktop command open the latest saved transcript only when idle", async () => {
  const key = "CommandOrControl+Alt+C";
  for (const pipelineState of ["idle", "recording", "processing"]) {
    const { shortcuts, appHandlers, events, ipcInit } = await loadMain({
      cfg: makeCfg({ correctHotkey: key }),
      pipelineState,
    });
    events.length = 0;
    shortcuts.get(key)();
    appHandlers["second-instance"]({}, ["earheart", "--correct-last"]);
    assert.deepStrictEqual(
      events,
      pipelineState === "idle" ? ["correct:last transcript", "correct:last transcript"] : []
    );
    assert.strictEqual(ipcInit.canCorrect(), pipelineState === "idle");
    assert.strictEqual(ipcInit.canCopy(), pipelineState !== "processing");
  }
});

test("cancelling quit with an uncopied correction keeps the recording overlay alive", async () => {
  const { events, appHandlers } = await loadMain({ canCloseCorrection: false });
  events.length = 0;
  let prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, true);
  assert.deepStrictEqual(events, []);
});

test("quitting with unsaved Settings edits holds the quit, keeps the overlay, and quits once the page closes Settings", async () => {
  const { events, appHandlers, settingsCloseThen } = await loadMain({ canCloseSettings: false });
  events.length = 0;
  let prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, true);
  assert.deepStrictEqual(events, [], "the overlay stays while Settings asks");
  settingsCloseThen.at(-1)();
  assert.deepStrictEqual(events, ["app.quit"]);
});

test("an update install with unsaved Settings edits waits for the page's answer, then starts again", async () => {
  let callbacks = null;
  const { events, settingsCloseThen } = await loadMain({
    canCloseSettings: false,
    updatesInit: (cb) => {
      callbacks = cb;
    },
  });
  events.length = 0;
  assert.strictEqual(callbacks.confirmInstall(), false);
  assert.deepStrictEqual(events, ["closeCorrection"], "only the (clean) correction editor closed");
  settingsCloseThen.at(-1)(); // the page saved or discarded, and closed Settings
  assert.deepStrictEqual(events.slice(-1), ["updates.installNow"]);
});

test("an update install asks about an uncopied correction first, then closes the editor so quit does not ask again", async () => {
  for (const canCloseCorrection of [false, true]) {
    let callbacks = null;
    const { events } = await loadMain({
      canCloseCorrection,
      updatesInit: (cb) => {
        callbacks = cb;
      },
    });
    events.length = 0;
    assert.strictEqual(callbacks.confirmInstall(), canCloseCorrection);
    assert.deepStrictEqual(events, canCloseCorrection ? ["closeCorrection"] : [], "a kept draft keeps its editor");
  }
});

// Review C6: right before the installer or swap script starts, a correction
// edited since confirmInstall is asked about again; kept, the hand-off waits.
test("an update hand-off asks about a correction edited since, and closes the editor once agreed", async () => {
  for (const canCloseCorrection of [false, true]) {
    let callbacks = null;
    const { events } = await loadMain({
      canCloseCorrection,
      updatesInit: (cb) => {
        callbacks = cb;
      },
    });
    events.length = 0;
    assert.strictEqual(callbacks.confirmHandoff(), canCloseCorrection);
    assert.deepStrictEqual(events, canCloseCorrection ? ["closeCorrection"] : [], "a kept draft keeps its editor");
  }
});

// Once the installer runs, a quit that a window cancels would leave it racing
// the live app (Windows) or the update stuck at "installing" (macOS).
test("once the installer is handed off, a correction draft can't cancel the quit", async () => {
  const { events, appHandlers } = await loadMain({ canCloseCorrection: false, updatesHandedOff: true });
  events.length = 0;
  let prevented = false;
  appHandlers["before-quit"]({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.strictEqual(prevented, false);
  assert.deepStrictEqual(events.slice(0, 2), ["discardCorrection", "destroyOverlay"]);
});

// Kept recordings (#343): a settings save applies the new limits (a lowered
// one once it settles: recordings.prune gets the previous settings to tell),
// and when that removes recordings History redraws — keeping its page — so one
// that was playing stops instead of playing on with stale buttons (review b-4).
test("a settings save that prunes kept recordings tells History, as an update", async () => {
  let removed = [];
  const { events, changeSettings, cfg, recordingsHooks } = await loadMain({ pruned: () => removed });
  assert.ok(events.includes("recordings.startPruning"));
  const sent = () => events.filter((e) => e.startsWith("settings:history:changed"));
  const limitsChange = () => changeSettings({ ...cfg, recordings: { maxAgeDays: 99 } }, cfg);

  changeSettings();
  assert.ok(!events.includes("recordings.prune"), "a save that leaves the limits alone doesn't prune");
  limitsChange();
  assert.ok(events.includes("recordings.prune"), "new limits apply on save");
  assert.deepStrictEqual(
    recordingsHooks.lastPrune,
    { cfg, previous: { ...cfg, recordings: { maxAgeDays: 99 } } },
    "the prune is told the limits before the save"
  );
  assert.deepStrictEqual(sent(), [], "nothing removed, nothing to redraw");

  removed = ["2b0e0a46-2c3f-4b5e-9f00-0123456789ab"];
  limitsChange();
  assert.deepStrictEqual(sent(), ['settings:history:changed:{"updated":true}']);

  // The startup/hourly prune's redraw is an update too.
  const before = sent().length;
  recordingsHooks.onPruned();
  assert.deepStrictEqual(sent().slice(before), ['settings:history:changed:{"updated":true}'], "exactly one new event");
});

// #353: wake.init() is wired with the real powerMonitor and reads the pipeline at
// wake time. main.js passes no platform, so wake.js reads process.platform.
function onPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("darwin: waking re-joins the overlay after it is created, deferred while a dictation runs", async (t) => {
  onPlatform(t, "darwin");
  const { events, powerHandlers, setPipelineState } = await loadMain();
  before(events, "createOverlay", "powerMonitor.on:resume");
  before(events, "createOverlay", "powerMonitor.on:unlock-screen");
  events.length = 0;
  powerHandlers.resume();
  powerHandlers["unlock-screen"]();
  setPipelineState("recording");
  powerHandlers.resume();
  setPipelineState("processing");
  powerHandlers["unlock-screen"]();
  assert.deepStrictEqual(events, [
    'rejoin:resume:{"deferOnly":false}',
    'rejoin:unlock-screen:{"deferOnly":false}',
    'rejoin:resume:{"deferOnly":true}',
    'rejoin:unlock-screen:{"deferOnly":true}',
  ]);
});

for (const platform of ["linux", "win32"]) {
  test(`${platform}: no wake listener is registered`, async (t) => {
    onPlatform(t, platform);
    const { events, powerHandlers } = await loadMain();
    assert.deepStrictEqual(
      events.filter((e) => e.startsWith("powerMonitor")),
      []
    );
    assert.deepStrictEqual(Object.keys(powerHandlers), []);
  });
}

test("palette hotkey, tray and second instance share the singleton and busy gate", async () => {
  for (const pipelineState of ["idle", "recording", "processing"]) {
    const rig = await loadMain({ pipelineState });
    rig.events.length = 0;
    rig.shortcuts.get("CommandOrControl+Shift+K")();
    rig.openCommands();
    rig.appHandlers["second-instance"]({}, ["earheart", "--palette"]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rig.events.filter((e) => e === "palette.create").length, pipelineState === "idle" ? 1 : 0);
    assert.equal(rig.events.filter((e) => e === "palette.show").length, pipelineState === "idle" ? 1 : 0);
    assert.ok(!rig.events.includes("pipeline.toggle"));
  }
});
test("cold --palette opens Commands for a returning user; first-run setup wins", async () => {
  for (const firstRun of [false, true]) {
    const rig = await loadMain({ argv: ["--palette"], firstRun });
    assert.equal(rig.events.includes("palette.show"), !firstRun);
    if (firstRun) {
      rig.appHandlers["second-instance"]({}, ["earheart", "--palette"]);
      assert.ok(!rig.events.includes("palette.create"));
    }
  }
});

test("Commands refusal never opens Settings without notification support", async () => {
  for (const options of [{ pipelineState: "recording" }, { pipelineState: "processing" }, { firstRun: true }]) {
    // Keep the real palette and notifier wired by main; disregard startup's
    // separate setup notices before triggering each Commands entry point.
    const rig = await loadMain({ ...options, notificationsSupported: false });
    rig.events.length = 0;
    rig.shortcuts.get("CommandOrControl+Shift+K")();
    rig.openCommands();
    rig.appHandlers["second-instance"]({}, ["earheart", "--palette"]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(rig.events, [], JSON.stringify(options));
  }
});

test("enter-to-stop holds Enter only for a live capture and stops once (#338)", async () => {
  const { events, shortcuts, changeState, changeCapture, setPipelineState } = await loadMain({
    cfg: makeCfg({ enterToStop: true }),
  });
  assert.ok(!shortcuts.has("Enter"), "idle: Enter is the user's");

  setPipelineState("recording");
  changeState("recording");
  assert.ok(!shortcuts.has("Enter"), "recording but the mic is not live yet (early Enter)");

  changeCapture(true);
  assert.ok(shortcuts.has("Enter"), "capturing");
  changeCapture(false);
  assert.ok(!shortcuts.has("Enter"), "paused: normal Enter");
  changeCapture(true);

  events.length = 0;
  shortcuts.get("Enter")();
  assert.ok(!shortcuts.has("Enter"), "released as the stop is requested");
  assert.deepStrictEqual(
    events.filter((e) => e.startsWith("pipeline.stop")),
    ["pipeline.stopFromEnter"]
  );

  changeCapture(true); // a settings save or resume must not re-arm a spent take
  assert.ok(!shortcuts.has("Enter"));

  setPipelineState("idle");
  changeCapture(false);
  changeState("idle");
  setPipelineState("recording");
  changeState("recording");
  changeCapture(true);
  assert.ok(shortcuts.has("Enter"), "the next take gets its own Enter");
  setPipelineState("idle");
  changeState("idle");
  assert.ok(!shortcuts.has("Enter"), "every terminal state releases it");
});

test("enter-to-stop stays off by default and follows the setting while a take is live (#338)", async () => {
  const { shortcuts, changeState, changeCapture, setPipelineState, cfg, changeSettings } = await loadMain();
  setPipelineState("recording");
  changeState("recording");
  changeCapture(true);
  assert.ok(!shortcuts.has("Enter"), "default off");

  cfg.enterToStop = true;
  changeSettings();
  assert.ok(shortcuts.has("Enter"), "turned on mid-take");
  cfg.enterToStop = false;
  changeSettings();
  assert.ok(!shortcuts.has("Enter"), "turned off mid-take");
});

test("enter-to-stop yields when Enter is a configured hotkey (#338)", async () => {
  const { shortcuts, changeState, changeCapture, setPipelineState } = await loadMain({
    cfg: makeCfg({ enterToStop: true, pauseHotkey: "Enter" }),
  });
  setPipelineState("recording");
  changeState("recording");
  changeCapture(true);
  assert.notStrictEqual(shortcuts.get("Enter"), undefined, "the pause hotkey holds it");
  assert.strictEqual(shortcuts.size >= 1, true);
});

test("saving Enter as the voice command hotkey mid-take hands Enter to it", async () => {
  const { shortcuts, changeState, changeCapture, setPipelineState, cfg, changeSettings, events } = await loadMain({
    cfg: makeCfg({ enterToStop: true }),
    bindCommandHotkey: true,
  });
  setPipelineState("recording");
  changeState("recording");
  changeCapture(true);
  assert.ok(shortcuts.has("Enter"), "enter-to-stop holds Enter");

  const toEnter = { ...cfg, commands: { ...cfg.commands, hotkey: "Enter" } };
  changeSettings(cfg, toEnter);
  Object.assign(cfg, toEnter);
  events.length = 0;
  shortcuts.get("Enter")();
  assert.deepStrictEqual(
    events.filter((e) => e === "commands.begin" || e === "pipeline.stopFromEnter"),
    ["commands.begin"],
    "Enter now starts a command, not a stop"
  );

  // Moving the command key off Enter gives Enter-to-stop its grab back.
  const moved = { ...cfg, commands: { ...cfg.commands, hotkey: "CommandOrControl+Alt+V" } };
  changeSettings(cfg, moved);
  Object.assign(cfg, moved);
  events.length = 0;
  shortcuts.get("Enter")();
  assert.deepStrictEqual(
    events.filter((e) => e === "commands.begin" || e === "pipeline.stopFromEnter"),
    ["pipeline.stopFromEnter"]
  );
});

// A selected built-in model missing at launch downloads through ipc's shared
// registry (so Settings shows and cancels it): speech first, then cleanup.
test("a launch with selected models missing downloads them, speech first, and says so", async () => {
  const sttMissing = { ok: false, reason: "missing", modelId: "parakeet", label: "Parakeet" };
  const cleanupMissing = { ok: false, reason: "missing", modelId: "granite", label: "Granite" };
  const { events } = await loadMain({
    sttReadiness: sttMissing,
    cleanupReadiness: cleanupMissing,
    cfg: makeCfg({
      stt: { engine: "builtin", builtin: { model: "parakeet" } },
      cleanup: { enabled: true, engine: "builtin", builtin: { model: "granite" } },
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(events.includes("notify:Earheart: downloading the speech model"), events.join(", "));
  before(events, "download:stt:parakeet", "download:cleanup:granite");
  before(events, "download:stt:parakeet", "notify:Earheart is ready");
});

test("first run and the smoke test never start a launch-time download", async (t) => {
  const missing = { sttReadiness: { ok: false, reason: "missing", modelId: "parakeet", label: "Parakeet" } };
  const first = await loadMain({ firstRun: true, ...missing });
  assert.ok(!first.events.some((e) => e.startsWith("download:")), first.events.join(", "));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const smoke = await loadMain({ argv: ["--smoke-test"], ...missing });
  assert.ok(!smoke.events.some((e) => e.startsWith("download:")), smoke.events.join(", "));
});

test("the statistics launcher opens Usage on cold and second-instance launches", async () => {
  const { events, appHandlers } = await loadMain({ argv: ["--stats"] });
  assert.ok(events.includes("openUsage"));
  events.length = 0;
  appHandlers["second-instance"]({}, ["earheart", "--stats"]);
  assert.deepEqual(events, ["openUsage"]);
});

test("earheart --enter presses Enter unless a take is processing, and a failure is only logged", async () => {
  for (const pipelineState of ["idle", "recording", "processing"]) {
    const { events, appHandlers } = await loadMain({ pipelineState });
    events.length = 0;
    appHandlers["second-instance"]({}, ["earheart", "--enter"]);
    await new Promise((resolve) => setImmediate(resolve));
    // Processing: the paste hasn't landed, so Enter would send without it.
    // Never Settings: that is the fallback for a flag main doesn't know.
    assert.deepEqual(events, pipelineState === "processing" ? [] : ["pressEnter"], pipelineState);
  }
  const { events, appHandlers } = await loadMain({
    pressEnter: async () => {
      throw new Error("No keystroke tool found");
    },
  });
  events.length = 0;
  appHandlers["second-instance"]({}, ["earheart", "--enter"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["pressEnter", "warn:--enter failed: No keystroke tool found"]);
});

// M6: main's reactions hang off settings.onChanged, so a writer outside the
// form commit path can't skip them. Removing the selected custom cleanup model
// (main/ipc/models.js) switches the selection; the pipeline must hear it.
test("a settings change from any writer reaches the pipeline, the hotkeys and ducking", async () => {
  const { events, changeSettings, cfg, pipelineSettingsChanged } = await loadMain();
  events.length = 0;
  const before = pipelineSettingsChanged();
  const custom = { ...cfg, cleanup: { ...cfg.cleanup, builtin: { model: "custom-acme-foo-q4-k-m" } } };
  changeSettings(custom, cfg);
  assert.strictEqual(pipelineSettingsChanged(), before + 1);
  assert.ok(events.includes("ducking.refresh"), events.join(", "));
});

test("only a change to the update preferences re-arms the updater", async () => {
  const { changeSettings, cfg, updatesSettingsChanged } = await loadMain();
  updatesSettingsChanged.length = 0;
  const bookkeeping = { ...cfg, updates: { ...cfg.updates, lastSeenVersion: "0.0.1" } };
  changeSettings(bookkeeping, cfg);
  assert.strictEqual(
    updatesSettingsChanged.length,
    0,
    "the updater's own bookkeeping save doesn't restart its schedule"
  );
  changeSettings({ ...cfg, updates: { ...cfg.updates, autoCheck: !cfg.updates?.autoCheck } }, cfg);
  assert.strictEqual(updatesSettingsChanged.length, 1);
});

// An unusable settings.json was moved aside and startup used defaults: the
// user is told, with where the old file is, instead of finding it gone.
test("a settings file moved aside at load is announced with its backup path", async () => {
  const backup = "/home/u/.config/Earheart/settings.json.corrupt-1";
  const { notices } = await loadMain({ loadProblem: { reason: "corrupt", backup } });
  assert.ok(
    notices.some((note) => note.body?.includes(backup)),
    JSON.stringify(notices)
  );
  const quiet = await loadMain();
  assert.ok(
    !quiet.notices.some((note) => /settings could not be read/.test(note.title)),
    JSON.stringify(quiet.notices)
  );
});

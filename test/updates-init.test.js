// Startup behaviour of main/updates.js init() against the real settings module.
//
// init() runs in main.js before the hotkeys register, so anything it throws
// leaves the app with no hotkeys. This loads the real updates.js + settings.js
// with Electron and the window/pipeline neighbours stubbed (the require.cache
// pattern of ipc-models.test.js) and a temp userData directory.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { withStubs } = require("./helpers/stub-modules");
const { SCHEMA_VERSION } = require("../main/settings-schema");

const updatesPath = require.resolve("../main/updates");
const settingsPath = require.resolve("../main/settings");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(updatesPath)] });

// The real feed helpers, except that any latest*.yml "parses" to `latest`.
function feedWith(latest) {
  const real = require("../main/services/update-feed");
  return {
    ...real,
    parseLatestYml: () => ({ version: latest, path: `Earheart-${latest}.AppImage`, sha512: "x" }),
  };
}

function loadUpdates(t, { stored, latest = "0.0.1", feedUrl, fetchFails = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-updates-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, "userData");
  const appPath = path.join(root, "app"); // no CHANGELOG.md: no notes to show
  fs.mkdirSync(userData);
  fs.mkdirSync(appPath);
  const file = path.join(userData, "settings.json");
  if (stored) fs.writeFileSync(file, JSON.stringify(stored));

  const warnings = [];
  const fetches = [];
  const stubs = {
    [resolveFrom("electron")]: {
      app: {
        getPath: (name) => (name === "userData" ? userData : root),
        getVersion: () => "0.35.1",
        getAppPath: () => appPath,
        isPackaged: false,
      },
      Notification: class {},
      shell: {},
    },
    [resolveFrom("./windows")]: {
      broadcast() {},
      sendToOverlay() {},
      setOverlayPinned() {},
      hideOverlay() {},
      showOverlay() {},
    },
    [resolveFrom("./services/update-feed")]: feedWith(latest),
    [resolveFrom("./pipeline")]: { onStateChange() {}, getState: () => "idle" },
    [resolveFrom("./services/update-fetch")]: {
      fetchUpdateText: async (url) => {
        fetches.push(url);
        if (fetchFails) throw new Error("offline");
        return "";
      },
    },
    [resolveFrom("./util/mac-signature")]: { async verifyMacSignature() {} },
    [resolveFrom("./engines/registry")]: {
      DEFAULT_STT_MODEL: "stt-default",
      DEFAULT_CLEANUP_MODEL: "cleanup-default",
    },
    [resolveFrom("./util/logger")]: {
      info() {},
      warn: (...args) => warnings.push(args.join(" ")),
      error() {},
    },
  };

  let updates;
  let settings;
  withStubs(stubs, [updatesPath, settingsPath], () => {
    settings = require(settingsPath);
    updates = require(updatesPath);
  });
  const feed = process.env.EARHEART_UPDATE_FEED;
  // A dev install checks only against a test feed; without one, no checks.
  if (feedUrl) process.env.EARHEART_UPDATE_FEED = feedUrl;
  else delete process.env.EARHEART_UPDATE_FEED;
  t.after(() => {
    updates.dispose();
    if (feed !== undefined) process.env.EARHEART_UPDATE_FEED = feed;
    else delete process.env.EARHEART_UPDATE_FEED;
  });
  const readFile = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null);
  return { updates, settings, warnings, readFile, fetches };
}

// Current-format files, so loading them writes nothing (an older format is
// written back once at the new schema version).
const existingProfile = {
  schemaVersion: SCHEMA_VERSION,
  overlay: { x: 10, y: 20 },
  updates: { lastSeenVersion: "0.34.0", skippedVersion: "0.33.0" },
};

const fullProfile = {
  schemaVersion: SCHEMA_VERSION,
  hotkey: "CommandOrControl+Alt+X",
  overlay: { x: 10, y: 20 },
  updates: { remind: true, skippedVersion: "", lastSeenVersion: "0.35.1" },
};

// #190: armWhatsNew's save was unguarded, so EACCES/ENOSPC/EPERM on the first
// launch after an update aborted startup before the hotkeys registered.
test("init() survives a failing last-seen-version save", (t) => {
  const { updates, settings, warnings, readFile } = loadUpdates(t, { stored: existingProfile });

  const originalRename = fs.renameSync;
  fs.renameSync = () => {
    const err = new Error("EACCES: permission denied");
    err.code = "EACCES";
    throw err;
  };
  try {
    assert.doesNotThrow(() => updates.init({}));
  } finally {
    fs.renameSync = originalRename;
  }

  assert.strictEqual(readFile().updates.lastSeenVersion, "0.34.0");
  assert.strictEqual(settings.get().updates.lastSeenVersion, "0.34.0");
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /EACCES/);
});

test("init() records the running version and keeps the rest of the file", (t) => {
  const { updates, warnings, readFile } = loadUpdates(t, { stored: existingProfile });

  updates.init({});

  const disk = readFile();
  assert.strictEqual(disk.updates.lastSeenVersion, "0.35.1");
  assert.strictEqual(disk.updates.skippedVersion, "0.33.0");
  assert.deepStrictEqual(disk.overlay, { x: 10, y: 20 });
  assert.deepStrictEqual(warnings, []);
});

test("init() on a fresh profile does not create the settings file", (t) => {
  const { updates, readFile } = loadUpdates(t);

  updates.init({});

  assert.strictEqual(readFile(), null);
});

// #190 sweep: stopReminding and skipVersion edited a get() result before
// saving. They spread-save now; a partial save object would let
// deepMerge(DEFAULTS, …) reset every omitted key (overlay, hotkey, keys).
test("stopReminding saves remind: false and keeps the rest of the file", (t) => {
  const { updates, settings, readFile } = loadUpdates(t, { stored: fullProfile });
  updates.init({});

  updates.stopReminding();

  const disk = readFile();
  assert.strictEqual(disk.updates.remind, false);
  assert.strictEqual(disk.hotkey, fullProfile.hotkey);
  assert.deepStrictEqual(disk.overlay, fullProfile.overlay);
  assert.strictEqual(disk.updates.lastSeenVersion, "0.35.1");
  assert.deepStrictEqual(settings.get(), disk);
});

test("skipVersion saves the offered version and keeps the rest of the file", async (t) => {
  const { updates, settings, readFile } = loadUpdates(t, { stored: fullProfile, latest: "0.36.0" });
  updates.init({});
  await updates.check({ manual: true });
  assert.strictEqual(updates.getState().latest, "0.36.0");

  updates.skipVersion();

  const disk = readFile();
  assert.strictEqual(disk.updates.skippedVersion, "0.36.0");
  assert.strictEqual(disk.updates.remind, true);
  assert.strictEqual(disk.hotkey, fullProfile.hotkey);
  assert.deepStrictEqual(disk.overlay, fullProfile.overlay);
  assert.deepStrictEqual(settings.get(), disk);
});

test("skipVersion with nothing on offer leaves the file alone", (t) => {
  const { updates, readFile } = loadUpdates(t, { stored: fullProfile });
  updates.init({});
  const before = readFile();

  updates.skipVersion();

  assert.deepStrictEqual(readFile(), before);
});

// --- weekly automatic checks -------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 5, 12);

// Let check()'s awaited fetch and saves settle under mocked timers.
const settle = () => new Promise((resolve) => setImmediate(resolve));

function weeklyCheck(t, { lastCheckedAt, fetchFails = false } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  const stored = {
    ...fullProfile,
    updates: { ...fullProfile.updates, ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }) },
  };
  const loaded = loadUpdates(t, { stored, feedUrl: "file:///earheart-test-feed", fetchFails });
  loaded.updates.init();
  return loaded;
}

test("a launch checks for updates when no check has run yet, and stamps it", async (t) => {
  const { fetches, settings } = weeklyCheck(t);
  t.mock.timers.tick(10_000);
  await settle();
  assert.strictEqual(fetches.length, 1);
  assert.strictEqual(settings.get().updates.lastCheckedAt, NOW + 10_000);
});

test("a launch inside the week does not check again", async (t) => {
  const { fetches } = weeklyCheck(t, { lastCheckedAt: NOW - 6 * DAY_MS });
  t.mock.timers.tick(10_000);
  await settle();
  assert.strictEqual(fetches.length, 0);
});

test("a running app checks once the week since the last check is up", async (t) => {
  const { fetches } = weeklyCheck(t, { lastCheckedAt: NOW - 6 * DAY_MS });
  t.mock.timers.tick(10_000);
  await settle();
  assert.strictEqual(fetches.length, 0);
  t.mock.timers.tick(DAY_MS);
  await settle();
  assert.strictEqual(fetches.length, 1);
});

test("a last check stamped in the future (clock set back) counts as due", async (t) => {
  const { fetches } = weeklyCheck(t, { lastCheckedAt: NOW + 30 * DAY_MS });
  t.mock.timers.tick(10_000);
  await settle();
  assert.strictEqual(fetches.length, 1);
});

test("a failed check is not stamped, so the next poll tries again", async (t) => {
  const { fetches, settings } = weeklyCheck(t, { lastCheckedAt: NOW - 8 * DAY_MS, fetchFails: true });
  t.mock.timers.tick(10_000);
  await settle();
  assert.strictEqual(fetches.length, 1);
  assert.strictEqual(settings.get().updates.lastCheckedAt, NOW - 8 * DAY_MS);
  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await settle();
  assert.strictEqual(fetches.length, 2);
});

test("a manual check ignores the weekly gate and stamps", async (t) => {
  const { fetches, settings, updates } = weeklyCheck(t, { lastCheckedAt: NOW - DAY_MS });
  await updates.check({ manual: true });
  assert.strictEqual(fetches.length, 1);
  assert.strictEqual(settings.get().updates.lastCheckedAt, NOW);
});

test("automatic checks stay off when the user turned them off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  const stored = { ...fullProfile, updates: { ...fullProfile.updates, autoCheck: false } };
  const { fetches, updates } = loadUpdates(t, { stored, feedUrl: "file:///earheart-test-feed" });
  updates.init();
  t.mock.timers.tick(30 * DAY_MS);
  await settle();
  assert.strictEqual(fetches.length, 0);
});

test("a check whose time can't be saved still completes", async (t) => {
  const { updates, warnings } = weeklyCheck(t);
  const originalRename = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  t.after(() => {
    fs.renameSync = originalRename;
  });
  await updates.check({ manual: true });
  assert.notStrictEqual(updates.getState().status, "error");
  assert.ok(warnings.some((w) => w.includes("could not record the update check time")));
});

test("a check time that can't be saved still holds off checks for the week", async (t) => {
  const { fetches, warnings } = weeklyCheck(t);
  const originalRename = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  t.after(() => {
    fs.renameSync = originalRename;
  });
  t.mock.timers.tick(10_000);
  await settle();
  assert.strictEqual(fetches.length, 1);
  assert.ok(warnings.some((w) => w.includes("could not record the update check time")));
  // Every 6-hour poll for the rest of the week finds nothing due.
  t.mock.timers.tick(6 * DAY_MS);
  await settle();
  assert.strictEqual(fetches.length, 1);
  t.mock.timers.tick(DAY_MS);
  await settle();
  assert.strictEqual(fetches.length, 2);
});

// The settings commit path in main/ipc.js against the real settings module.
//
// Main-side writers (tray, updater, overlay drag, custom models) and the open
// Settings / wizard forms all save the same file. These tests load the real
// ipc.js + settings.js with Electron and the other neighbours stubbed (the
// require.cache pattern of ipc-models.test.js) and assert what reached disk.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { withStubs } = require("./helpers/stub-modules");
const { fromAllowedWindow } = require("./helpers/ipc-sender");
const catalogs = require("../renderer/locales");

const ipcPath = require.resolve("../main/ipc");
const settingsPath = require.resolve("../main/settings");
const recordingsPath = require.resolve("../main/recordings");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(ipcPath)] });

// `realHistory` loads the real main/history.js against this test's userData
// instead of the stub, for the handlers that search and delete entries.
async function loadIpc(
  t,
  {
    remove = async () => {},
    getSttReadiness = () => ({ ok: true }),
    ensureStt = async () => {},
    getCleanupReadiness = () => ({ ok: true }),
    canCorrect = () => true,
    canCopy = canCorrect,
    clearResult = { ok: true },
    realHistory = false,
    route = {},
    safeStorage = null,
    saveDialog = async () => ({ canceled: true }),
    retranscribe,
  } = {}
) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-ipc-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const handlers = {};
  const listeners = {};
  const calls = {
    hotkeyChanges: 0,
    loginItems: [],
    warnings: [],
    broadcasts: [],
    trayRefresh: 0,
    historyCleared: 0,
    deliveries: [],
    entriesDeleted: [],
    corrections: [],
  };
  const stubs = {
    [resolveFrom("electron")]: {
      app: { getPath: () => userData, getVersion: () => "0.35.1", isReady: () => true },
      ipcMain: {
        handle: (channel, fn) => {
          handlers[channel] = fromAllowedWindow(channel, fn);
        },
        on: (channel, fn) => {
          listeners[channel] = fromAllowedWindow(channel, fn);
        },
      },
      shell: {},
      safeStorage,
      dialog: { showSaveDialog: (_win, opts) => saveDialog(opts) },
      BrowserWindow: { fromWebContents: () => null },
    },
    [resolveFrom("./engines")]: {
      registry: {
        setCustomModels() {},
        getModel: () => customModel,
        DEFAULT_STT_MODEL: "stt-default",
        DEFAULT_CLEANUP_MODEL: "cleanup-default",
      },
      remove,
      isInstalled: () => false,
      getSttReadiness,
      ensureStt,
      getCleanupReadiness,
    },
    [resolveFrom("./engines/registry")]: {
      DEFAULT_STT_MODEL: "stt-default",
      DEFAULT_CLEANUP_MODEL: "cleanup-default",
    },
    [resolveFrom("./windows")]: {
      sendToForms: (channel, payload) => calls.broadcasts.push({ channel, payload }),
      openSettings(opts) {
        calls.opened = opts;
      },
      openCorrection: (entry) => calls.corrections.push(entry),
      setCorrectionDirty() {},
      setSettingsDirty() {},
      closeWizard() {
        calls.closed = true;
      },
      closeSettings() {},
      sendToSettings: (channel, payload) => calls.broadcasts.push({ channel, payload }),
    },
    [resolveFrom("./tray")]: {
      refresh: () => {
        calls.trayRefresh += 1;
      },
    },
    [resolveFrom("./history")]: {
      list: () => [],
      isValidId: () => true,
      clear: () => {
        calls.historyCleared += 1;
        return clearResult;
      },
    },
    [resolveFrom("./services/route")]: route,
    [resolveFrom("./output/deliver")]: {
      deliver: async (text, cfg) => {
        calls.deliveries.push({ text, cfg });
        return { method: "clipboard" };
      },
    },
    [resolveFrom("./autostart")]: {
      apply: (enabled) => calls.loginItems.push(enabled),
      isEnabled: () => calls.loginItems.at(-1) ?? false,
    },
    [resolveFrom("./updates")]: {},
    [resolveFrom("./util/logger")]: { info() {}, warn: (...args) => calls.warnings.push(args.join(" ")), error() {} },
  };

  const historyPath = resolveFrom("./history");
  if (realHistory) delete stubs[historyPath];
  const savedHistory = require.cache[historyPath];
  let settings;
  let history;
  let recordings;
  try {
    withStubs(stubs, [ipcPath, settingsPath, recordingsPath, ...(realHistory ? [historyPath] : [])], () => {
      settings = require(settingsPath);
      require(ipcPath).init({
        applyHotkeys: () => {
          calls.hotkeyChanges++;
          return { hotkey: { ok: true }, pauseHotkey: { ok: true } };
        },
        onSettingsChanged() {},
        canCorrect,
        canCopy,
        onHistoryCleared: () => {
          calls.undeliveredCleared = (calls.undeliveredCleared || 0) + 1;
        },
        onHistoryEntryDeleted: (entry) => calls.entriesDeleted.push(entry),
        ...(retranscribe ? { retranscribe } : {}),
      });
      if (realHistory) history = require.cache[historyPath].exports;
      recordings = require.cache[recordingsPath].exports;
    });
  } finally {
    // withStubs drops the fresh real history; put back whatever was cached before.
    if (realHistory && savedHistory) require.cache[historyPath] = savedHistory;
  }
  const file = path.join(userData, "settings.json");
  // As main.js does at startup: keys decrypted before anything saves.
  await settings.init();
  return {
    handlers,
    listeners,
    settings,
    calls,
    history,
    recordings,
    userData,
    readFile: () => JSON.parse(fs.readFileSync(file, "utf8")),
  };
}

// What a form holds when it opens: the settings it spreads on save, and the
// shared values it last saw from main.
function openForm(settings) {
  const snapshot = settings.get();
  return {
    snapshot,
    baseline: { outputMode: snapshot.output.mode, remind: snapshot.updates.remind !== false },
  };
}

const customModel = { id: "custom-acme-foo", kind: "cleanup", label: "foo", custom: true };

// Every main-side write the issue lists, made while a form is open.
function writeMainSide(settings) {
  const save = (patch) => settings.save({ ...settings.get(), ...patch(settings.get()) });
  save((cur) => ({ updates: { ...cur.updates, skippedVersion: "0.34.0" } }));
  save((cur) => ({ updates: { ...cur.updates, lastSeenVersion: "0.34.0" } }));
  save((cur) => ({ updates: { ...cur.updates, lastCheckedAt: 1_700_000_000_000 } }));
  save((cur) => ({ updates: { ...cur.updates, remind: false } }));
  save((cur) => ({ output: { ...cur.output, mode: "clipboard" } }));
  save(() => ({ overlay: { x: 10, y: 20 } }));
  save(() => ({ customModels: [customModel] }));
}

for (const channel of ["settings:save", "wizard:complete"]) {
  // #190: the form save spread the snapshot taken when the window opened and
  // re-injected only `overlay`, rolling back every other main-side write.
  test(`${channel} keeps main-side writes made while the form was open`, async (t) => {
    const { handlers, settings, readFile } = await loadIpc(t);
    settings.save(settings.get());
    const { snapshot, baseline } = openForm(settings);
    writeMainSide(settings);

    const edited = { ...snapshot, hotkey: "F9", history: { ...snapshot.history, enabled: false } };
    const reply = await handlers[channel]({}, { settings: edited, baseline });

    // The reply carries what was saved, which the form then shows.
    assert.strictEqual(reply.settings.output.mode, "clipboard");
    assert.strictEqual(reply.settings.updates.remind, false);
    const disk = readFile();
    assert.strictEqual(disk.updates.skippedVersion, "0.34.0");
    assert.strictEqual(disk.updates.lastSeenVersion, "0.34.0");
    assert.strictEqual(disk.updates.lastCheckedAt, 1_700_000_000_000);
    assert.strictEqual(disk.updates.remind, false);
    assert.strictEqual(disk.output.mode, "clipboard");
    assert.deepStrictEqual(disk.overlay, { x: 10, y: 20 });
    assert.deepStrictEqual(disk.customModels, [customModel]);
    assert.strictEqual(disk.hotkey, "F9", "the form's own edit still lands");
    assert.strictEqual(disk.history.enabled, false, "both forms can edit local History");
  });

  test(`${channel} applies a form change to a shared field main left alone`, async (t) => {
    const { handlers, settings, readFile } = await loadIpc(t);
    settings.save(settings.get());
    const { snapshot, baseline } = openForm(settings);

    const edited = {
      ...snapshot,
      output: { ...snapshot.output, mode: "paste-copy" },
      updates: { ...snapshot.updates, remind: false },
    };
    await handlers[channel]({}, { settings: edited, baseline });

    assert.strictEqual(readFile().output.mode, "paste-copy");
    assert.strictEqual(readFile().updates.remind, channel === "wizard:complete", "only Settings edits reminders");
  });
}

test("a form that already reflects a main change can change it again", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t);
  settings.save(settings.get());
  writeMainSide(settings);
  // The form applied the settings:changed broadcast: its baseline is now the
  // main value, and the user picks something else.
  const { snapshot, baseline } = openForm(settings);
  const edited = { ...snapshot, output: { ...snapshot.output, mode: "paste" } };

  await handlers["settings:save"]({}, { settings: edited, baseline });

  assert.strictEqual(readFile().output.mode, "paste");
});

// The legacy { mode: "paste", restoreClipboard: false } encoding behaves as
// paste-copy. A tray click that retires it to real paste changes only
// restoreClipboard, so main must compare modes as delivery sees them or the
// open form's stale paste-copy wins.
test("a form save keeps a tray click that retired the legacy paste-copy encoding", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t);
  const legacy = settings.get();
  settings.save({ ...legacy, output: { ...legacy.output, mode: "paste", restoreClipboard: false } });
  const snapshot = settings.get();
  const baseline = { outputMode: "paste-copy", remind: true }; // what the form shows
  const cur = settings.get();
  settings.save({ ...cur, output: { ...cur.output, mode: "paste", restoreClipboard: true } });

  // The form never touched its radio: it still shows (and sends) paste-copy.
  const stale = { ...snapshot, output: { ...snapshot.output, mode: "paste-copy", restoreClipboard: true } };
  await handlers["settings:save"]({}, { settings: stale, baseline });

  assert.strictEqual(readFile().output.mode, "paste");
  assert.strictEqual(readFile().output.restoreClipboard, true);
});

for (const channel of ["settings:save", "wizard:complete"]) {
  test(`a malformed ${channel} request is rejected without writing`, async (t) => {
    const { handlers, settings, readFile } = await loadIpc(t);
    settings.save({ ...settings.get(), hotkey: "Kept" });

    // Refused at the IPC boundary (main/ipc-guard.js) before the handler runs.
    assert.deepStrictEqual(await handlers[channel]({}, null), { ok: false, error: "Invalid request" });
    assert.deepStrictEqual(await handlers[channel]({}, { settings: "nope" }), { ok: false, error: "Invalid request" });
    assert.strictEqual(readFile().hotkey, "Kept");
  });
}

// A baseline value of the wrong type is not something the form saw from main,
// so it must not let main overwrite the form's choice; a well-typed field next
// to it still reconciles.
test("baseline fields of the wrong type leave the form's value in place", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t);
  settings.save(settings.get());
  const { snapshot } = openForm(settings);
  writeMainSide(settings); // main: mode clipboard, remind false

  const edited = {
    ...snapshot,
    output: { ...snapshot.output, mode: "paste-copy" },
    updates: { ...snapshot.updates, remind: true },
  };
  await handlers["settings:save"]({}, { settings: edited, baseline: { outputMode: 7, remind: "yes" } });
  assert.strictEqual(readFile().output.mode, "paste-copy");
  assert.strictEqual(readFile().updates.remind, true);

  writeMainSide(settings);
  await handlers["settings:save"]({}, { settings: edited, baseline: { outputMode: "paste", remind: "yes" } });
  assert.strictEqual(readFile().output.mode, "clipboard", "the well-typed field still reconciles");
  assert.strictEqual(readFile().updates.remind, true);
});

test("every successful save broadcasts settings:changed and refreshes the tray", async (t) => {
  const { settings, calls } = await loadIpc(t);
  settings.save(settings.get());
  calls.broadcasts.length = 0;
  calls.trayRefresh = 0;

  const cur = settings.get();
  settings.save({ ...cur, output: { ...cur.output, mode: "clipboard" } });

  const changed = calls.broadcasts.filter((b) => b.channel === "settings:changed");
  assert.strictEqual(changed.length, 1);
  assert.strictEqual(changed[0].payload.previous.output.mode, "paste");
  assert.strictEqual(changed[0].payload.current.output.mode, "clipboard");
  // Only what the forms apply; API keys stay out of the event.
  for (const side of ["previous", "current"]) {
    assert.deepStrictEqual(
      Object.keys(changed[0].payload[side]).sort(),
      ["aliases", "customModels", "dictionary", "output", "overlay", "recordings", "snippets", "updates"],
      side
    );
    assert.deepStrictEqual(changed[0].payload[side].recordings, { keep: false });
  }
  assert.doesNotMatch(JSON.stringify(changed[0].payload), /apiKey/);
  assert.strictEqual(calls.trayRefresh, 1);

  const originalRename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error("simulated rename failure");
  };
  try {
    assert.throws(() => settings.save(settings.get()));
  } finally {
    fs.renameSync = originalRename;
  }
  assert.strictEqual(calls.broadcasts.filter((b) => b.channel === "settings:changed").length, 1);
  assert.strictEqual(calls.trayRefresh, 1);
});

// #190: Clear history left "Copy last transcription" enabled (and silently
// doing nothing) because the tray was never rebuilt.
test("history:clear refreshes the tray", async (t) => {
  const { handlers, calls } = await loadIpc(t);
  calls.trayRefresh = 0;

  assert.deepStrictEqual(handlers["history:clear"](), { ok: true });
  assert.strictEqual(calls.historyCleared, 1);
  assert.strictEqual(calls.trayRefresh, 1);
  // #291: a transcript held back from a paste is history too.
  assert.strictEqual(calls.undeliveredCleared, 1);
});

// #287: a failed delete reached Settings as success.
test("history:clear hands a failed delete back to Settings", async (t) => {
  const failed = { ok: false, error: "EPERM" };
  const { handlers } = await loadIpc(t, { clearResult: failed });
  assert.deepStrictEqual(handlers["history:clear"](), failed);
});

// Same stale-snapshot shape across an await: removal read the settings before
// deleting the files, then saved that copy afterwards.
test("removing a custom model keeps settings written while its files were deleted", async (t) => {
  let finishRemove;
  let beginRemove;
  const removing = new Promise((resolve) => (beginRemove = resolve));
  const { handlers, settings, readFile } = await loadIpc(t, {
    remove: () =>
      new Promise((resolve) => {
        finishRemove = resolve;
        beginRemove();
      }),
  });
  settings.save({ ...settings.get(), customModels: [customModel] });

  const pending = handlers["models:remove-custom"]({}, { modelId: customModel.id });
  await removing;
  settings.save({ ...settings.get(), overlay: { x: 10, y: 20 } });
  finishRemove();
  const result = await pending;

  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(readFile().customModels, []);
  assert.deepStrictEqual(readFile().overlay, { x: 10, y: 20 });
});

test("remembered spellings survive a stale Settings save with independent dictionary edits", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  settings.save({ ...settings.get(), cleanup: { ...settings.get().cleanup, dictionary: ["remove", "keep"] } });
  const snapshot = settings.get();
  const baseline = require("../renderer/settings-sync").sharedBaseline(snapshot);
  assert.strictEqual((await handlers["correction:remember"]({}, "kubectl")).ok, true);
  snapshot.cleanup.dictionary = ["keep", "typed"];
  await handlers["settings:save"]({}, { settings: snapshot, baseline });
  assert.deepStrictEqual(readFile().cleanup.dictionary, ["keep", "kubectl", "typed"]);
});

test("remember with heard words saves the spelling and its alias together", async (t) => {
  const { handlers, readFile } = await loadIpc(t);
  const result = await handlers["correction:remember"]({}, { spelling: "Earheart", heard: "air heart" });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.alias, true);
  assert.deepStrictEqual(readFile().cleanup.dictionary, ["Earheart"]);
  assert.deepStrictEqual(readFile().cleanup.aliases, [{ term: "Earheart", heard: ["air heart"] }]);
  const plain = await handlers["correction:remember"]({}, { spelling: "kubectl" });
  assert.strictEqual(plain.alias, false);
  assert.deepStrictEqual(readFile().cleanup.aliases, [{ term: "Earheart", heard: ["air heart"] }]);
});

test("remember refuses an alias another term owns and saves nothing", async (t) => {
  const { handlers, readFile } = await loadIpc(t);
  await handlers["correction:remember"]({}, { spelling: "Earheart", heard: "air heart" });
  const before = readFile().cleanup;
  const result = await handlers["correction:remember"]({}, { spelling: "Airheart", heard: "Air Heart" });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /already becomes “Earheart”/);
  assert.deepStrictEqual(readFile().cleanup.dictionary, before.dictionary, "the spelling is not saved either");
  assert.deepStrictEqual(readFile().cleanup.aliases, before.aliases);
  for (const bad of [
    { spelling: "x -> y", heard: "air" },
    { spelling: "x", heard: 5 },
    { spelling: "x", heard: "a\nb" },
    { spelling: "x", heard: "" },
  ]) {
    assert.strictEqual((await handlers["correction:remember"]({}, bad)).ok, false, JSON.stringify(bad));
  }
  assert.deepStrictEqual(readFile().cleanup.aliases, before.aliases);
});

test("an alias remembered while Settings is open survives its stale save with independent edits", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  settings.save({
    ...settings.get(),
    cleanup: { ...settings.get().cleanup, aliases: [{ term: "Earheart", heard: ["air heart", "old"] }] },
  });
  const snapshot = settings.get();
  const baseline = require("../renderer/settings-sync").sharedBaseline(snapshot);
  assert.strictEqual(
    (await handlers["correction:remember"]({}, { spelling: "kubectl", heard: "cube cuddle" })).ok,
    true
  );
  snapshot.cleanup.aliases = [{ term: "Earheart", heard: ["air heart", "ear heart"] }];
  await handlers["settings:save"]({}, { settings: snapshot, baseline });
  assert.deepStrictEqual(readFile().cleanup.aliases, [
    { term: "Earheart", heard: ["air heart", "ear heart"] },
    { term: "kubectl", heard: ["cube cuddle"] },
  ]);
});

test("a stale Settings save that conflicts with a remembered alias fails and keeps it", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  const snapshot = settings.get();
  const baseline = require("../renderer/settings-sync").sharedBaseline(snapshot);
  assert.strictEqual((await handlers["correction:remember"]({}, { spelling: "Other", heard: "Earheart" })).ok, true);
  snapshot.cleanup.aliases = [{ term: "Earheart", heard: ["air heart"] }];
  // A refusal worded for the user reaches the form as is, as a reply.
  const reply = await handlers["settings:save"]({}, { settings: snapshot, baseline });
  assert.strictEqual(reply.ok, false);
  assert.match(reply.error, /^Always replace was not saved/);
  assert.deepStrictEqual(readFile().cleanup.aliases, [{ term: "Other", heard: ["Earheart"] }]);
});

test("remember failure preserves existing dictionary and reports failure", async (t) => {
  const { settings, handlers } = await loadIpc(t);
  const before = settings.get().cleanup.dictionary;
  const originalSave = settings.save;
  settings.save = () => {
    throw new Error("disk full");
  };
  try {
    // A failed write is not written for the user (error-text.js): generic text.
    assert.deepStrictEqual(await handlers["correction:remember"]({}, "kubectl"), {
      ok: false,
      error: catalogs.en["error.generic"],
    });
  } finally {
    settings.save = originalSave;
  }
  assert.deepStrictEqual(settings.get().cleanup.dictionary, before);
});

// #68: with "Deliver as one line" on, a copy is one line too — it is how a
// corrected prompt reaches a terminal agent.
test("transcript copies follow Deliver as one line", async (t) => {
  const { handlers, settings, calls } = await loadIpc(t);
  settings.save({ ...settings.get(), output: { ...settings.get().output, singleLine: true } });
  await handlers["transcript:copy"]({}, "first part\n\nsecond part");
  assert.deepStrictEqual(calls.deliveries.at(-1), { text: "first part second part", cfg: { mode: "clipboard" } });
});

test("explicit transcript copies use clipboard-only delivery and reject invalid payloads", async (t) => {
  const { handlers, calls } = await loadIpc(t);
  assert.deepStrictEqual(await handlers["transcript:copy"]({}, "corrected prompt"), { ok: true });
  assert.deepStrictEqual(calls.deliveries, [{ text: "corrected prompt", cfg: { mode: "clipboard" } }]);
  for (const value of [null, {}, " ", "x".repeat(1000001)]) {
    assert.strictEqual((await handlers["transcript:copy"]({}, value)).ok, false);
  }
  assert.strictEqual(calls.deliveries.length, 1);
});

test("correction and copying cannot interrupt an active dictation", async (t) => {
  const { handlers, calls } = await loadIpc(t, { canCorrect: () => false });
  for (const channel of ["correction:open", "transcript:copy"]) {
    const result = await handlers[channel]({}, "text");
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /current dictation/);
  }
  assert.strictEqual(calls.deliveries.length, 0);
});

test("an unavailable History entry cannot open a correction while idle", async (t) => {
  const { handlers, calls, history } = await loadIpc(t, { realHistory: true });
  history.add({ text: "saved words" }, { enabled: true, limit: 100 });
  const [entry] = history.list();
  // Matching words and timestamp are not enough any more: only the entry id.
  for (const request of [{ text: entry.text, at: entry.at }, { id: "missing" }, { id: 42 }, null]) {
    const result = await handlers["correction:open"]({}, request);
    assert.strictEqual(result.ok, false, JSON.stringify(request));
    assert.match(result.error, /no longer in History/);
  }
  assert.deepStrictEqual(calls.corrections, []);
});

test("correction:open opens the saved History entry with that id", async (t) => {
  const { handlers, calls, history } = await loadIpc(t, { realHistory: true });
  const id = history.add({ text: "fix my spelling" }, { enabled: true, limit: 100 });
  assert.deepStrictEqual(await handlers["correction:open"]({}, { id, text: "forged words" }), { ok: true });
  assert.deepStrictEqual(
    calls.corrections.map((entry) => entry.text),
    ["fix my spelling"]
  );
});

/* ---- History search and single delete (#342) ---- */

const HISTORY_CFG = { enabled: true, limit: 100 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("history:search answers one filtered page from saved History", async (t) => {
  const { handlers, history } = await loadIpc(t, { realHistory: true });
  for (const text of ["deploy the app", "write the tests", "deploy again"]) history.add({ text }, HISTORY_CFG);
  const result = await handlers["history:search"]({}, { query: "DEPLOY", offset: 0, limit: 1 });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    result.entries.map((entry) => entry.text),
    ["deploy again"]
  );
  assert.deepStrictEqual([result.total, result.offset, result.limit, result.all], [2, 0, 1, 3]);
  const everything = await handlers["history:search"]({});
  assert.strictEqual(everything.total, 3, "no request means the whole list");
});

test("history:search refuses a malformed request instead of guessing", async (t) => {
  const { handlers } = await loadIpc(t, { realHistory: true });
  for (const request of [null, "deploy", 5, { query: 5 }, { query: ["deploy"] }]) {
    const result = await handlers["history:search"]({}, request);
    assert.strictEqual(result.ok, false, JSON.stringify(request));
    assert.strictEqual(typeof result.error, "string");
  }
});

test("history:delete removes one entry, refreshes the tray and drops its held-back copy", async (t) => {
  const { handlers, calls, history, userData } = await loadIpc(t, { realHistory: true });
  history.add({ text: "older" }, HISTORY_CFG);
  const id = history.add({ text: "private" }, HISTORY_CFG);
  history.add({ text: "newer" }, HISTORY_CFG);
  calls.trayRefresh = 0;

  assert.deepStrictEqual(handlers["history:delete"]({}, id), { ok: true, removed: true });
  assert.deepStrictEqual(
    history.list().map((entry) => entry.text),
    ["newer", "older"]
  );
  assert.strictEqual(calls.trayRefresh, 1, "Copy last transcription must not offer deleted words");
  assert.deepStrictEqual(calls.entriesDeleted, [id], "the held-back copy is matched by entry id");
  await settle();
  const saved = JSON.parse(fs.readFileSync(path.join(userData, "history.json"), "utf8"));
  assert.deepStrictEqual(
    saved.map((entry) => entry.text),
    ["newer", "older"]
  );
});

test("history:delete refuses an id that is not one, and an unknown id deletes nothing", async (t) => {
  const { handlers, calls, history } = await loadIpc(t, { realHistory: true });
  history.add({ text: "keep me" }, HISTORY_CFG);
  calls.trayRefresh = 0;
  for (const id of [undefined, null, 42, "", "../history", "x".repeat(65), { id: "x" }]) {
    assert.deepStrictEqual(handlers["history:delete"]({}, id), { ok: false, error: "EINVAL" }, JSON.stringify(id));
  }
  assert.deepStrictEqual(handlers["history:delete"]({}, "no-such-entry"), { ok: true, removed: false });
  assert.deepStrictEqual(
    history.list().map((entry) => entry.text),
    ["keep me"]
  );
  assert.strictEqual(calls.trayRefresh, 0);
  assert.deepStrictEqual(calls.entriesDeleted, []);
});

test("history:delete hands a failed write back to Settings and keeps the entry", async (t) => {
  const { handlers, calls, history } = await loadIpc(t, { realHistory: true });
  const id = history.add({ text: "still here" }, HISTORY_CFG);
  await settle();
  calls.trayRefresh = 0;
  const original = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error("EPERM: simulated"), { code: "EPERM" });
  };
  let result;
  try {
    result = handlers["history:delete"]({}, id);
  } finally {
    fs.renameSync = original;
  }
  assert.deepStrictEqual(result, { ok: false, error: "EPERM" });
  assert.deepStrictEqual(
    history.list().map((entry) => entry.text),
    ["still here"]
  );
  assert.deepStrictEqual(calls.entriesDeleted, [], "a held-back copy stays when the entry does");
  assert.strictEqual(calls.trayRefresh, 0);
});

test("copying is allowed while recording even though correction cannot open", async (t) => {
  const { handlers, calls } = await loadIpc(t, { canCorrect: () => false, canCopy: () => true });
  assert.strictEqual((await handlers["transcript:copy"]({}, "previous prompt")).ok, true);
  assert.strictEqual(calls.deliveries.length, 1);
});

test("cleanup:prompt-offer saves the answer at once and is not offered again", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t);
  const own = "My own rules.";
  settings.save({ ...settings.get(), cleanup: { ...settings.get().cleanup, systemPrompt: own } });
  const offer = settings.cleanupPromptOffer(settings.get());
  assert.strictEqual(offer.kind, "custom");

  const kept = await handlers["cleanup:prompt-offer"]({}, { decision: "keep" });
  assert.deepStrictEqual(kept, { ok: true, systemPrompt: own, promptOfferDecided: offer.id });
  assert.strictEqual(readFile().cleanup.systemPrompt, own);
  assert.strictEqual(settings.cleanupPromptOffer(settings.get()), null);

  // "use" switches to the new default.
  settings.save({ ...settings.get(), cleanup: { ...settings.get().cleanup, promptOfferDecided: "" } });
  const used = await handlers["cleanup:prompt-offer"]({}, { decision: "use" });
  assert.strictEqual(used.systemPrompt, settings.DEFAULTS.cleanup.systemPrompt);
  assert.strictEqual(readFile().cleanup.systemPrompt, settings.DEFAULTS.cleanup.systemPrompt);

  const bad = await handlers["cleanup:prompt-offer"]({}, { decision: "maybe" });
  assert.strictEqual(bad.ok, false);
});

/* ---- Kept recordings (#343) ---- */

const { keyring } = require("./helpers/safe-storage");

const LIMITS = { maxAgeDays: 30, maxMegabytes: 1024 };
const WAV = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt fake audio");

async function withRecording(t, opts = {}) {
  const rig = await loadIpc(t, { realHistory: true, safeStorage: keyring(), ...opts });
  const id = rig.history.add({ text: "kept words" }, HISTORY_CFG);
  const other = rig.history.add({ text: "no audio" }, HISTORY_CFG);
  assert.deepStrictEqual(await rig.recordings.getStore().save(id, WAV, { limits: LIMITS }), { ok: true });
  return { ...rig, id, other, file: path.join(rig.userData, "audio", `${id}.wav.enc`) };
}

test("history:search marks which entries have a kept recording", async (t) => {
  const { handlers, id, other, file } = await withRecording(t);
  let result = await handlers["history:search"]({}, {});
  assert.strictEqual(result.entries.find((e) => e.id === id).audio, "kept");
  assert.strictEqual("audio" in result.entries.find((e) => e.id === other), false);
  // A file in a format this build can't read is marked unreadable up front.
  const bytes = fs.readFileSync(file);
  bytes[4] = 9;
  fs.writeFileSync(file, bytes);
  result = await handlers["history:search"]({}, {});
  assert.strictEqual(result.entries.find((e) => e.id === id).audio, "unreadable");
});

test("history:audio-get returns the original WAV, and only for an entry in History", async (t) => {
  const { handlers, id, other } = await withRecording(t);
  const got = await handlers["history:audio-get"]({}, id);
  assert.strictEqual(got.ok, true);
  assert.ok(Buffer.from(got.wav).equals(WAV));
  assert.deepStrictEqual(await handlers["history:audio-get"]({}, other), { ok: false, error: "missing" });
  assert.deepStrictEqual(await handlers["history:audio-get"]({}, "../../etc"), { ok: false, error: "missing" });
  assert.deepStrictEqual(await handlers["history:audio-get"]({}, "4a1b2c3d-0000-4000-8000-000000000000"), {
    ok: false,
    error: "missing",
  });
});

test("history:audio-get reports damaged audio as unreadable", async (t) => {
  const { handlers, id, file } = await withRecording(t);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.deepStrictEqual(await handlers["history:audio-get"]({}, id), { ok: false, error: "unreadable" });
});

test("history:audio-export saves the original WAV where the user picks; cancel writes nothing", async (t) => {
  let answer = { canceled: true };
  const asked = [];
  const { handlers, id, other, userData } = await withRecording(t, {
    saveDialog: async (opts) => {
      asked.push(opts);
      return answer;
    },
  });
  assert.deepStrictEqual(await handlers["history:audio-export"]({ sender: {} }, id), { ok: false, cancelled: true });
  assert.match(asked[0].defaultPath, /earheart-.*\.wav$/);
  const dest = path.join(userData, "export.wav");
  assert.strictEqual(fs.existsSync(dest), false);
  answer = { canceled: false, filePath: dest };
  assert.deepStrictEqual(await handlers["history:audio-export"]({ sender: {} }, id), { ok: true });
  assert.ok(fs.readFileSync(dest).equals(WAV));
  // Nothing to export: answered before any dialog.
  asked.length = 0;
  assert.deepStrictEqual(await handlers["history:audio-export"]({ sender: {} }, other), {
    ok: false,
    error: "missing",
  });
  assert.strictEqual(asked.length, 0);
  // A destination that can't be written says so.
  answer = { canceled: false, filePath: path.join(userData, "no-such-dir", "x.wav") };
  assert.deepStrictEqual(await handlers["history:audio-export"]({ sender: {} }, id), { ok: false, error: "ENOENT" });
});

test("history:delete removes the entry's kept recording too", async (t) => {
  const { handlers, id, file, recordings } = await withRecording(t);
  assert.ok(fs.existsSync(file));
  assert.deepStrictEqual(handlers["history:delete"]({}, id), { ok: true, removed: true });
  assert.strictEqual(fs.existsSync(file), false);
  assert.strictEqual((await recordings.getStore().status()).count, 0);
});

test("history:clear removes every kept recording and the key", async (t) => {
  const { handlers, userData } = await withRecording(t);
  assert.deepStrictEqual(handlers["history:clear"](), { ok: true });
  assert.deepStrictEqual(fs.readdirSync(path.join(userData, "audio")), []);
});

test("recordings:status and recordings:clear: History text stays", async (t) => {
  const { handlers, history, calls } = await withRecording(t);
  const status = await handlers["recordings:status"]();
  assert.strictEqual(status.secure, true);
  assert.strictEqual(status.count, 1);
  assert.strictEqual(status.key, "ok");
  assert.deepStrictEqual(await handlers["recordings:clear"](), { ok: true });
  assert.strictEqual((await handlers["recordings:status"]()).count, 0);
  assert.strictEqual(history.list().length, 2);
  // An update to listed entries: Settings keeps its page (review b-5).
  assert.deepStrictEqual(
    calls.broadcasts.filter((b) => b.channel === "history:changed"),
    [{ channel: "history:changed", payload: { updated: true } }]
  );
});

test("recordings:status says why without secure storage", async (t) => {
  const { handlers } = await loadIpc(t, {
    realHistory: true,
    safeStorage: keyring({ backend: "basic_text", available: false }),
  });
  const status = await handlers["recordings:status"]();
  assert.strictEqual(status.secure, false);
  assert.match(status.reason, /can't be encrypted/);
});

test("history:retranscribe hands a valid id to the pipeline and refuses anything else", async (t) => {
  const seen = [];
  const { handlers } = await loadIpc(t, {
    realHistory: true,
    retranscribe: async (id) => {
      seen.push(id);
      return { ok: true, stored: true };
    },
  });
  const id = "4a1b2c3d-0000-4000-8000-000000000000";
  assert.deepStrictEqual(await handlers["history:retranscribe"]({}, id), { ok: true, stored: true });
  assert.deepStrictEqual(await handlers["history:retranscribe"]({}, "../x"), { ok: false, error: "missing" });
  assert.deepStrictEqual(seen, [id]);
});

// #348: Appearance is edited only in Settings, but the wizard's save spreads
// the snapshot it opened with. A stale wizard completing after Settings saved
// Light must not put the old appearance back.
test("a stale wizard does not overwrite an appearance saved in Settings", async (t) => {
  const { sharedBaseline } = require("../renderer/settings-sync");
  const { handlers, settings, readFile } = await loadIpc(t);
  settings.save(settings.get());
  // Both forms open on the same snapshot, with the baseline the pages send.
  const wizard = settings.get();
  const wizardBaseline = sharedBaseline(wizard);
  const editor = settings.get();
  assert.strictEqual(wizardBaseline.appearance, "system");

  await handlers["settings:save"](
    {},
    { settings: { ...editor, appearance: "light" }, baseline: sharedBaseline(editor) }
  );
  assert.strictEqual(readFile().appearance, "light");

  const reply = await handlers["wizard:complete"](
    {},
    { settings: { ...wizard, hotkey: "F9" }, baseline: wizardBaseline }
  );
  assert.strictEqual(readFile().appearance, "light", "the live appearance wins over the wizard's stale copy");
  assert.strictEqual(reply.settings.appearance, "light");
  assert.strictEqual(readFile().hotkey, "F9", "the wizard's own edit still lands");

  // And Settings can still change it: its baseline matches the live value.
  const again = settings.get();
  await handlers["settings:save"]({}, { settings: { ...again, appearance: "dark" }, baseline: sharedBaseline(again) });
  assert.strictEqual(readFile().appearance, "dark");
});

// #373: the wizard owns leaves, not the full settings snapshot or sections.
const { sharedBaseline } = require("../renderer/settings-sync");
// What a form receives of `cfg`: replies leave every API key in main.
const { withoutSecrets } = require("../main/secret-store");
const shown = (cfg) => withoutSecrets(cfg).settings;
const wizardSettingsOnly = {
  pauseHotkey: "F6",
  discardHotkey: "F7",
  correctHotkey: "F8",
  startOnBoot: true,
  appearance: "light",
  engines: { idleUnloadMinutes: 9 },
  history: { enabled: false, limit: 77 },
  recordings: { keep: true, maxAgeDays: 12, maxMegabytes: 256 },
  usage: { enabled: false, typingWpm: 65 },
  updates: { autoCheck: false, remind: false },
  stt: {
    builtin: { model: "new-speech", future: "speech option" },
    baseUrl: "https://speech.invalid/v1",
    apiKey: "speech-key",
    model: "remote-speech",
    language: "ro",
    timeoutMs: 90000,
    livePreview: { enabled: false },
  },
  cleanup: {
    builtin: { future: "cleanup option" },
    baseUrl: "https://cleanup.invalid/v1",
    apiKey: "cleanup-key",
    model: "remote-cleanup",
    timeoutMs: 80000,
    systemPrompt: "Keep my prompt",
    custom: { temperature: 0.4 },
    dictionary: ["Earheart"],
    aliases: [{ term: "Earheart", heard: ["ear heart"] }],
    promptOfferDecided: "decided",
    promptOfferNotified: "notified",
  },
  audio: { maxRecordingSeconds: 300, recordSounds: true, recordSoundVolumePercent: 35 },
  output: { pasteDelayMs: 275, singleLine: true },
  future: { enabled: true },
};

for (const [section, patch] of Object.entries(wizardSettingsOnly)) {
  test(`wizard preserves concurrent untouched ${section} changes on disk and in its reply`, async (t) => {
    const { handlers, settings, readFile } = await loadIpc(t, { safeStorage: keyring() });
    const wizard = settings.get();
    const editor = settings.get();
    const value = patch && typeof patch === "object" ? { ...editor[section], ...patch } : patch;
    await handlers["settings:save"](
      {},
      { settings: { ...editor, [section]: value }, baseline: sharedBaseline(editor) }
    );
    const live = settings.get();
    const liveDisk = readFile()[section];
    assert.notDeepStrictEqual(live[section], wizard[section], "fixture must change the live setting");
    if (section === "recordings") assert.strictEqual(live.recordings.keep, true);
    const reply = await handlers["wizard:complete"](
      {},
      { settings: { ...wizard, hotkey: "F9" }, baseline: { ...sharedBaseline(wizard), wizard } }
    );
    assert.deepStrictEqual(reply.settings[section], shown(live)[section]);
    // Secret fields are encrypted on disk; reading via settings.get checks their plaintext value.
    const diskSection = readFile()[section];
    if (section === "stt" || section === "cleanup") {
      assert.ok(diskSection.apiKeyEncrypted);
      assert.strictEqual(diskSection.apiKey, "");
      assert.deepStrictEqual(diskSection, liveDisk);
      assert.strictEqual(diskSection.builtin.future, patch.builtin.future);
    } else assert.deepStrictEqual(diskSection, live[section]);
    assert.strictEqual(readFile().hotkey, "F9");
  });
}

test("wizard applies its own edits without replacing live providers or siblings", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t);
  const wizard = settings.get();
  const live = settings.save({
    ...wizard,
    stt: { ...wizard.stt, engine: "remote" },
    cleanup: { ...wizard.cleanup, engine: "remote" },
  });
  const owned = {
    hotkey: "F9",
    output: { mode: "paste-copy", restoreClipboard: false },
    stt: { engine: "builtin" },
    cleanup: { enabled: false, engine: "builtin", builtin: { model: "wizard-cleanup" }, style: "custom" },
    audio: {
      deviceId: "wizard-mic",
      micMode: "auto",
      micIncludeBluetooth: false,
      micIncludeVirtual: false,
      duckOtherAudio: true,
      duckLevelPercent: 35,
    },
  };
  const reply = await handlers["wizard:complete"]({}, { settings: owned, baseline: sharedBaseline(wizard) });
  const expected = {
    ...live,
    ...owned,
    output: { ...live.output, ...owned.output },
    stt: live.stt,
    cleanup: {
      ...live.cleanup,
      ...owned.cleanup,
      engine: live.cleanup.engine,
      builtin: { ...live.cleanup.builtin, ...owned.cleanup.builtin },
    },
    audio: { ...live.audio, ...owned.audio },
  };
  assert.deepStrictEqual(reply.settings, shown(expected));
  assert.deepStrictEqual(readFile(), expected);
});

test("wizard saves the microphone choices it shows (automatic selection, #339)", async (t) => {
  // renderer/wizard.js collect() sends these with the device; dropping them
  // left the wizard's Automatic toggle and its two filters unsaved.
  const { handlers, settings, readFile } = await loadIpc(t);
  const wizard = settings.get();
  const audio = { ...wizard.audio, micMode: "auto", micIncludeBluetooth: false, micIncludeVirtual: false };
  await handlers["wizard:complete"]({}, { settings: { ...wizard, audio }, baseline: sharedBaseline(wizard) });
  const saved = readFile().audio;
  assert.deepStrictEqual([saved.micMode, saved.micIncludeBluetooth, saved.micIncludeVirtual], ["auto", false, false]);
});

for (const malformed of [undefined, null, [], "invalid", 7]) {
  test(`wizard ignores absent or malformed sections (${JSON.stringify(malformed)})`, async (t) => {
    const { handlers, settings, readFile } = await loadIpc(t);
    const live = settings.save(settings.get());
    const reply = await handlers["wizard:complete"](
      {},
      { settings: { stt: malformed, cleanup: malformed, audio: malformed, output: malformed } }
    );
    assert.deepStrictEqual(reply.settings, shown(live));
    assert.deepStrictEqual(readFile(), live);
  });
}

test("wizard ignores malformed nested builtin while applying valid cleanup siblings", async (t) => {
  const { handlers, settings } = await loadIpc(t);
  const live = settings.get();
  const reply = await handlers["wizard:complete"]({}, { settings: { cleanup: { builtin: null, enabled: false } } });
  assert.deepStrictEqual(reply.settings.cleanup, { ...shown(live).cleanup, enabled: false });
});

for (const baseline of [undefined, { outputMode: "paste-copy" }, { outputMode: "paste" }]) {
  test(`wizard output reconciliation retains legacy semantics (${JSON.stringify(baseline)})`, async (t) => {
    const { handlers, settings, readFile } = await loadIpc(t);
    const initial = settings.get();
    settings.save({ ...initial, output: { ...initial.output, mode: "paste", restoreClipboard: false } });
    const wizard = settings.get();
    settings.save({ ...wizard, output: { ...wizard.output, restoreClipboard: true, singleLine: true } });
    await handlers["wizard:complete"]({}, { settings: wizard, baseline: { ...baseline, wizard } });
    assert.strictEqual(readFile().output.restoreClipboard, baseline?.outputMode === "paste-copy");
    assert.strictEqual(readFile().output.singleLine, true);
  });
}

test("wizard cannot resurrect vocabulary or aliases removed after it opened", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t);
  const initial = settings.get();
  const wizard = settings.save({
    ...initial,
    cleanup: { ...initial.cleanup, dictionary: ["Old"], aliases: [{ term: "Old", heard: ["old word"] }] },
  });
  const editor = settings.get();
  await handlers["settings:save"](
    {},
    {
      settings: {
        ...editor,
        cleanup: { ...editor.cleanup, dictionary: ["New"], aliases: [{ term: "New", heard: ["new word"] }] },
      },
      baseline: sharedBaseline(editor),
    }
  );
  const live = settings.get().cleanup;
  const reply = await handlers["wizard:complete"]({}, { settings: wizard, baseline: sharedBaseline(wizard) });
  assert.deepStrictEqual(reply.settings.cleanup, shown({ cleanup: live }).cleanup);
  assert.deepStrictEqual(readFile().cleanup, live);
});

// #349: like appearance, the UI language is edited only in Settings.
test("a stale wizard does not overwrite a UI language saved in Settings", async (t) => {
  const locales = require("../renderer/locales");
  locales.ro = { "meta.name": "Română" };
  t.after(() => {
    delete locales.ro;
  });
  const { sharedBaseline } = require("../renderer/settings-sync");
  const { handlers, settings, readFile } = await loadIpc(t);
  settings.save(settings.get());
  const wizard = settings.get();
  const wizardBaseline = sharedBaseline(wizard);
  const editor = settings.get();
  assert.strictEqual(wizardBaseline.uiLanguage, "system");

  await handlers["settings:save"]({}, { settings: { ...editor, uiLanguage: "ro" }, baseline: sharedBaseline(editor) });
  assert.strictEqual(readFile().uiLanguage, "ro");

  const reply = await handlers["wizard:complete"](
    {},
    { settings: { ...wizard, hotkey: "F9" }, baseline: wizardBaseline }
  );
  assert.strictEqual(readFile().uiLanguage, "ro", "the live language wins over the wizard's stale copy");
  assert.strictEqual(reply.settings.uiLanguage, "ro");
  assert.strictEqual(readFile().hotkey, "F9");

  const again = settings.get();
  await handlers["settings:save"](
    {},
    { settings: { ...again, uiLanguage: "system" }, baseline: sharedBaseline(again) }
  );
  assert.strictEqual(readFile().uiLanguage, "system");
});

// #334: snippets ride the same save path as aliases, merged per snippet id.
const snip = (id, triggers, content = "body") => ({ id, triggers, content });
const withBaseline = (settings) => {
  const snapshot = settings.get();
  return { snapshot, baseline: require("../renderer/settings-sync").sharedBaseline(snapshot) };
};

test("two Settings windows adding different snippets both keep theirs", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  const first = withBaseline(settings);
  const second = withBaseline(settings);
  first.snapshot.snippets = [snip("snp_a", ["alpha"])];
  second.snapshot.snippets = [snip("snp_b", ["bravo"])];
  await handlers["settings:save"]({}, { settings: first.snapshot, baseline: first.baseline });
  const result = await handlers["settings:save"]({}, { settings: second.snapshot, baseline: second.baseline });
  assert.deepStrictEqual(
    readFile().snippets.map((r) => r.id),
    ["snp_b", "snp_a"]
  );
  assert.deepStrictEqual(
    result.settings.snippets.map((r) => r.id),
    ["snp_b", "snp_a"]
  );
});

test("two windows giving different snippets one trigger: the second save fails and keeps the first", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  const first = withBaseline(settings);
  const second = withBaseline(settings);
  first.snapshot.snippets = [snip("snp_a", ["My Address"])];
  second.snapshot.snippets = [snip("snp_b", ["my  address"])];
  await handlers["settings:save"]({}, { settings: first.snapshot, baseline: first.baseline });
  const reply = await handlers["settings:save"]({}, { settings: second.snapshot, baseline: second.baseline });
  assert.strictEqual(reply.ok, false);
  assert.match(reply.error, /already inserts/);
  assert.deepStrictEqual(readFile().snippets, [snip("snp_a", ["My Address"])]);
});

test("an invalid snippet list is refused before hotkeys or disk are touched", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  settings.save(settings.get());
  const before = JSON.stringify(readFile());
  const { snapshot, baseline } = withBaseline(settings);
  snapshot.snippets = [snip("snp_a", ["x1"], "uses {{bogus}}")];
  const reply = await handlers["settings:save"]({}, { settings: snapshot, baseline });
  assert.strictEqual(reply.ok, false);
  assert.match(reply.error, /Unknown tag/);
  assert.strictEqual(JSON.stringify(readFile()), before);
});

test("a save from a form that has no snippets key keeps the saved snippets", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  settings.save({ ...settings.get(), snippets: [snip("snp_a", ["alpha"])] });
  const { snapshot } = withBaseline(settings);
  delete snapshot.snippets;
  await handlers["settings:save"]({}, { settings: snapshot, baseline: {} });
  assert.deepStrictEqual(readFile().snippets, [snip("snp_a", ["alpha"])]);
});

test("the wizard passes snippets saved elsewhere through its stale copy", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t);
  const wizard = withBaseline(settings); // opens with none
  settings.save({ ...settings.get(), snippets: [snip("snp_a", ["alpha"])] });
  await handlers["settings:save"]({}, { settings: wizard.snapshot, baseline: wizard.baseline });
  assert.deepStrictEqual(readFile().snippets, [snip("snp_a", ["alpha"])]);
});

/* ---------- API keys stay in main ---------- */

const KEYS = { stt: "sk-stt-kept-in-main", cleanup: "sk-cleanup-kept-in-main", commands: "sk-commands-kept-in-main" };

function seedKeys(settings) {
  const cur = settings.get();
  const next = { ...cur };
  for (const [section, apiKey] of Object.entries(KEYS)) next[section] = { ...cur[section], apiKey };
  settings.save(next);
}

function assertNoKeys(payload, label) {
  const text = JSON.stringify(payload);
  for (const key of Object.values(KEYS)) assert.ok(!text.includes(key), `${label} carries no key value`);
  assert.ok(!/apiKey"/.test(JSON.stringify(payload.settings)), `${label} settings carry no apiKey field`);
}

// What a Settings window holds once it opened: the settings:get payload.
function openRedactedForm(handlers) {
  const data = handlers["settings:get"]();
  return { data, snapshot: structuredClone(data.settings), baseline: sharedBaseline(data.settings) };
}

for (const [name, safeStorage] of [
  ["with secure storage", keyring()],
  ["without secure storage", null],
]) {
  test(`no renderer-bound settings reply carries an API key (${name})`, async (t) => {
    const { settings, handlers } = await loadIpc(t, { safeStorage });
    seedKeys(settings);
    const { data, snapshot, baseline } = openRedactedForm(handlers);
    assertNoKeys(data, "settings:get");
    assert.deepStrictEqual(data.keys, { stt: true, cleanup: true, commands: true });
    const saved = await handlers["settings:save"]({}, { settings: { ...snapshot, hotkey: "F10" }, baseline });
    assertNoKeys(saved, "settings:save");
    assert.deepStrictEqual(saved.keys, { stt: true, cleanup: true, commands: true });
    assert.ok(saved.keyStorage, "the save reply carries the fresh key storage status");
    const wizard = await handlers["wizard:complete"]({}, { settings: { ...snapshot, hotkey: "F11" }, baseline });
    assertNoKeys(wizard, "wizard:complete");
    assertNoKeys(await handlers["wizard:skip"](), "wizard:skip");
    // Main still holds every key.
    for (const [section, key] of Object.entries(KEYS)) assert.strictEqual(settings.get()[section].apiKey, key);
  });

  test(`saving other settings from the opened form keeps every stored key (${name})`, async (t) => {
    const { settings, handlers, readFile } = await loadIpc(t, { safeStorage });
    seedKeys(settings);
    const { snapshot, baseline } = openRedactedForm(handlers);
    snapshot.stt.apiKey = ""; // an untouched key field
    await handlers["settings:save"]({}, { settings: { ...snapshot, hotkey: "F10" }, baseline });
    for (const [section, key] of Object.entries(KEYS)) assert.strictEqual(settings.get()[section].apiKey, key, section);
    assert.strictEqual(readFile().hotkey, "F10");
  });
}

test("a typed key replaces the stored one and an explicit clear removes it", async (t) => {
  const { settings, handlers } = await loadIpc(t, { safeStorage: keyring() });
  seedKeys(settings);
  const { snapshot, baseline } = openRedactedForm(handlers);
  snapshot.stt.apiKey = "sk-new-stt";
  const reply = await handlers["settings:save"]({}, { settings: snapshot, baseline, clearKeys: ["cleanup"] });
  assert.strictEqual(settings.get().stt.apiKey, "sk-new-stt");
  assert.strictEqual(settings.get().cleanup.apiKey, "");
  assert.strictEqual(settings.get().commands.apiKey, KEYS.commands);
  assert.deepStrictEqual(reply.keys, { stt: true, cleanup: false, commands: true });
  assert.ok(!JSON.stringify(reply).includes("sk-new-stt"));
});

test("a key status sent back by a form is not persisted", async (t) => {
  const { settings, handlers, readFile } = await loadIpc(t, { safeStorage: keyring() });
  seedKeys(settings);
  const { snapshot, baseline } = openRedactedForm(handlers);
  snapshot.stt.apiKeySet = true;
  await handlers["settings:save"]({}, { settings: snapshot, baseline });
  assert.ok(!("apiKeySet" in readFile().stt));
});

// A failed write (permissions, a full disk) reaches the form as text written
// for it, never the raw message, which quotes the settings file's path: that
// goes to the log. Disk and memory keep the previous settings.
for (const channel of ["settings:save", "wizard:complete"]) {
  for (const code of ["EACCES", "ENOSPC"]) {
    test(`${channel}: a ${code} write failure is answered with translated text, the raw message only logged`, async (t) => {
      const { settings, handlers, calls, userData, readFile } = await loadIpc(t);
      settings.save(settings.get());
      const before = JSON.stringify(readFile());
      const { snapshot, baseline } = withBaseline(settings);
      const raw = `${code}: simulated failure, open '${path.join(userData, "settings.json.tmp")}'`;
      const originalWrite = fs.writeFileSync;
      fs.writeFileSync = () => {
        throw Object.assign(new Error(raw), { code });
      };
      let reply;
      try {
        reply = await handlers[channel]({}, { settings: { ...snapshot, hotkey: "F9" }, baseline });
      } finally {
        fs.writeFileSync = originalWrite;
      }
      assert.deepStrictEqual(reply, { ok: false, error: catalogs.en["error.settingsWriteFailed"] });
      assert.ok(!reply.error.includes(userData) && !reply.error.includes(code), reply.error);
      assert.strictEqual(JSON.stringify(readFile()), before);
      assert.notStrictEqual(settings.get().hotkey, "F9");
      assert.ok(
        calls.warnings.some((line) => line.includes(raw)),
        JSON.stringify(calls.warnings)
      );
    });
  }
}

// Skip persists the settings too: a failed write is answered the same way,
// and the wizard stays open (Settings is not opened over it).
for (const code of ["EACCES", "ENOSPC"]) {
  test(`wizard:skip: a ${code} write failure is answered with translated text, the raw message only logged`, async (t) => {
    const { handlers, calls, userData } = await loadIpc(t);
    const raw = `${code}: simulated failure, open '${path.join(userData, "settings.json.tmp")}'`;
    const originalWrite = fs.writeFileSync;
    fs.writeFileSync = () => {
      throw Object.assign(new Error(raw), { code });
    };
    let reply;
    try {
      reply = await handlers["wizard:skip"]();
    } finally {
      fs.writeFileSync = originalWrite;
    }
    assert.deepStrictEqual(reply, { ok: false, error: catalogs.en["error.settingsWriteFailed"] });
    assert.ok(!reply.error.includes(userData) && !reply.error.includes(code), reply.error);
    assert.ok(
      calls.warnings.some((line) => line.includes(raw)),
      JSON.stringify(calls.warnings)
    );
  });
}

// Settings drops a snippet draft it can't save when it closes (or flushes for
// a quit, an install or the wizard), and tells main so the drop is logged.
// The log says that it happened, never what the draft held.
test("a dropped snippet draft is logged without its text", async (t) => {
  const { listeners, calls } = await loadIpc(t);
  assert.strictEqual(typeof listeners["settings:draft-dropped"], "function");
  listeners["settings:draft-dropped"]({}, "my secret draft text");
  assert.deepStrictEqual(calls.warnings, ["Settings closed with an unfinished snippet draft; it was not saved"]);
});

// Commits from the forms apply in the order they arrive, however long the OS
// keyring takes to encrypt a typed key (a save waits on it before writing).
const { asyncOnly } = require("./helpers/safe-storage");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A keyring that takes `ms` to encrypt each API key (the startup probe is quick).
function slowKeyring(ms = 40) {
  const base = asyncOnly({
    encrypt: (text) => Buffer.from(`k:${text}`),
    decrypt: (buffer) => buffer.toString().slice(2),
  });
  return {
    ...base,
    encryptStringAsync: async (text) => {
      if (text.startsWith("sk-")) await pause(ms);
      return base.encryptStringAsync(text);
    },
  };
}

test("a later save with no key to encrypt commits after an earlier one still encrypting", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t, { safeStorage: slowKeyring() });
  const { snapshot, baseline } = openForm(settings);
  const earlier = structuredClone(snapshot);
  earlier.hotkey = "Alt+A";
  earlier.stt.apiKey = "sk-typed";
  const later = structuredClone(snapshot);
  later.hotkey = "Alt+B";
  later.stt.apiKey = "";
  const first = handlers["settings:save"]({}, { settings: earlier, baseline, clearKeys: [] });
  const second = handlers["settings:save"]({}, { settings: later, baseline, clearKeys: ["stt"] });
  const replies = await Promise.all([first, second]);
  assert.ok(
    replies.every((reply) => reply.settings),
    JSON.stringify(replies)
  );
  assert.strictEqual(readFile().hotkey, "Alt+B");
  assert.strictEqual(settings.get().hotkey, "Alt+B");
  assert.strictEqual(settings.get().stt.apiKey, "", "the later save removed the key");
  assert.ok(!readFile().stt.apiKeyEncrypted, "no key left on disk");
});

test("the wizard's finish commits after a Settings save that arrived first", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t, { safeStorage: slowKeyring() });
  const { snapshot, baseline } = openForm(settings);
  const fromSettings = structuredClone(snapshot);
  fromSettings.hotkey = "Alt+S";
  fromSettings.stt.apiKey = "sk-settings";
  const fromWizard = structuredClone(snapshot);
  fromWizard.hotkey = "Alt+W";
  const order = [];
  const save = handlers["settings:save"]({}, { settings: fromSettings, baseline }).then(() => order.push("save"));
  const finish = handlers["wizard:complete"]({}, { settings: fromWizard, baseline }).then(() => order.push("wizard"));
  await Promise.all([save, finish]);
  assert.deepStrictEqual(order, ["save", "wizard"]);
  assert.strictEqual(readFile().hotkey, "Alt+W");
  assert.strictEqual(settings.get().stt.apiKey, "sk-settings", "the Settings save's key is kept");
});

test("a commit that fails doesn't hold up or reorder the ones behind it", async (t) => {
  const { handlers, settings, readFile } = await loadIpc(t, { safeStorage: slowKeyring() });
  const { snapshot, baseline } = openForm(settings);
  // Encrypts slowly, then is refused: a snippet with no content.
  const failing = structuredClone(snapshot);
  failing.hotkey = "Alt+F";
  failing.stt.apiKey = "sk-failing";
  failing.snippets = [{ id: "s1", triggers: ["sig"], content: "" }];
  const next = structuredClone(snapshot);
  next.hotkey = "Alt+N";
  next.cleanup.apiKey = "sk-next";
  const last = structuredClone(snapshot);
  last.hotkey = "Alt+L";
  const order = [];
  const sent = [
    ["failing", failing],
    ["next", next],
    ["last", last],
  ].map(([name, form]) =>
    handlers["settings:save"]({}, { settings: form, baseline }).then((reply) => {
      order.push(name);
      return reply;
    })
  );
  const [refused, saved, final] = await Promise.all(sent);
  assert.strictEqual(refused.ok, false, JSON.stringify(refused));
  assert.ok(saved.settings && final.settings);
  assert.deepStrictEqual(order, ["failing", "next", "last"]);
  assert.strictEqual(readFile().hotkey, "Alt+L");
  assert.strictEqual(settings.get().stt.apiKey, "", "the refused save stored nothing");
  assert.strictEqual(settings.get().cleanup.apiKey, "sk-next");
});

test("the prompt offer, a skipped wizard and a correction wait for a save still encrypting", async (t) => {
  const { handlers, settings } = await loadIpc(t, { safeStorage: slowKeyring() });
  const { snapshot, baseline } = openForm(settings);
  const form = structuredClone(snapshot);
  form.stt.apiKey = "sk-slow";
  const order = [];
  const track = (name, promise) => promise.then(() => order.push(name));
  await Promise.all([
    track("save", handlers["settings:save"]({}, { settings: form, baseline })),
    track("offer", handlers["cleanup:prompt-offer"]({}, { decision: "keep" })),
    track("skip", handlers["wizard:skip"]()),
    track("correction", handlers["correction:remember"]({}, "kubectl")),
  ]);
  assert.deepStrictEqual(order, ["save", "offer", "skip", "correction"]);
  assert.ok(settings.get().cleanup.dictionary.includes("kubectl"));
});

test("an untouched wizard login switch respects a login item disabled outside Earheart", async (t) => {
  const { handlers, settings, calls, readFile } = await loadIpc(t);
  settings.save({ ...settings.get(), startOnBoot: true });
  const { settings: wizard } = handlers["settings:get"]({});
  assert.equal(wizard.startOnBoot, false);
  const reply = await handlers["wizard:complete"]({}, { settings: wizard, baseline: { wizard }, action: "finish" });
  assert.equal(reply.settings.startOnBoot, false);
  assert.equal(readFile().startOnBoot, false);
  assert.deepEqual(calls.loginItems, []);
});

test("wizard saves reviewed preferences and merges new spellings without reverting concurrent changes", async (t) => {
  const { handlers, settings, readFile, calls } = await loadIpc(t);
  const old = settings.get();
  const baseline = { ...sharedBaseline(old), wizard: old };
  settings.save({
    ...old,
    audio: { ...old.audio, recordSounds: true },
    cleanup: { ...old.cleanup, dictionary: ["another window"], vocabPacks: ["python-data"], style: "polished" },
  });
  const edited = {
    ...old,
    activationMode: "double-tap",
    startOnBoot: true,
    stt: { ...old.stt, livePreview: { ...old.stt.livePreview, enabled: false } },
    cleanup: { ...old.cleanup, dictionary: ["Earheart"], vocabPacks: ["coding-agents"] },
    history: { ...old.history, enabled: false },
    usage: { ...old.usage, enabled: false },
    output: { ...old.output, singleLine: true },
  };
  const reply = await handlers["wizard:complete"]({}, { settings: edited, baseline, action: "later" });
  assert.ok(reply.hotkey.ok);
  const disk = readFile();
  assert.equal(disk.activationMode, "double-tap");
  assert.equal(disk.startOnBoot, true);
  assert.deepEqual(calls.loginItems, [true]);
  assert.equal(disk.stt.livePreview.enabled, false);
  assert.equal(disk.output.singleLine, true);
  assert.equal(disk.history.enabled, false);
  assert.equal(disk.usage.enabled, false);
  assert.equal(disk.audio.recordSounds, true);
  assert.equal(disk.cleanup.style, "polished");
  assert.deepEqual(disk.cleanup.dictionary, ["another window", "Earheart"]);
  assert.deepEqual(disk.cleanup.vocabPacks, ["coding-agents", "python-data"]);
});

test("Practice checks files and loads the saved local speech model only for the focused, armed wizard", async (t) => {
  const { EventEmitter } = require("node:events");
  let focused = true;
  const sender = Object.assign(new EventEmitter(), { isFocused: () => focused });
  let installed = true,
    failed = false;
  const loads = [];
  const { handlers, settings } = await loadIpc(t, {
    getSttReadiness: () => ({ ok: installed }),
    getCleanupReadiness: () => ({ ok: false }),
    async ensureStt(id) {
      loads.push(id);
      if (failed) throw new Error("worker could not load speech");
    },
  });
  const prepare = () => handlers["wizard:prepare-practice"]({ sender });
  const cfg = settings.get();
  cfg.cleanup.enabled = true;
  const modelId = cfg.stt.builtin.model;
  assert.equal((await prepare()).state, "inactive");
  await handlers["wizard:complete"]({ sender }, { settings: cfg, action: "practice" });
  focused = false;
  assert.equal((await prepare()).state, "inactive");
  focused = true;
  installed = false;
  assert.deepEqual(await prepare(), { state: "missing", modelId });
  assert.deepEqual(loads, []);
  installed = failed = true;
  assert.deepEqual(await prepare(), { state: "loadFailed", modelId });
  failed = false;
  assert.deepEqual(await prepare(), {
    state: "ready",
    modelId,
    cleanupId: cfg.cleanup.builtin.model,
    cleanupReady: false,
  });
  sender.emit("destroyed");
  assert.equal((await prepare()).state, "inactive");
  assert.deepEqual(loads, [modelId, modelId]);
});

for (const outcome of ["cancel", "remote", "removed"]) {
  test(`Practice rechecks the local model after a slow load (${outcome})`, async (t) => {
    const { EventEmitter } = require("node:events");
    const sender = Object.assign(new EventEmitter(), { isFocused: () => true });
    let installed = true;
    let release;
    const { handlers, listeners, settings } = await loadIpc(t, {
      getSttReadiness: () => ({ ok: installed }),
      ensureStt: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const cfg = settings.get();
    await handlers["wizard:complete"]({ sender }, { settings: cfg, action: "practice" });
    const pending = handlers["wizard:prepare-practice"]({ sender });
    if (outcome === "cancel") listeners["wizard:cancel-practice"]({ sender });
    if (outcome === "remote") settings.save({ ...cfg, stt: { ...cfg.stt, engine: "remote" } });
    if (outcome === "removed") installed = false;
    release();
    assert.equal((await pending).state, { cancel: "inactive", remote: "localOnly", removed: "missing" }[outcome]);
  });
}

for (const outcome of ["retry", "reopen", "blur", "cancel", "remote"]) {
  test(`practice waits for a discarded decode and rechecks the next take (${outcome})`, async (t) => {
    const { EventEmitter } = require("node:events");
    let focused = true;
    const makeSender = () => Object.assign(new EventEmitter(), { isFocused: () => focused });
    let sender = makeSender();
    let release;
    const stalled = new Promise((resolve) => {
      release = resolve;
    });
    let count = 0;
    const route = { transcribe: async () => (++count === 1 ? stalled : "New take") };
    const { handlers, listeners, settings } = await loadIpc(t, { route });
    const cfg = settings.get();
    cfg.cleanup.enabled = false;
    const arm = () => handlers["wizard:complete"]({ sender }, { settings: cfg, action: "practice" });
    const take = () => handlers["wizard:practice"]({ sender }, new Float32Array([0.25]));
    await arm();
    const first = take();
    if (outcome === "reopen") {
      const old = sender;
      listeners["wizard:exit"]({ sender }, {});
      sender = makeSender();
      await arm();
      old.emit("destroyed");
    } else listeners["wizard:cancel-practice"]({ sender });
    const next = take();
    assert.equal((await take()).ok, false, "only one successor can wait");
    assert.equal(count, 1, "the native worker is still decoding the discarded take");
    if (outcome === "blur") focused = false;
    if (outcome === "cancel") listeners["wizard:cancel-practice"]({ sender });
    if (outcome === "remote") settings.save({ ...cfg, stt: { ...cfg.stt, engine: "remote" } });
    release("Discarded");
    assert.equal((await first).ok, false);
    if (outcome === "retry" || outcome === "reopen") {
      assert.deepEqual(await next, { text: "New take", cleaned: false });
      assert.equal(count, 2);
    } else {
      assert.equal((await next).ok, false);
      assert.equal(count, 1);
    }
  });
}

test("practice requires a successful save, focus and the same wizard, and disarms on close", async (t) => {
  const { EventEmitter } = require("node:events");
  let focused = true;
  const sender = Object.assign(new EventEmitter(), { isFocused: () => focused });
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  let count = 0;
  let signal;
  const route = {
    transcribe: async (_wav, _cfg, s) => {
      count++;
      signal = s;
      return pending;
    },
  };
  const { handlers, listeners, settings, calls } = await loadIpc(t, { route });
  const tryTake = (origin = sender) => handlers["wizard:practice"]({ sender: origin }, new Float32Array([0.25]));
  assert.equal((await tryTake()).ok, false);
  const cfg = settings.get();
  cfg.cleanup.enabled = false;
  await handlers["wizard:complete"]({ sender }, { settings: cfg, action: "practice" });
  assert.ok(!calls.closed && !calls.opened);
  focused = false;
  assert.equal((await tryTake()).ok, false);
  focused = true;
  assert.equal((await tryTake({})).ok, false);
  assert.equal(count, 0);
  const first = tryTake();
  assert.equal((await tryTake()).ok, false);
  listeners["wizard:cancel-practice"]({ sender });
  assert.equal(signal.aborted, true);
  finish("late result");
  assert.equal((await first).ok, false);
  assert.equal(count, 1);
  sender.emit("destroyed");
  assert.equal((await tryTake()).ok, false);
  assert.deepEqual(calls.deliveries, []);
});
for (const action of ["practice", "finish"]) {
  test(`switching to remote speech during Review redirects ${action} to Models`, async (t) => {
    const { handlers, settings, calls } = await loadIpc(t);
    const wizard = settings.get();
    settings.save({ ...wizard, stt: { ...wizard.stt, engine: "remote" } });
    await handlers["wizard:complete"]({}, { settings: wizard, baseline: { wizard }, action });
    assert.equal(settings.get().stt.engine, "remote");
    assert.equal(calls.opened?.section, "stt");
    assert.equal(calls.closed, true);
  });
}

test("Review cannot finish showing Off after Settings enables the same remote cleanup service", async (t) => {
  const { handlers, settings, calls } = await loadIpc(t);
  const initial = settings.get();
  settings.save({ ...initial, cleanup: { ...initial.cleanup, engine: "remote", enabled: false } });
  const { settings: wizard } = handlers["settings:get"]();
  settings.save({ ...wizard, cleanup: { ...wizard.cleanup, enabled: true } });
  const draft = { ...wizard, hotkey: "F9" };
  const finish = (base) =>
    handlers["wizard:complete"]({}, { settings: draft, baseline: { wizard: base }, action: "finish" });
  assert.equal((await finish(wizard)).cleanupChanged, true);
  assert.ok(!calls.closed && !calls.opened);
  assert.equal(settings.get().hotkey, wizard.hotkey);
  assert.equal(settings.get().cleanup.enabled, true, "the Settings edit survives until the wizard reviews it");
  // Words refreshes its baseline and offers Off again.
  assert.ok((await finish(handlers["settings:get"]().settings)).hotkey.ok);
  assert.equal(settings.get().cleanup.enabled, false);
  assert.equal(settings.get().hotkey, "F9");
});

for (const action of ["practice", "finish", "later"]) {
  test(`wizard ${action} cannot turn on audio retention with a stale History disclosure`, async (t) => {
    const { handlers, settings, calls, readFile, recordings } = await loadIpc(t, { safeStorage: keyring() });
    const initial = settings.get();
    settings.save({ ...initial, history: { ...initial.history, enabled: false } });
    const { settings: wizard } = handlers["settings:get"]();
    const baseline = { ...sharedBaseline(wizard), wizard };
    const draft = { ...wizard, hotkey: "F9", startOnBoot: true, history: { ...wizard.history, enabled: true } };
    const keep = { ...wizard.recordings, keep: true };
    const save = handlers["settings:save"]({}, { settings: { ...wizard, recordings: keep } });
    const finish = handlers["wizard:complete"]({}, { settings: draft, baseline, action });
    await save;
    const conflict = { ok: false, error: catalogs.en["wizard.retentionChanged"], retentionChanged: true };
    assert.deepEqual(await finish, conflict);
    // A broadcast can change the draft while Review is hidden or the save is in flight.
    const updated = { ...draft, recordings: keep };
    assert.deepEqual(await handlers["wizard:complete"]({}, { settings: updated, baseline, action }), conflict);
    assert.equal(calls.hotkeyChanges, 1, "only Settings changed the shortcuts");
    assert.deepEqual(calls.loginItems, [false]);
    assert.ok(!calls.closed && !calls.opened);
    assert.equal(readFile().hotkey, wizard.hotkey);
    assert.equal(readFile().recordings.keep, true);
    assert.equal(recordings.shouldKeep(readFile()), false);

    // The user can confirm History on Review or leave it off without changing Keep recordings.
    const enabled = action !== "later";
    const reviewed = handlers["settings:get"]().settings;
    const retry = await handlers["wizard:complete"](
      {},
      {
        settings: { ...updated, history: { ...updated.history, enabled } },
        baseline: { wizard: reviewed },
        action: "finish",
      }
    );
    assert.ok(retry.hotkey.ok);
    assert.equal(readFile().hotkey, "F9");
    assert.equal(readFile().recordings.keep, true);
    assert.equal(recordings.shouldKeep(readFile()), enabled);
  });

  test(`wizard ${action} cannot apply local cleanup consent to a remote service`, async (t) => {
    const { handlers, settings, calls, readFile } = await loadIpc(t, { safeStorage: keyring() });
    const initial = settings.get();
    settings.save({ ...initial, cleanup: { ...initial.cleanup, enabled: false } });
    const { settings: wizard } = handlers["settings:get"]();
    const baseline = { ...sharedBaseline(wizard), wizard };
    const draft = {
      ...wizard,
      hotkey: "F9",
      startOnBoot: true,
      cleanup: { ...wizard.cleanup, enabled: true, dictionary: ["Private name"] },
    };
    const change = {
      ...wizard.cleanup,
      engine: "remote",
      baseUrl: "https://service.invalid/v1?token=private",
      model: "remote-cleanup",
      apiKey: KEYS.cleanup,
    };
    // Both commits arrive together. The wizard must check after the Settings save lands.
    const save = handlers["settings:save"]({}, { settings: { ...wizard, cleanup: change } });
    const finish = handlers["wizard:complete"]({}, { settings: draft, baseline, action });
    await save;
    const result = await finish;
    assert.deepEqual(result, { ok: false, error: catalogs.en["wizard.cleanupChanged"], cleanupChanged: true });
    assert.equal(calls.hotkeyChanges, 1, "only Settings changed the shortcuts");
    assert.deepEqual(calls.loginItems, [false]);
    assert.ok(!calls.closed && !calls.opened);
    assert.equal(readFile().hotkey, wizard.hotkey);
    assert.equal(readFile().cleanup.engine, "remote");
    assert.equal(readFile().cleanup.enabled, false);
    assert.deepEqual(readFile().cleanup.dictionary, wizard.cleanup.dictionary);
    assert.equal(settings.get().cleanup.apiKey, KEYS.cleanup);
    // Turning cleanup off remains a safe way to save the other edits.
    const off = { ...draft, cleanup: { ...wizard.cleanup, enabled: false } };
    const reply = await handlers["wizard:complete"]({}, { settings: off, baseline, action: "finish" });
    assert.ok(reply.hotkey.ok);
    assert.equal(readFile().hotkey, "F9");
    assert.equal(readFile().cleanup.enabled, false);
  });
}

test("cleanup consent follows the reviewed service URL and model, including a change on the same origin", async (t) => {
  const { handlers, settings, calls } = await loadIpc(t);
  const initial = settings.get();
  const remote = {
    ...initial.cleanup,
    engine: "remote",
    baseUrl: "https://service.invalid/v1",
    model: "one",
    enabled: false,
  };
  settings.save({ ...initial, cleanup: remote });
  const enable = (wizard) =>
    handlers["wizard:complete"](
      {},
      {
        settings: { ...wizard, cleanup: { ...wizard.cleanup, enabled: true } },
        baseline: { wizard },
        action: "later",
      }
    );
  for (const patch of [{ baseUrl: "https://service.invalid/v2" }, { model: "two" }]) {
    const { settings: wizard } = handlers["settings:get"]();
    settings.save({ ...wizard, cleanup: { ...wizard.cleanup, ...patch } });
    assert.equal((await enable(wizard)).cleanupChanged, true);
    assert.equal(settings.get().cleanup.enabled, false);
  }
  assert.equal((await enable(handlers["settings:get"]().settings)).hotkey.ok, true);
  assert.equal(settings.get().cleanup.enabled, true);
  assert.equal(calls.opened.section, "cleanup");
});

for (const action of ["practice", "finish"]) {
  test(`wizard ${action} opens the download if speech was removed during Review`, async (t) => {
    const { handlers, settings, calls } = await loadIpc(t, {
      getSttReadiness: () => ({ ok: false, reason: "missing" }),
    });
    const wizard = settings.get();
    const reply = await handlers["wizard:complete"]({}, { settings: wizard, baseline: { wizard }, action });
    assert.ok(reply.hotkey.ok);
    assert.deepEqual(calls.opened, { fromWizard: true, section: "stt", model: true });
    assert.equal(calls.closed, true);
  });
}

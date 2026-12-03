// API keys at rest (main/secret-store.js + main/settings.js) and the crash
// safety of settings.json: encryption with OS-backed storage, migration of
// plaintext keys, the unavailable/insecure/failing paths, the app-`ready`
// timing safeStorage needs, interrupted writes, malformed files, and what the
// renderer receives from settings:get.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { stubModules } = require("./helpers/stub-modules");
const secretStore = require("../main/secret-store");
const { SCHEMA_VERSION } = require("../main/settings-schema");
const { asyncOnly } = require("./helpers/safe-storage");
const { fromAllowedWindow } = require("./helpers/ipc-sender");

const fakeEncrypt = (text) => Buffer.from(`enc:${[...text].reverse().join("")}`);

// A stand-in for Electron's safeStorage, async methods only (the sync ones
// throw): reversible, and recognisably not the plaintext, so a test can tell
// ciphertext from a key on disk. `reEncrypt` makes every decrypt report
// `shouldReEncrypt`.
function fakeSafeStorage({
  available = true,
  backend = "gnome_libsecret",
  failEncrypt = false,
  failDecrypt = false,
  reEncrypt = false,
} = {}) {
  return asyncOnly({
    available: () => available,
    backend: () => backend,
    encrypt(text) {
      if (failEncrypt) throw new Error("encryption failed");
      return fakeEncrypt(text);
    },
    decrypt(buffer) {
      const text = buffer.toString();
      if (failDecrypt || !text.startsWith("enc:")) throw new Error("decryption failed");
      return [...text.slice(4)].reverse().join("");
    },
    reEncrypt: () => reEncrypt,
  });
}

const ciphertextOf = (key) => fakeEncrypt(key).toString("base64");

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-secrets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const settingsPath = require.resolve("../main/settings");
const ipcPath = require.resolve("../main/ipc");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(settingsPath)] });

// A fresh main/settings.js (a fresh process, as far as it can tell) over
// `dir`, with `state.ready` deciding app.isReady() and `state.safeStorage`
// standing in for Electron's.
function electronStub(dir, state) {
  return {
    app: {
      getPath: () => dir,
      getVersion: () => "0.0.0",
      isReady: () => state.ready,
    },
    get safeStorage() {
      return state.safeStorage;
    },
    ipcMain: {
      handle: (channel, fn) => {
        state.handlers[channel] = fromAllowedWindow(channel, fn);
      },
      on() {},
    },
    shell: {},
  };
}

function commonStubs(dir, state) {
  return {
    [resolveFrom("electron")]: electronStub(dir, state),
    [resolveFrom("./engines/registry")]: {
      DEFAULT_STT_MODEL: "stt-default",
      DEFAULT_CLEANUP_MODEL: "cleanup-default",
    },
    [resolveFrom("./util/logger")]: {
      info: (...args) => state.logs.push(args.join(" ")),
      warn: (...args) => state.warnings.push(args.join(" ")),
      error() {},
    },
  };
}

// Loaded as main.js does at startup: init() awaited (after `ready`), unless
// `init` is false.
async function loadSettings(_t, dir, { ready = true, safeStorage = fakeSafeStorage(), init = ready } = {}) {
  const state = { ready, safeStorage, warnings: [], logs: [], handlers: {} };
  const restore = stubModules(commonStubs(dir, state));
  delete require.cache[settingsPath];
  let settings;
  try {
    settings = require(settingsPath);
  } finally {
    delete require.cache[settingsPath];
    restore();
  }
  if (init) await settings.init();
  return { settings, state };
}

// Save `next` the way a form commit does: its keys encrypted first.
async function saveSealed(settings, next) {
  await settings.sealKeys(next);
  return settings.save(next);
}

// main/ipc.js on top of the real settings module, for the settings:get payload.
async function loadIpc(_t, dir, options = {}) {
  const state = {
    ready: true,
    safeStorage: options.safeStorage ?? fakeSafeStorage(),
    warnings: [],
    logs: [],
    handlers: {},
  };
  const restore = stubModules({
    ...commonStubs(dir, state),
    [resolveFrom("./engines")]: {
      registry: { setCustomModels() {}, DEFAULT_STT_MODEL: "stt-default", DEFAULT_CLEANUP_MODEL: "cleanup-default" },
      isInstalled: () => false,
    },
    [resolveFrom("./windows")]: { sendToForms() {}, openSettings() {}, closeWizard() {} },
    [resolveFrom("./tray")]: { refresh() {} },
    [resolveFrom("./history")]: { list: () => [], clear() {} },
    [resolveFrom("./services/route")]: {},
    [resolveFrom("./output/deliver")]: {},
    [resolveFrom("./autostart")]: { apply() {}, isEnabled: () => false },
    [resolveFrom("./updates")]: {},
  });
  delete require.cache[settingsPath];
  delete require.cache[ipcPath];
  let settings;
  try {
    settings = require(settingsPath);
    require(ipcPath).init({
      applyHotkeys: () => ({ hotkey: { ok: true }, pauseHotkey: { ok: true } }),
      onSettingsChanged() {},
    });
  } finally {
    delete require.cache[settingsPath];
    delete require.cache[ipcPath];
    restore();
  }
  await settings.init();
  return { settings, handlers: state.handlers, state };
}

const fileOf = (dir) => path.join(dir, "settings.json");
const readRaw = (dir) => fs.readFileSync(fileOf(dir), "utf8");
const readFile = (dir) => JSON.parse(readRaw(dir));
const writeFile = (dir, value) =>
  fs.writeFileSync(fileOf(dir), typeof value === "string" ? value : JSON.stringify(value, null, 2));
const strays = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"));

function assertPrivate(file) {
  if (process.platform !== "win32") assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, file);
}

function withKeys(settings, stt, cleanup) {
  const cur = settings.get();
  return { ...cur, stt: { ...cur.stt, apiKey: stt }, cleanup: { ...cur.cleanup, apiKey: cleanup } };
}

/* ---------- secret-store helpers ---------- */

test("storageStatus treats only OS-backed storage as secure", async () => {
  const cases = [
    ["linux", fakeSafeStorage({ backend: "gnome_libsecret" }), true],
    ["linux", fakeSafeStorage({ backend: "kwallet6" }), true],
    // Chromium's fallback: a hardcoded password, i.e. not protection.
    ["linux", fakeSafeStorage({ backend: "basic_text" }), false],
    ["linux", fakeSafeStorage({ backend: "unknown" }), false],
    ["linux", fakeSafeStorage({ available: false }), false],
    ["darwin", fakeSafeStorage({ backend: undefined }), true],
    ["win32", fakeSafeStorage({ available: false }), false],
    ["linux", null, false],
    [
      "darwin",
      {
        isAsyncEncryptionAvailable: async () => {
          throw new Error("boom");
        },
      },
      false,
    ],
  ];
  for (const [platform, safeStorage, secure] of cases) {
    assert.strictEqual(
      (await secretStore.storageStatus(safeStorage, platform)).secure,
      secure,
      `${platform} ${safeStorage?.getSelectedStorageBackend?.()}`
    );
  }
  assert.strictEqual(
    (await secretStore.storageStatus(fakeSafeStorage({ backend: "basic_text" }), "linux")).backend,
    "basic_text"
  );
});

test("encodeSecrets and decodeSecrets round-trip keys and never leave both forms", async () => {
  const safeStorage = fakeSafeStorage();
  const settings = { hotkey: "H", stt: { apiKey: "sk-stt", model: "m" }, cleanup: { apiKey: "" } };
  const sealed = await secretStore.sealSecrets(settings, { status: { secure: true }, safeStorage });
  const { disk, encrypted } = secretStore.encodeSecrets(settings, { status: { secure: true }, sealed });

  assert.deepStrictEqual(encrypted, ["stt"]);
  assert.strictEqual(disk.stt.apiKey, "");
  assert.strictEqual(disk.stt.apiKeyEncrypted, ciphertextOf("sk-stt"));
  assert.ok(!("apiKeyEncrypted" in disk.cleanup), "an empty key stores no ciphertext");
  assert.strictEqual(settings.stt.apiKey, "sk-stt", "the input is not modified");

  const decoded = await secretStore.decodeSecrets(disk, safeStorage);
  assert.deepStrictEqual(decoded.stored.stt, { apiKey: "sk-stt", model: "m" });
  assert.deepStrictEqual(decoded.unreadable, {});
  assert.strictEqual(decoded.sealed.get("sk-stt"), disk.stt.apiKeyEncrypted, "the ciphertext is kept for reuse");
  assert.deepStrictEqual(decoded.reEncrypt, []);
  assert.strictEqual(decoded.stored.hotkey, "H");
});

test("encodeSecrets drops a ciphertext field smuggled in with the settings", () => {
  const { disk } = secretStore.encodeSecrets(
    { stt: { apiKey: "", apiKeyEncrypted: "Zm9yZ2Vk" } },
    { status: { secure: true }, sealed: new Map() }
  );
  assert.deepStrictEqual(disk.stt, { apiKey: "" });
});

/* ---------- settings.js: encryption ---------- */

test("a key saved with secure storage is ciphertext on disk and plaintext in memory", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  await saveSealed(settings, withKeys(settings, "sk-stt-secret", "sk-cleanup-secret"));

  const raw = readRaw(dir);
  assert.doesNotMatch(raw, /sk-stt-secret|sk-cleanup-secret/);
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, ciphertextOf("sk-stt-secret"));
  assert.strictEqual(readFile(dir).cleanup.apiKeyEncrypted, ciphertextOf("sk-cleanup-secret"));
  assertPrivate(fileOf(dir));
  assert.deepStrictEqual(strays(dir), []);

  assert.strictEqual(settings.get().stt.apiKey, "sk-stt-secret");
  assert.ok(!("apiKeyEncrypted" in settings.get().stt));
  assert.deepStrictEqual(settings.keyStorage(), {
    secure: true,
    backend: process.platform === "linux" ? "gnome_libsecret" : null,
    unreadable: [],
    unencrypted: [],
  });

  // Reload after save: a new process decrypts the same keys.
  const reloaded = (await loadSettings(t, dir)).settings.get();
  assert.strictEqual(reloaded.stt.apiKey, "sk-stt-secret");
  assert.strictEqual(reloaded.cleanup.apiKey, "sk-cleanup-secret");
  assert.ok(!("apiKeyEncrypted" in reloaded.stt) && !("apiKeyEncrypted" in reloaded.cleanup));
});

test("plaintext keys from an older version are encrypted on load without losing anything", async (t) => {
  const dir = makeDir(t);
  const legacy = {
    hotkey: "Control+Alt+D",
    stt: { engine: "remote", baseUrl: "https://stt.example/v1", apiKey: "sk-old-stt" },
    cleanup: { engine: "remote", apiKey: "sk-old-cleanup", systemPrompt: "My prompt", dictionary: ["Earheart"] },
    customModels: [{ id: "custom-acme", kind: "cleanup" }],
  };
  writeFile(dir, legacy);
  fs.chmodSync(fileOf(dir), 0o644);
  const { settings, state } = await loadSettings(t, dir);

  const cfg = settings.get();
  assert.strictEqual(cfg.stt.apiKey, "sk-old-stt");
  assert.strictEqual(cfg.cleanup.apiKey, "sk-old-cleanup");

  const disk = readFile(dir);
  assert.doesNotMatch(readRaw(dir), /sk-old-/);
  assert.strictEqual(disk.stt.apiKeyEncrypted, ciphertextOf("sk-old-stt"));
  assert.strictEqual(disk.hotkey, "Control+Alt+D");
  assert.strictEqual(disk.stt.baseUrl, "https://stt.example/v1");
  assert.strictEqual(disk.cleanup.systemPrompt, "My prompt");
  assert.deepStrictEqual(disk.cleanup.dictionary, ["Earheart"]);
  assert.deepStrictEqual(disk.customModels, legacy.customModels);
  assertPrivate(fileOf(dir));
  assert.ok(state.logs.some((line) => /encrypted the saved API keys/.test(line)));

  // And it comes back the same after a restart.
  assert.strictEqual((await loadSettings(t, dir)).settings.get().cleanup.apiKey, "sk-old-cleanup");
});

test("without secure storage keys stay plaintext, keep working, and the status says so", async (t) => {
  const dir = makeDir(t);
  // Current format, so no schema migration writes it back either.
  const raw = JSON.stringify({ schemaVersion: SCHEMA_VERSION, stt: { engine: "remote", apiKey: "sk-plain" } });
  writeFile(dir, raw);
  const { settings } = await loadSettings(t, dir, { safeStorage: fakeSafeStorage({ available: false }) });

  assert.strictEqual(settings.get().stt.apiKey, "sk-plain");
  assert.strictEqual(readRaw(dir), raw, "nothing to migrate to: the file is left alone");
  assert.strictEqual(settings.keyStorage().secure, false);

  await saveSealed(settings, withKeys(settings, "sk-new", ""));
  assert.strictEqual(readFile(dir).stt.apiKey, "sk-new");
  assert.ok(!("apiKeyEncrypted" in readFile(dir).stt));
  assertPrivate(fileOf(dir));
  assert.strictEqual((await loadSettings(t, dir, { safeStorage: null })).settings.get().stt.apiKey, "sk-new");
});

test("a failed encryption saves the key in plaintext rather than dropping it", async (t) => {
  const dir = makeDir(t);
  const { settings, state } = await loadSettings(t, dir, { safeStorage: fakeSafeStorage({ failEncrypt: true }) });

  await saveSealed(settings, withKeys(settings, "sk-keep-me", ""));

  assert.strictEqual(readFile(dir).stt.apiKey, "sk-keep-me");
  assert.strictEqual(settings.get().stt.apiKey, "sk-keep-me");
  assert.ok(state.warnings.some((line) => /could not encrypt the stt API key/.test(line)));
});

test("a failed encryption is reported in the key storage status until a write encrypts the key", async (t) => {
  const dir = makeDir(t);
  const storage = fakeSafeStorage();
  const encrypt = storage.encryptStringAsync;
  let fail = true;
  storage.encryptStringAsync = async (text) => {
    if (fail) throw new Error("encryption failed");
    return encrypt(text);
  };
  const { settings } = await loadSettings(t, dir, { safeStorage: storage });
  assert.deepStrictEqual(settings.keyStorage().unencrypted, []);

  await saveSealed(settings, withKeys(settings, "sk-keep-me", ""));
  assert.deepStrictEqual(settings.keyStorage().unencrypted, ["stt"]);

  // A write without sealing first can't encrypt (save() is synchronous)...
  fail = false;
  settings.save({ ...settings.get(), hotkey: "Other" });
  assert.deepStrictEqual(settings.keyStorage().unencrypted, ["stt"]);
  // ...the next sealed one (every form commit) retries.
  await saveSealed(settings, { ...settings.get(), hotkey: "Again" });
  assert.deepStrictEqual(settings.keyStorage().unencrypted, []);
  assert.ok(readFile(dir).stt.apiKeyEncrypted);
});

test("a failed encryption while migrating plaintext keys on load is reported", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, { cleanup: { apiKey: "sk-plain" } });
  const { settings, state } = await loadSettings(t, dir, { safeStorage: fakeSafeStorage({ failEncrypt: true }) });
  assert.deepStrictEqual(settings.keyStorage().unencrypted, ["cleanup"]);
  assert.strictEqual(settings.get().cleanup.apiKey, "sk-plain");
  assert.ok(!state.logs.some((line) => /encrypted the saved API keys/.test(line)));
});

test("a key that can't be decrypted is kept on disk, never shown as the key, and replaced only by a new one", async (t) => {
  const dir = makeDir(t);
  const blob = ciphertextOf("sk-locked");
  writeFile(dir, { hotkey: "H", stt: { engine: "remote", apiKey: "", apiKeyEncrypted: blob } });
  const { settings, state } = await loadSettings(t, dir, { safeStorage: fakeSafeStorage({ failDecrypt: true }) });

  assert.strictEqual(settings.get().stt.apiKey, "");
  assert.ok(!JSON.stringify(settings.get()).includes(blob));
  assert.deepStrictEqual(settings.keyStorage().unreadable, ["stt"]);
  assert.ok(state.warnings.some((line) => /stt API key could not be decrypted/.test(line)));

  // An unrelated save keeps the ciphertext: a keyring unlocked later recovers it.
  settings.save({ ...settings.get(), hotkey: "Other" });
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, blob);
  assert.strictEqual((await loadSettings(t, dir)).settings.get().stt.apiKey, "sk-locked");

  // Entering a key replaces it.
  await saveSealed(settings, withKeys(settings, "sk-fresh", ""));
  assert.deepStrictEqual(settings.keyStorage().unreadable, []);
  assert.strictEqual((await loadSettings(t, dir)).settings.get().stt.apiKey, "sk-fresh");
});

/* ---------- settings.js: app `ready` ---------- */

test("before init keys are not decrypted, not cached, and saving is refused", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, {
    hotkey: "H",
    stt: { apiKey: "", apiKeyEncrypted: ciphertextOf("sk-after-ready") },
    cleanup: { apiKey: "sk-plain-cleanup" },
  });
  const before = readRaw(dir);
  const { settings, state } = await loadSettings(t, dir, { ready: false });

  const early = settings.get();
  assert.strictEqual(early.stt.apiKey, "", "the ciphertext is never handed out as the key");
  assert.ok(!("apiKeyEncrypted" in early.stt));
  assert.strictEqual(early.cleanup.apiKey, "sk-plain-cleanup");
  // Coded, so a window shows translated text (main/error-text.js), not this.
  assert.throws(() => settings.save(early), { code: "SETTINGS_NOT_READY", message: /before the app is ready/ });
  await assert.rejects(settings.init(), /before the app is ready/);
  assert.strictEqual(readRaw(dir), before, "nothing is written before ready");

  // Ready, but init() not awaited yet: still nothing decrypted or saved.
  state.ready = true;
  assert.strictEqual(settings.get().stt.apiKey, "");
  assert.throws(() => settings.save(early), { code: "SETTINGS_NOT_READY", message: /before they are loaded/ });
  assert.strictEqual(settings.keyStorage().secure, false);
  assert.strictEqual(readRaw(dir), before);

  await settings.init();
  assert.strictEqual(settings.get().stt.apiKey, "sk-after-ready");
  assert.doesNotMatch(readRaw(dir), /sk-plain-cleanup/, "the plaintext key migrates in init");
});

/* ---------- settings.js: crash safety ---------- */

test("an interrupted write leaves the previous settings intact and no temp file", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  await saveSealed(settings, withKeys(settings, "sk-before", ""));
  const before = readRaw(dir);

  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = (target, data, ...rest) => {
    // Half the bytes reach the temp file, then the disk fills up.
    originalWrite(target, String(data).slice(0, 20), ...rest);
    throw new Error("ENOSPC: simulated disk full");
  };
  try {
    assert.throws(() => settings.save({ ...withKeys(settings, "sk-after", ""), hotkey: "New" }), /ENOSPC/);
  } finally {
    fs.writeFileSync = originalWrite;
  }

  assert.strictEqual(readRaw(dir), before);
  assert.deepStrictEqual(strays(dir), []);
  assert.strictEqual(settings.get().stt.apiKey, "sk-before");
  assert.strictEqual((await loadSettings(t, dir)).settings.get().stt.apiKey, "sk-before");
});

test("a temp file left by a crash neither loads nor loosens the new file's permissions", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, { hotkey: "Saved" });
  // A crash of another process mid-write, and one that reused our pid.
  fs.writeFileSync(path.join(dir, "settings.json.99999.tmp"), '{"hotkey":"Torn');
  const ownTmp = path.join(dir, `settings.json.${process.pid}.tmp`);
  fs.writeFileSync(ownTmp, "{", { mode: 0o644 });
  fs.chmodSync(ownTmp, 0o644);
  const { settings } = await loadSettings(t, dir);

  assert.strictEqual(settings.get().hotkey, "Saved");
  settings.save({ ...settings.get(), hotkey: "Next" });
  assert.strictEqual(readFile(dir).hotkey, "Next");
  assertPrivate(fileOf(dir));
  assert.ok(!fs.existsSync(ownTmp));
});

test("a malformed settings file is preserved as a backup before defaults are used", async (t) => {
  for (const content of ['{"hotkey":"Mine","stt":{"apiKey":"sk-x"', "", "[]", "null", "42"]) {
    const dir = makeDir(t);
    writeFile(dir, content);
    fs.chmodSync(fileOf(dir), 0o644);
    const { settings, state } = await loadSettings(t, dir);

    assert.strictEqual(settings.get().hotkey, settings.DEFAULTS.hotkey, JSON.stringify(content));
    const backups = fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt-"));
    assert.strictEqual(backups.length, 1, JSON.stringify(content));
    assert.strictEqual(fs.readFileSync(path.join(dir, backups[0]), "utf8"), content);
    assertPrivate(path.join(dir, backups[0]));
    assert.ok(state.warnings.some((line) => line.includes(backups[0])));

    // A later save writes a fresh file and leaves the backup alone.
    settings.save(settings.get());
    assert.strictEqual(fs.readFileSync(path.join(dir, backups[0]), "utf8"), content);
  }
});

test("a malformed settings file is reported once, with where it was kept", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, "{ not json");
  const { settings } = await loadSettings(t, dir);
  const problem = settings.takeLoadProblem();
  assert.strictEqual(problem.reason, "corrupt");
  assert.ok(problem.backup.startsWith(path.join(dir, "settings.json.corrupt-")), problem.backup);
  assert.strictEqual(fs.readFileSync(problem.backup, "utf8"), "{ not json");
  assert.strictEqual(settings.takeLoadProblem(), null, "told once");
});

test("a settings file that can't be read is moved aside, not overwritten", async (t) => {
  const dir = makeDir(t);
  // Something that exists but can't be read as a file (EISDIR), holding data.
  fs.mkdirSync(fileOf(dir));
  fs.writeFileSync(path.join(fileOf(dir), "keep.txt"), "mine");
  const { settings, state } = await loadSettings(t, dir);

  const problem = settings.takeLoadProblem();
  assert.strictEqual(problem.reason, "unreadable");
  assert.strictEqual(fs.readFileSync(path.join(problem.backup, "keep.txt"), "utf8"), "mine");
  assert.ok(
    state.warnings.some((line) => line.includes(problem.backup)),
    state.warnings.join("\n")
  );
  settings.save({ ...settings.get(), hotkey: "Fresh" });
  assert.strictEqual(readFile(dir).hotkey, "Fresh");
  assert.strictEqual(fs.readFileSync(path.join(problem.backup, "keep.txt"), "utf8"), "mine");
});

test("a settings file without read permission is moved aside intact before defaults load", async (t) => {
  if (process.getuid?.() === 0 || process.platform === "win32") {
    t.skip("root reads any file; Windows has no mode bits");
    return;
  }
  const dir = makeDir(t);
  const content = JSON.stringify({ hotkey: "Mine", stt: { apiKey: "sk-mine" } });
  writeFile(dir, content);
  fs.chmodSync(fileOf(dir), 0o000);
  const { settings } = await loadSettings(t, dir);

  const problem = settings.takeLoadProblem();
  assert.strictEqual(problem.reason, "unreadable");
  assert.strictEqual(settings.get().hotkey, settings.DEFAULTS.hotkey);
  settings.save({ ...settings.get(), hotkey: "Fresh" });
  fs.chmodSync(problem.backup, 0o600);
  assert.strictEqual(fs.readFileSync(problem.backup, "utf8"), content, "the user's file survives the next save");
});

// fs.readFileSync failing with `code` for settings.json only (require() and
// everything else read normally), `times` times or for good, while `fn` runs.
async function withReadFailing(dir, code, times, fn) {
  const original = fs.readFileSync;
  const reads = { failed: 0 };
  fs.readFileSync = (file, ...rest) => {
    if (file === fileOf(dir) && reads.failed < times) {
      reads.failed++;
      throw Object.assign(new Error(`${code}: simulated`), { code });
    }
    return original(file, ...rest);
  };
  try {
    return { result: await fn(), reads };
  } finally {
    fs.readFileSync = original;
  }
}

const backupsIn = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt-"));

test("a settings read that fails briefly (EBUSY, EPERM, EAGAIN, EMFILE) is retried, not moved aside", async (t) => {
  for (const code of ["EBUSY", "EPERM", "EAGAIN", "EMFILE"]) {
    const dir = makeDir(t);
    writeFile(dir, { schemaVersion: SCHEMA_VERSION, hotkey: "Mine" });
    const before = readRaw(dir);
    const { result: settings, reads } = await withReadFailing(
      dir,
      code,
      1,
      async () => (await loadSettings(t, dir)).settings
    );

    assert.strictEqual(reads.failed, 1, code);
    assert.strictEqual(settings.get().hotkey, "Mine", code);
    assert.deepStrictEqual(backupsIn(dir), [], code);
    assert.strictEqual(settings.takeLoadProblem(), null, code);
    assert.strictEqual(settings.isFirstRun(), false, code);
    assert.strictEqual(readRaw(dir), before, code);
  }
});

test("a settings file still locked after the retries is left in place and never written over", async (t) => {
  const dir = makeDir(t);
  // Unversioned, so a successful load would stamp it: a blocked one must not.
  const content = JSON.stringify({ hotkey: "Mine", stt: { apiKey: "sk-mine" } });
  writeFile(dir, content);
  const { result: settings, reads } = await withReadFailing(dir, "EBUSY", Number.POSITIVE_INFINITY, async () => {
    const { settings } = await loadSettings(t, dir);
    // Within the session too: a later save is refused, not written over it.
    assert.throws(() => settings.save({ ...settings.get(), hotkey: "Clobber" }), {
      code: "SETTINGS_FILE_BLOCKED",
    });
    return settings;
  });

  assert.ok(reads.failed > 1, "the read was retried");
  assert.strictEqual(readRaw(dir), content, "the file is untouched");
  assert.deepStrictEqual(backupsIn(dir), []);
  assert.strictEqual(settings.get().hotkey, settings.DEFAULTS.hotkey, "this session runs on defaults");
  assert.strictEqual(settings.isFirstRun(), false, "the wizard does not run again");
  assert.deepStrictEqual(settings.takeLoadProblem(), { reason: "unreadable", backup: null });
  assert.throws(() => settings.save({ ...settings.get(), hotkey: "Later" }), { code: "SETTINGS_FILE_BLOCKED" });
  assert.strictEqual(readRaw(dir), content);
});

test("a lock seen by an early read is forgotten once init() reads the file", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, { schemaVersion: SCHEMA_VERSION, hotkey: "Mine" });
  const { result: settings } = await withReadFailing(dir, "EBUSY", Number.POSITIVE_INFINITY, async () => {
    const { settings } = await loadSettings(t, dir, { init: false });
    assert.strictEqual(settings.get().hotkey, settings.DEFAULTS.hotkey);
    return settings;
  });
  await settings.init();

  assert.strictEqual(settings.get().hotkey, "Mine");
  assert.strictEqual(settings.takeLoadProblem(), null);
  settings.save({ ...settings.get(), hotkey: "Next" });
  assert.strictEqual(readFile(dir).hotkey, "Next");
});

// The one-time stamp write at init must carry every key as it was: sealed
// ciphertext, ciphertext that couldn't be decrypted, and a plaintext key where
// there is no secure storage.
test("stamping an unversioned file at init keeps every saved key", async (t) => {
  const stamped = (dir) => readFile(dir).schemaVersion === SCHEMA_VERSION;
  const sealed = ciphertextOf("sk-sealed");

  const readable = makeDir(t);
  writeFile(readable, { hotkey: "A", stt: { engine: "remote", apiKey: "", apiKeyEncrypted: sealed } });
  const one = await loadSettings(t, readable);
  assert.ok(stamped(readable));
  assert.strictEqual(readFile(readable).stt.apiKeyEncrypted, sealed);
  assert.strictEqual(one.settings.get().stt.apiKey, "sk-sealed");
  assert.doesNotMatch(readRaw(readable), /sk-sealed/);

  const locked = makeDir(t);
  writeFile(locked, { stt: { engine: "remote", apiKey: "", apiKeyEncrypted: sealed } });
  await loadSettings(t, locked, { safeStorage: fakeSafeStorage({ failDecrypt: true }) });
  assert.ok(stamped(locked));
  assert.strictEqual(readFile(locked).stt.apiKeyEncrypted, sealed, "an undecryptable key stays on disk");

  const plain = makeDir(t);
  writeFile(plain, { stt: { engine: "remote", apiKey: "sk-plain" } });
  const three = await loadSettings(t, plain, { safeStorage: fakeSafeStorage({ available: false }) });
  assert.ok(stamped(plain));
  assert.strictEqual(readFile(plain).stt.apiKey, "sk-plain");
  assert.strictEqual(three.settings.get().stt.apiKey, "sk-plain");
});

test("a settings file that can be neither read nor moved aside is never written over", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, "{ not json");
  const originalRename = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  };
  let settings;
  try {
    ({ settings } = await loadSettings(t, dir));
  } finally {
    fs.renameSync = originalRename;
  }
  assert.deepStrictEqual(settings.takeLoadProblem(), { reason: "corrupt", backup: null });
  assert.strictEqual(settings.get().hotkey, settings.DEFAULTS.hotkey);
  assert.throws(() => settings.save({ ...settings.get(), hotkey: "Clobber" }), {
    code: "SETTINGS_FILE_BLOCKED",
    message: /not overwritten/,
  });
  assert.strictEqual(readRaw(dir), "{ not json");
});

// The stamp written at first launch carries what sanitize made of a
// hand-edited file, so it must not persist a 5 s timeout for 0 or a History
// limit clamped below the user's.
test("stamping a hand-edited unversioned file keeps timeout 0 as the default and the History limit", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, fs.readFileSync(path.join(__dirname, "fixtures", "settings", "v0.43.0-hand-edited.json"), "utf8"));
  const { settings } = await loadSettings(t, dir);
  const disk = readFile(dir);
  assert.strictEqual(disk.schemaVersion, SCHEMA_VERSION);
  for (const cfg of [settings.get(), disk]) {
    assert.strictEqual(cfg.stt.timeoutMs, 120000);
    assert.strictEqual(cfg.cleanup.timeoutMs, 120000);
    assert.strictEqual(cfg.history.limit, 50000);
  }
});

// M3: an older file is migrated once and written back at the current schema
// version; from then on a deliberate value that happens to equal an old
// default (60 s cleanup timeout) is the user's, not a leftover to lift.
test("an unversioned file is migrated once, stamped, and never second-guessed after", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, fs.readFileSync(path.join(__dirname, "fixtures", "settings", "v0.8.0.json"), "utf8"));
  const { settings } = await loadSettings(t, dir);
  assert.strictEqual(settings.get().cleanup.timeoutMs, 120000, "the old default is lifted");
  assert.strictEqual(settings.get().stt.livePreview.chunkSeconds, 10);
  const disk = readFile(dir);
  assert.strictEqual(disk.schemaVersion, SCHEMA_VERSION, "written back at the current version on load");
  assert.strictEqual(disk.cleanup.timeoutMs, 120000);
  assert.strictEqual(disk.cleanup.style, "custom");
  assert.strictEqual(disk.cleanup.temperature, undefined);

  // The user sets 60 s by hand; it survives every later load.
  writeFile(dir, { ...disk, cleanup: { ...disk.cleanup, timeoutMs: 60000 } });
  const again = await loadSettings(t, dir);
  assert.strictEqual(again.settings.get().cleanup.timeoutMs, 60000);
  const third = await loadSettings(t, dir);
  assert.strictEqual(third.settings.get().cleanup.timeoutMs, 60000);
});

test("save() stamps the current schema version whatever the caller passes", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  settings.save({ ...settings.get(), schemaVersion: 1 });
  assert.strictEqual(readFile(dir).schemaVersion, SCHEMA_VERSION);
  settings.save({ ...settings.get(), schemaVersion: SCHEMA_VERSION + 7 });
  assert.strictEqual(readFile(dir).schemaVersion, SCHEMA_VERSION);
});

// M3: the save path is sanitized too (a renderer payload, any main writer).
test("save() holds every field to its rules: a bad history limit or enum never reaches disk", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  const cfg = settings.get();
  const saved = settings.save({
    ...cfg,
    history: { ...cfg.history, limit: -1 },
    output: { ...cfg.output, mode: "type-it", pasteDelayMs: 1e9 },
    stt: { ...cfg.stt, engine: "cloud" },
  });
  assert.strictEqual(saved.history.limit, 100);
  assert.strictEqual(saved.output.mode, "paste");
  assert.strictEqual(saved.output.pasteDelayMs, 5000);
  assert.strictEqual(saved.stt.engine, "builtin");
  assert.deepStrictEqual(
    [readFile(dir).history.limit, readFile(dir).output.mode, readFile(dir).stt.engine],
    [100, "paste", "builtin"]
  );
});

test("a missing settings file is a first run, not a corrupt one", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  assert.strictEqual(settings.get().hotkey, settings.DEFAULTS.hotkey);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(settings.isFirstRun(), true);
});

/* ---------- what the renderer gets ---------- */

test("settings:get tells the renderer which keys are set and how they are stored, never the key or ciphertext", async (t) => {
  const dir = makeDir(t);
  const blob = ciphertextOf("sk-for-the-form");
  writeFile(dir, { stt: { engine: "remote", apiKey: "", apiKeyEncrypted: blob } });
  const { handlers, settings } = await loadIpc(t, dir);

  const payload = handlers["settings:get"]();
  assert.ok(!("apiKey" in payload.settings.stt));
  assert.ok(!JSON.stringify(payload).includes("sk-for-the-form"));
  assert.ok(!JSON.stringify(payload).includes("apiKeyEncrypted"));
  assert.ok(!JSON.stringify(payload).includes(blob));
  assert.deepStrictEqual(payload.keys, { stt: true, cleanup: false, commands: false });
  assert.deepStrictEqual(payload.keyStorage, {
    secure: true,
    backend: process.platform === "linux" ? "gnome_libsecret" : null,
    unreadable: [],
    unencrypted: [],
  });
  assert.strictEqual(settings.get().stt.apiKey, "sk-for-the-form", "main keeps the usable key");
});

test("settings:get reports an undecryptable key as not set and unreadable", async (t) => {
  const dir = makeDir(t);
  const blob = ciphertextOf("sk-locked");
  writeFile(dir, { cleanup: { engine: "remote", apiKey: "", apiKeyEncrypted: blob } });
  const { handlers } = await loadIpc(t, dir, { safeStorage: fakeSafeStorage({ failDecrypt: true }) });

  const payload = handlers["settings:get"]();
  assert.strictEqual(payload.keys.cleanup, false);
  assert.ok(!JSON.stringify(payload).includes(blob));
  assert.deepStrictEqual(payload.keyStorage.unreadable, ["cleanup"]);
});

test("a form save leaves an undecryptable stored key on disk", async (t) => {
  const dir = makeDir(t);
  const blob = ciphertextOf("sk-locked");
  writeFile(dir, { cleanup: { engine: "remote", apiKey: "", apiKeyEncrypted: blob } });
  const { handlers } = await loadIpc(t, dir, { safeStorage: fakeSafeStorage({ failDecrypt: true }) });

  const { settings: form } = handlers["settings:get"]();
  await handlers["settings:save"]({}, { settings: { ...form, hotkey: "Other" }, baseline: {} });
  assert.strictEqual(readFile(dir).cleanup.apiKeyEncrypted, blob);
  assert.strictEqual(readFile(dir).hotkey, "Other");
});

// The wizard shows no API keys and has no way to remove one, so its save
// can't name keys to clear; only Settings removes a key it couldn't decrypt.
test("the wizard's save can't remove a saved key; Settings' can", async (t) => {
  const dir = makeDir(t);
  const blob = ciphertextOf("sk-locked");
  writeFile(dir, {
    stt: { engine: "remote", apiKey: "", apiKeyEncrypted: blob },
    cleanup: { engine: "remote", apiKey: "", apiKeyEncrypted: blob },
  });
  const { handlers } = await loadIpc(t, dir, { safeStorage: fakeSafeStorage({ failDecrypt: true }) });
  const { settings: form } = handlers["settings:get"]();

  let refused;
  try {
    refused = await handlers["wizard:complete"](
      {},
      { settings: { ...form, hotkey: "F9" }, baseline: {}, clearKeys: ["stt", "cleanup"] }
    );
  } catch (err) {
    refused = err;
  }
  assert.ok(!refused?.settings, "a wizard save naming keys to clear is refused");
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, blob);
  assert.strictEqual(readFile(dir).cleanup.apiKeyEncrypted, blob);

  const wizard = await handlers["wizard:complete"]({}, { settings: { ...form, hotkey: "F9" }, baseline: {} });
  assert.ok(wizard.settings);
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, blob);
  assert.strictEqual(readFile(dir).cleanup.apiKeyEncrypted, blob);

  const cleared = await handlers["settings:save"](
    {},
    { settings: { ...form, hotkey: "F9" }, baseline: {}, clearKeys: ["stt"] }
  );
  assert.ok(cleared.settings);
  assert.ok(!("apiKeyEncrypted" in readFile(dir).stt), "Settings still removes a key the user cleared");
  assert.strictEqual(readFile(dir).cleanup.apiKeyEncrypted, blob);
});

// Retained audio (#343) is fail closed: "keep recordings" can only be saved
// on where the same OS-backed storage that protects API keys is available.
test("keeping recordings can't be turned on without secure storage", async (t) => {
  for (const safeStorage of [
    fakeSafeStorage({ available: false }),
    ...(process.platform === "linux" ? [fakeSafeStorage({ backend: "basic_text" })] : []),
  ]) {
    const dir = makeDir(t);
    const { settings } = await loadSettings(t, dir, { safeStorage });
    assert.strictEqual(settings.get().recordings.keep, false, "off by default");
    const cfg = settings.get();
    settings.save({ ...cfg, recordings: { ...cfg.recordings, keep: true } });
    assert.strictEqual(settings.get().recordings.keep, false);
    assert.strictEqual(readFile(dir).recordings.keep, false);
  }
});

test("keeping recordings turns on with secure storage, and its limits are clamped", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  const cfg = settings.get();
  assert.deepStrictEqual(cfg.recordings, { keep: false, maxAgeDays: 30, maxMegabytes: 1024 });
  settings.save({ ...cfg, recordings: { keep: true, maxAgeDays: 0, maxMegabytes: 1e9 } });
  assert.deepStrictEqual(settings.get().recordings, { keep: true, maxAgeDays: 1, maxMegabytes: 10240 });
  settings.save({ ...cfg, recordings: { keep: "yes", maxAgeDays: Number.NaN, maxMegabytes: 49 } });
  assert.deepStrictEqual(settings.get().recordings, { keep: false, maxAgeDays: 30, maxMegabytes: 50 });
});

test("usage counting is on by default, and its typing baseline is clamped to 10–200 WPM", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  const cfg = settings.get();
  assert.deepStrictEqual(cfg.usage, { enabled: true, typingWpm: 40 });
  settings.save({ ...cfg, usage: { enabled: false, typingWpm: 5 } });
  assert.deepStrictEqual(settings.get().usage, { enabled: false, typingWpm: 10 });
  settings.save({ ...cfg, usage: { enabled: true, typingWpm: 900.4 } });
  assert.strictEqual(settings.get().usage.typingWpm, 200);
  settings.save({ ...cfg, usage: { enabled: true, typingWpm: Number.NaN } });
  assert.strictEqual(settings.get().usage.typingWpm, 40);
  assert.strictEqual(readFile(dir).usage.typingWpm, 40);
});

/* ---------- async safeStorage (Electron 45+) ---------- */

// Chromium's Linux "v10" ciphertext: AES-128-CBC under the password
// hardcoded into Chromium ("peanuts"), what basic_text writes.
function hardcodedKeyCiphertext(text) {
  const crypto = require("node:crypto");
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from("v10"), cipher.update(text, "utf8"), cipher.final()]);
}

// Seen under Electron 45 with --password-store=gnome-libsecret and no
// reachable keyring: the backend is named, async encryption is "available",
// but the async encryptor seals with the hardcoded password. The deprecated
// sync isEncryptionAvailable() said no there; secure must stay false.
test("a keyring backend whose async encryptor falls back to the hardcoded key is not secure", async () => {
  const fallback = asyncOnly({
    backend: () => "gnome_libsecret",
    encrypt: hardcodedKeyCiphertext,
    decrypt: () => {
      throw new Error("unused");
    },
  });
  const status = await secretStore.storageStatus(fallback, "linux");
  assert.deepStrictEqual(status, { secure: false, backend: "gnome_libsecret" });
  // Real keyring ciphertext ("v11") is.
  const keyring = asyncOnly({
    backend: () => "gnome_libsecret",
    encrypt: (text) => Buffer.concat([Buffer.from("v11"), Buffer.from(text)]),
    decrypt: () => "",
  });
  assert.strictEqual((await secretStore.storageStatus(keyring, "linux")).secure, true);
});

// A keyring that rotated its key: blobs from the old key ("old:") still
// decrypt but ask for re-encryption; new ones are "new:".
function rotatedSafeStorage({ failEncrypt = false } = {}) {
  return asyncOnly({
    encrypt(text) {
      if (failEncrypt) throw new Error("encryption failed");
      return Buffer.from(`new:${text}`);
    },
    decrypt(buffer) {
      const text = buffer.toString();
      if (!/^(old|new):/.test(text)) throw new Error("decryption failed");
      return text.slice(4);
    },
    reEncrypt: (buffer) => buffer.toString().startsWith("old:"),
  });
}
const b64 = (text) => Buffer.from(text).toString("base64");

test("a key safeStorage asks to re-encrypt (shouldReEncrypt) is re-encrypted and saved at init", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, {
    hotkey: "H",
    stt: { apiKey: "", apiKeyEncrypted: b64("old:sk-rotated") },
    cleanup: { apiKey: "", apiKeyEncrypted: b64("new:sk-current") },
  });
  const { settings, state } = await loadSettings(t, dir, { safeStorage: rotatedSafeStorage() });

  assert.strictEqual(settings.get().stt.apiKey, "sk-rotated");
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, b64("new:sk-rotated"));
  assert.strictEqual(readFile(dir).cleanup.apiKeyEncrypted, b64("new:sk-current"), "a current blob is left as it was");
  assert.strictEqual(readFile(dir).hotkey, "H");
  assert.deepStrictEqual(settings.keyStorage().unencrypted, []);
  assert.ok(state.logs.some((line) => /re-encrypted the saved API keys \(stt\)/.test(line)));
});

test("a failed re-encryption keeps the old ciphertext, which still decrypts, never plaintext", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, { stt: { apiKey: "", apiKeyEncrypted: b64("old:sk-rotated") } });
  const { settings } = await loadSettings(t, dir, { safeStorage: rotatedSafeStorage({ failEncrypt: true }) });

  assert.strictEqual(settings.get().stt.apiKey, "sk-rotated");
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, b64("old:sk-rotated"));
  assert.doesNotMatch(readRaw(dir), /sk-rotated/);
  assert.deepStrictEqual(settings.keyStorage().unencrypted, []);
});

test("an unchanged key is not encrypted again on later saves: its ciphertext is reused", async (t) => {
  const dir = makeDir(t);
  const storage = fakeSafeStorage();
  let encryptions = 0;
  const encrypt = storage.encryptStringAsync;
  storage.encryptStringAsync = async (text) => {
    if (text === "sk-saved") encryptions++;
    return encrypt(text);
  };
  writeFile(dir, { stt: { apiKey: "", apiKeyEncrypted: ciphertextOf("sk-saved") } });
  const { settings } = await loadSettings(t, dir, { safeStorage: storage });

  settings.save({ ...settings.get(), hotkey: "Tray" });
  await saveSealed(settings, { ...settings.get(), hotkey: "Form" });
  assert.strictEqual(encryptions, 0);
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, ciphertextOf("sk-saved"));
  assert.deepStrictEqual(settings.keyStorage().unencrypted, []);
});

test("a key entered in the form is encrypted before it reaches disk, never written in plaintext", async (t) => {
  const dir = makeDir(t);
  const { handlers, settings } = await loadIpc(t, dir);
  const writes = [];
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = (target, data, ...rest) => {
    writes.push(String(data));
    return originalWrite(target, data, ...rest);
  };
  try {
    const { settings: form } = handlers["settings:get"]();
    const response = await handlers["settings:save"](
      {},
      {
        settings: { ...form, stt: { ...form.stt, apiKey: "sk-typed-in-form" } },
        baseline: {},
      }
    );
    assert.deepStrictEqual(response.keyStorage.unencrypted, []);
  } finally {
    fs.writeFileSync = originalWrite;
  }
  assert.ok(writes.length > 0);
  assert.ok(
    writes.every((data) => !data.includes("sk-typed-in-form")),
    "no write carries the plaintext key"
  );
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, ciphertextOf("sk-typed-in-form"));
  assert.strictEqual(settings.get().stt.apiKey, "sk-typed-in-form");
});

test("a save before sealing writes the key plaintext and reports it, rather than dropping it", async (t) => {
  const dir = makeDir(t);
  const { settings, state } = await loadSettings(t, dir);
  settings.save(withKeys(settings, "sk-unsealed", ""));
  assert.strictEqual(readFile(dir).stt.apiKey, "sk-unsealed");
  assert.deepStrictEqual(settings.keyStorage().unencrypted, ["stt"]);
  assert.ok(state.warnings.some((line) => /stt API key is saved unencrypted/.test(line)));
});

test("init runs once, however many callers await it", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, { stt: { apiKey: "sk-plain" } });
  const { settings } = await loadSettings(t, dir, { init: false });
  await Promise.all([settings.init(), settings.init()]);
  await settings.init();
  assert.strictEqual(settings.get().stt.apiKey, "sk-plain");
  assert.strictEqual(readFile(dir).stt.apiKeyEncrypted, ciphertextOf("sk-plain"));
});

/* ---------- voice commands (#344) ---------- */

test("the voice command service key is encrypted at rest like the other remote keys", async (t) => {
  const dir = makeDir(t);
  const { settings } = await loadSettings(t, dir);
  const cfg = settings.get();
  await saveSealed(settings, {
    ...cfg,
    commands: {
      ...cfg.commands,
      engine: "remote",
      baseUrl: "https://llm.example/v1",
      model: "m",
      apiKey: "sk-command-secret",
    },
  });

  assert.doesNotMatch(readRaw(dir), /sk-command-secret/);
  assert.strictEqual(readFile(dir).commands.apiKeyEncrypted, ciphertextOf("sk-command-secret"));
  assert.strictEqual(readFile(dir).commands.apiKey, "");
  assert.strictEqual(settings.get().commands.apiKey, "sk-command-secret");
  assert.ok(!("apiKeyEncrypted" in settings.get().commands));
  assert.strictEqual((await loadSettings(t, dir)).settings.get().commands.apiKey, "sk-command-secret");
});

test("voice commands default to local, off the hotkey and with no remote address", async (t) => {
  const { settings } = await loadSettings(t, makeDir(t));
  const { commands } = settings.get();
  assert.strictEqual(commands.engine, "builtin");
  assert.strictEqual(commands.hotkey, "");
  assert.strictEqual(commands.baseUrl, "");
  assert.strictEqual(commands.apiKey, "");
  assert.strictEqual(commands.allowApply, true);
});

test("voice command limits are clamped like the other numeric settings", async (t) => {
  const dir = makeDir(t);
  writeFile(dir, { commands: { timeoutMs: 1, maxOutputTokens: 99999999 } });
  const { commands } = (await loadSettings(t, dir)).settings.get();
  assert.strictEqual(commands.timeoutMs, 5000);
  assert.strictEqual(commands.maxOutputTokens, 8192);
});

// A saved key belongs to the server it was saved for. A form save that moves a
// section to another server (a different origin) without a new key drops the
// saved one, rather than sending it to the new server, and says which
// sections it dropped so Settings can ask for the key again.
async function savedForm(t, dir, stored, options) {
  writeFile(dir, stored);
  const loaded = await loadIpc(t, dir, options);
  const { settings: form } = loaded.handlers["settings:get"]();
  return { ...loaded, form };
}

test("moving a section to another server without a new key drops its saved key", async (t) => {
  const dir = makeDir(t);
  const { handlers, settings, form } = await savedForm(t, dir, {
    stt: { engine: "remote", baseUrl: "https://stt.example/v1", apiKey: "sk-stt-secret" },
    cleanup: { engine: "remote", baseUrl: "https://llm.example/v1", apiKey: "sk-cleanup-secret" },
  });

  const result = await handlers["settings:save"](
    {},
    {
      settings: { ...form, stt: { ...form.stt, baseUrl: "https://elsewhere.example/v1", apiKey: "" } },
      baseline: {},
    }
  );
  assert.deepStrictEqual(result.droppedKeys, ["stt"]);
  assert.strictEqual(result.keys.stt, false);
  assert.strictEqual(result.keys.cleanup, true, "an unmoved section keeps its key");
  assert.strictEqual(settings.get().stt.apiKey, "");
  assert.strictEqual(settings.get().stt.baseUrl, "https://elsewhere.example/v1");
  assert.ok(!("apiKeyEncrypted" in readFile(dir).stt), "nothing of the old key stays on disk");
  assert.strictEqual(settings.get().cleanup.apiKey, "sk-cleanup-secret");
});

test("a new path, or another spelling of the same server, keeps the saved key", async (t) => {
  const dir = makeDir(t);
  const { handlers, settings, form } = await savedForm(t, dir, {
    cleanup: { engine: "remote", baseUrl: "https://llm.example/v1", apiKey: "sk-cleanup-secret" },
  });
  for (const baseUrl of ["https://llm.example/v2/", " https://LLM.example:443/v1 "]) {
    const result = await handlers["settings:save"](
      {},
      { settings: { ...form, cleanup: { ...form.cleanup, baseUrl } }, baseline: {} }
    );
    assert.deepStrictEqual(result.droppedKeys, [], baseUrl);
    assert.strictEqual(settings.get().cleanup.apiKey, "sk-cleanup-secret", baseUrl);
  }
});

test("a key typed with the new server is saved for it", async (t) => {
  const dir = makeDir(t);
  const { handlers, settings, form } = await savedForm(t, dir, {
    commands: { engine: "remote", baseUrl: "https://llm.example/v1", apiKey: "sk-old", model: "m" },
  });
  const result = await handlers["settings:save"](
    {},
    {
      settings: { ...form, commands: { ...form.commands, baseUrl: "http://10.0.0.2:8080/v1", apiKey: "sk-new" } },
      baseline: {},
    }
  );
  assert.deepStrictEqual(result.droppedKeys, []);
  assert.strictEqual(settings.get().commands.apiKey, "sk-new");
});

test("moving to another server also drops a saved key that couldn't be decrypted", async (t) => {
  const dir = makeDir(t);
  const blob = ciphertextOf("sk-locked");
  const { handlers, form } = await savedForm(
    t,
    dir,
    {
      cleanup: { engine: "remote", baseUrl: "https://llm.example/v1", apiKey: "", apiKeyEncrypted: blob },
    },
    { safeStorage: fakeSafeStorage({ failDecrypt: true }) }
  );

  const result = await handlers["settings:save"](
    {},
    {
      settings: { ...form, cleanup: { ...form.cleanup, baseUrl: "https://other.example/v1" } },
      baseline: {},
    }
  );
  assert.deepStrictEqual(result.droppedKeys, ["cleanup"]);
  assert.ok(!("apiKeyEncrypted" in readFile(dir).cleanup), "the locked key would reach the new server once unlocked");
  assert.deepStrictEqual(result.keyStorage.unreadable, []);
});

// Live apply (renderer/settings.js) sends a base URL field on every typing
// pause, as baseUrlToApply (renderer/forms/controls.js) shapes it. Typing a
// section's address over, a character at a time with a save at each pause,
// and ending on the same server keeps its saved key; only finishing the edit
// on another server drops it.
test("typing a base URL over with pauses keeps the key; ending on another server drops it", async (t) => {
  const { baseUrlToApply } = await import("../renderer/forms/controls.js");
  const original = {
    stt: "http://127.0.0.1:8484/v1",
    cleanup: "http://127.0.0.1:11434/v1",
    commands: "https://llm.example/v1",
  };
  for (const section of ["stt", "cleanup", "commands"]) {
    const dir = makeDir(t);
    const { handlers, settings, form } = await savedForm(t, dir, {
      [section]: { engine: "remote", baseUrl: original[section], apiKey: `sk-${section}-secret` },
    });
    let shown = form;
    const pause = async (typed, editing) => {
      const baseUrl = baseUrlToApply({ typed, saved: shown[section].baseUrl, editing });
      const result = await handlers["settings:save"](
        {},
        { settings: { ...shown, [section]: { ...shown[section], baseUrl, apiKey: "" } }, baseline: {} }
      );
      assert.ok(result.settings, `${section}: ${typed}`);
      shown = result.settings;
      return result;
    };
    // Select all and type over it: every prefix, then a typo backed out.
    const url = original[section];
    for (let n = 1; n <= url.length; n++) await pause(url.slice(0, n), true);
    await pause(`${url}x`, true);
    await pause(url, true);
    const done = await pause(url, false);
    assert.deepStrictEqual(done.droppedKeys, [], section);
    assert.strictEqual(settings.get()[section].apiKey, `sk-${section}-secret`, `${section} keeps its key`);
    assert.strictEqual(settings.get()[section].baseUrl, url);
    // A genuinely different server, once the edit ends, drops it.
    await pause("https://elsewhere.example/v1", true);
    assert.strictEqual(settings.get()[section].apiKey, `sk-${section}-secret`, `${section}: mid-edit move waits`);
    const moved = await pause("https://elsewhere.example/v1", false);
    assert.deepStrictEqual(moved.droppedKeys, [section]);
    assert.strictEqual(settings.get()[section].apiKey, "", `${section} drops its key on a real move`);
  }
});

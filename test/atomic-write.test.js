// One durable replace-a-file helper for every small store in userData
// (#427 audit 01 L9): settings, history, usage, the RTF estimate, retained
// audio and the ducking marker each had their own, and only settings fsynced.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { writeFileAtomic } = require("../main/util/atomic-write");
const { DELAYS_MS } = require("../main/util/retry-sync");
const { stubModules, withStubs } = require("./helpers/stub-modules");
const { asyncOnly } = require("./helpers/safe-storage");

const POSIX = process.platform !== "win32";

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The real fs, with every call that matters for durability recorded in order.
function recording(overrides = {}) {
  const calls = [];
  const fsImpl = { ...fs };
  for (const name of ["rmSync", "writeFileSync", "openSync", "fsyncSync", "closeSync", "renameSync", "unlinkSync"]) {
    fsImpl[name] = (...args) => {
      calls.push([name, typeof args[0] === "string" ? path.basename(args[0]) : args[0]]);
      return (overrides[name] || fs[name])(...args);
    };
  }
  return { fsImpl, calls, names: () => calls.map(([name]) => name) };
}

test("writeFileAtomic replaces the file with owner-only permissions", (t) => {
  const file = path.join(tmpDir(t), "store.json");
  fs.writeFileSync(file, "old", { mode: 0o644 });
  // A temp file left by a crashed process with this pid keeps its old mode
  // unless it is removed first.
  fs.writeFileSync(`${file}.${process.pid}.tmp`, "stale", { mode: 0o644 });
  writeFileAtomic(file, "new");
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  if (POSIX) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["store.json"]);
});

test("writeFileAtomic flushes the data before the rename and the directory after it", (t) => {
  const file = path.join(tmpDir(t), "store.json");
  const { fsImpl, names } = recording();
  writeFileAtomic(file, "data", { fs: fsImpl });
  const order = names();
  const rename = order.indexOf("renameSync");
  const syncs = order.map((name, i) => (name === "fsyncSync" ? i : -1)).filter((i) => i >= 0);
  assert.ok(order.indexOf("writeFileSync") < syncs[0], order.join(","));
  assert.ok(syncs[0] < rename, "the file's data is on disk before it is renamed into place");
  if (POSIX) assert.ok(syncs.at(-1) > rename, "the rename itself is made durable");
});

test("writeFileAtomic removes its temp file and rethrows when the write fails", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "store.json");
  fs.writeFileSync(file, "old");
  const { fsImpl } = recording({
    renameSync: () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    },
  });
  assert.throws(() => writeFileAtomic(file, "new", { fs: fsImpl }), /EPERM/);
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["store.json"]);
});

test("writeFileAtomic treats the directory flush as best effort", (t) => {
  // Windows can't open a directory for fsync; that must not fail a save
  // that already reached its file.
  const file = path.join(tmpDir(t), "store.json");
  let dirOpens = 0;
  const { fsImpl } = recording({
    openSync: (target, ...rest) => {
      if (target === path.dirname(file)) {
        dirOpens++;
        throw Object.assign(new Error("EISDIR: illegal operation on a directory"), { code: "EISDIR" });
      }
      return fs.openSync(target, ...rest);
    },
  });
  writeFileAtomic(file, "data", { fs: fsImpl });
  assert.equal(fs.readFileSync(file, "utf8"), "data");
  if (POSIX) assert.equal(dirOpens, 1);
});

// Windows refuses to replace a file another process holds open (antivirus,
// the search indexer, a sync client) with EPERM, EBUSY or EACCES, usually for
// a moment: the rename is retried there, with a short bounded backoff.
const failing = (code) => Object.assign(new Error(`${code}: simulated`), { code });

function flakyRename(failures, code) {
  let calls = 0;
  return {
    renameSync: (...args) => {
      calls++;
      if (calls <= failures) throw failing(code);
      return fs.renameSync(...args);
    },
    calls: () => calls,
  };
}

for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test(`writeFileAtomic on Windows retries a rename refused with ${code}`, (t) => {
    const dir = tmpDir(t);
    const file = path.join(dir, "store.json");
    fs.writeFileSync(file, "old");
    const rename = flakyRename(2, code);
    const { fsImpl, names } = recording({ renameSync: rename.renameSync });
    const slept = [];
    writeFileAtomic(file, "new", { fs: fsImpl, platform: "win32", sleep: (ms) => slept.push(ms) });

    assert.equal(fs.readFileSync(file, "utf8"), "new");
    assert.equal(rename.calls(), 3);
    assert.deepEqual(slept, DELAYS_MS.slice(0, 2));
    assert.deepEqual(fs.readdirSync(dir), ["store.json"]);
    const order = names();
    assert.ok(order.indexOf("fsyncSync") < order.indexOf("renameSync"), "the data is flushed before any rename");
  });
}

test("writeFileAtomic on Windows gives up after a bounded number of retries", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "store.json");
  fs.writeFileSync(file, "old");
  const rename = flakyRename(Number.POSITIVE_INFINITY, "EBUSY");
  const { fsImpl } = recording({ renameSync: rename.renameSync });
  const slept = [];

  assert.throws(() => writeFileAtomic(file, "new", { fs: fsImpl, platform: "win32", sleep: (ms) => slept.push(ms) }), {
    code: "EBUSY",
  });
  assert.equal(rename.calls(), DELAYS_MS.length + 1);
  assert.deepEqual(slept, DELAYS_MS);
  assert.ok(slept.reduce((a, b) => a + b, 0) <= 150, "the whole wait stays short: callers are synchronous");
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["store.json"], "the temp file is removed");
});

test("writeFileAtomic retries only Windows sharing refusals, and only on Windows", (t) => {
  const cases = [
    { platform: "win32", code: "ENOSPC" },
    { platform: "linux", code: "EPERM" },
    { platform: "darwin", code: "EBUSY" },
  ];
  for (const { platform, code } of cases) {
    const dir = tmpDir(t);
    const file = path.join(dir, "store.json");
    fs.writeFileSync(file, "old");
    const rename = flakyRename(Number.POSITIVE_INFINITY, code);
    const { fsImpl } = recording({ renameSync: rename.renameSync });
    const slept = [];
    assert.throws(() => writeFileAtomic(file, "new", { fs: fsImpl, platform, sleep: (ms) => slept.push(ms) }), {
      code,
    });
    assert.equal(rename.calls(), 1, `${platform} ${code}`);
    assert.deepEqual(slept, [], `${platform} ${code}`);
    assert.deepEqual(fs.readdirSync(dir), ["store.json"], `${platform} ${code}`);
  }
});

test("writeFileAtomic flushes the directory except on Windows", (t) => {
  for (const platform of ["win32", "linux"]) {
    const file = path.join(tmpDir(t), "store.json");
    const { fsImpl, calls } = recording();
    writeFileAtomic(file, "data", { fs: fsImpl, platform });
    const dirOpened = calls.some(
      ([name, target]) => name === "openSync" && target === path.basename(path.dirname(file))
    );
    assert.equal(dirOpened, platform !== "win32", platform);
  }
});

test("writeFileAtomic with durable: false renames whole but forces nothing to disk and never waits", (t) => {
  for (const platform of ["win32", "linux"]) {
    const dir = tmpDir(t);
    const file = path.join(dir, "status.json");
    const { fsImpl, names } = recording();
    writeFileAtomic(file, "data", { fs: fsImpl, platform, durable: false });
    assert.equal(fs.readFileSync(file, "utf8"), "data");
    assert.ok(!names().includes("fsyncSync"), platform);
    assert.ok(names().includes("renameSync"), `${platform}: still replaced by a rename`);
    // A refused rename on Windows fails at once instead of sleeping.
    const rename = flakyRename(Number.POSITIVE_INFINITY, "EBUSY");
    const slept = [];
    assert.throws(
      () =>
        writeFileAtomic(file, "new", {
          fs: recording({ renameSync: rename.renameSync }).fsImpl,
          platform,
          durable: false,
          sleep: (ms) => slept.push(ms),
        }),
      { code: "EBUSY" }
    );
    assert.equal(rename.calls(), 1, platform);
    assert.deepEqual(slept, [], platform);
    assert.equal(fs.readFileSync(file, "utf8"), "data");
    assert.deepEqual(fs.readdirSync(dir), ["status.json"], `${platform}: the temp file is removed`);
  }
});

// Every small store in userData replaces its file through writeFileAtomic:
// driven for real, each one's file is flushed (fsync of the temp file it
// renames) before it is renamed into place. The spies sit on the shared
// node:fs object, which every store and the helper look functions up on.
function spyOnFs(t) {
  const events = [];
  const fds = new Map();
  const original = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  fs.openSync = (target, ...rest) => {
    const fd = original.openSync(target, ...rest);
    if (typeof target === "string") fds.set(fd, path.resolve(target));
    return fd;
  };
  fs.fsyncSync = (fd) => {
    events.push(["fsync", fds.get(fd)]);
    return original.fsyncSync(fd);
  };
  fs.renameSync = (from, to) => {
    events.push(["rename", path.resolve(from), path.resolve(to)]);
    return original.renameSync(from, to);
  };
  const restore = () => Object.assign(fs, original);
  t.after(restore);
  return { events, restore };
}

// Whether `file` was renamed into place from a temp file flushed beforehand.
function flushedBeforeRename(events, file) {
  const target = path.resolve(file);
  const at = events.findIndex(([kind, , to]) => kind === "rename" && to === target);
  if (at < 0) return false;
  const from = events[at][1];
  return events.slice(0, at).some(([kind, synced]) => kind === "fsync" && synced === from);
}

const flushTicks = () => new Promise((resolve) => setImmediate(resolve));
const quietLogger = { info() {}, warn() {}, error() {} };

const STORES = {
  async "settings.js"(dir) {
    const settingsPath = require.resolve("../main/settings");
    const settings = withStubs(
      {
        [require.resolve("electron")]: { app: { getPath: () => dir } },
        [require.resolve("../main/util/logger")]: quietLogger,
        [require.resolve("../main/engines/registry")]: { DEFAULT_STT_MODEL: "s", DEFAULT_CLEANUP_MODEL: "c" },
      },
      [settingsPath],
      () => require(settingsPath)
    );
    settings.save({ hotkey: "F9" });
    return path.join(dir, "settings.json");
  },
  async "history.js"(dir) {
    const historyPath = require.resolve("../main/history");
    const history = withStubs({ [require.resolve("electron")]: { app: { getPath: () => dir } } }, [historyPath], () =>
      require(historyPath)
    );
    history.add({ text: "words" }, { enabled: true, limit: 100 });
    await flushTicks();
    return path.join(dir, "history.json");
  },
  async "usage.js"(dir) {
    const usagePath = require.resolve("../main/usage");
    // usage.js resolves userData when the deferred write runs.
    const restore = stubModules({
      [require.resolve("electron")]: { app: { getPath: () => dir } },
      [require.resolve("../main/util/logger")]: quietLogger,
    });
    try {
      delete require.cache[usagePath];
      const usage = require(usagePath);
      usage.record({ takeId: "t1", words: 3, speechMs: 1000 }, { enabled: true });
      await flushTicks();
      await flushTicks();
    } finally {
      delete require.cache[usagePath];
      restore();
    }
    return path.join(dir, "usage.json");
  },
  async "util/rtf.js"(dir) {
    const { createPersistedRtfEstimator } = require("../main/util/rtf");
    const file = path.join(dir, "rtf.json");
    createPersistedRtfEstimator(file).record(10, 1);
    return file;
  },
  async "audio-store.js"(dir) {
    const { createAudioStore, KEY_FILE } = require("../main/audio-store");
    const { encodeWav } = require("../main/util/wav");
    const pad = crypto.createHash("sha256").update("keyring").digest();
    const xor = (buf) => Buffer.from(buf.map((b, i) => b ^ pad[i % pad.length]));
    const safeStorage = asyncOnly({
      available: () => true,
      backend: () => "gnome_libsecret",
      encrypt: (text) => xor(Buffer.from(text, "utf8")),
      decrypt: (buf) => xor(buf).toString("utf8"),
      reEncrypt: () => false,
    });
    const audioDir = path.join(dir, "audio");
    const store = createAudioStore({
      dir: () => audioDir,
      safeStorage: () => safeStorage,
      platform: "linux",
      log: quietLogger,
    });
    const result = await store.save("2b0e0a46-2c3f-4b5e-9f00-0123456789ab", encodeWav(new Float32Array(1600)), {
      limits: { maxAgeDays: 30, maxMegabytes: 1024 },
    });
    assert.deepEqual(result, { ok: true });
    return path.join(audioDir, KEY_FILE);
  },
  async "ducking/controller.js"(dir) {
    const { createFileStore } = require("../main/ducking/controller");
    const file = path.join(dir, "ducking.json");
    createFileStore(file).save({ level: 1 });
    return file;
  },
};

for (const [name, write] of Object.entries(STORES)) {
  test(`${name} flushes its file before renaming it into place`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-store-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { events, restore } = spyOnFs(t);
    let file;
    try {
      file = await write(dir);
    } finally {
      restore();
    }
    assert.ok(fs.existsSync(file), `${name} wrote ${file}`);
    assert.ok(flushedBeforeRename(events, file), `${name}: ${JSON.stringify(events)}`);
  });
}

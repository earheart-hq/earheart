// One durable replace-a-file helper for every small store in userData
// (#427 audit 01 L9): settings, history, usage, the RTF estimate, retained
// audio and the ducking marker each had their own, and only settings fsynced.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writeFileAtomic } = require("../main/util/atomic-write");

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

test("every small userData store writes through the shared helper", () => {
  for (const file of [
    "settings.js",
    "history.js",
    "usage.js",
    "util/rtf.js",
    "audio-store.js",
    "ducking/controller.js",
  ]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "main", file), "utf8");
    assert.match(source, /writeFileAtomic/, file);
    assert.doesNotMatch(source, /renameSync\(tmp|renameSync\(tempPath/, `${file} keeps its own temp-file rename`);
  }
});

// Download, verify and install flow of main/updates.js against a real
// file:// feed (EARHEART_UPDATE_FEED).
//
// #186: updates were staged in the shared /tmp/earheart-update, written
// through planted symlinks, and installed without re-checking the sha512, so
// another local user could swap in their own binary. This loads the real
// updates.js, update-feed.js and update-fetch.js with Electron and the
// window/pipeline neighbours stubbed (the require.cache pattern of
// updates-init.test.js). child_process is patched around the require, so the
// installers' detached scripts and setup.exe are recorded, never run.

const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { EventEmitter } = require("node:events");
const { withStubs } = require("./helpers/stub-modules");
const childProcess = require("node:child_process");

const updatesPath = require.resolve("../main/updates");
const settingsPath = require.resolve("../main/settings");
const resolveFrom = (spec) => require.resolve(spec, { paths: [path.dirname(updatesPath)] });
const feed = require("../main/services/update-feed");

const POSIX = { skip: process.platform === "win32" && "POSIX permissions and symlinks" };
const LATEST = "0.36.0";
const ASSET_BYTES = Buffer.from("verified update payload\n");
const sha512 = (buf) => crypto.createHash("sha512").update(buf).digest("base64");

// Pretend to be another OS for the rest of this test: the install kind and the
// feed file both follow process.platform/arch.
function overrideProcess(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const before = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, { value, configurable: true, writable: true });
    // getSystemVersion is Electron's; plain Node has none to put back.
    t.after(() => (before ? Object.defineProperty(process, key, before) : delete process[key]));
  }
}

// Put an environment variable back as it was (or unset) after this test.
function preserveEnv(t, name) {
  const before = process.env[name];
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

function assetNameFor(platform) {
  if (platform === "darwin") return `Earheart-${LATEST}-arm64-mac.zip`;
  if (platform === "win32") return `Earheart-Setup-${LATEST}.exe`;
  return `Earheart-${LATEST}.AppImage`;
}

function writeFeed(dir, { bytes = ASSET_BYTES, sha = sha512(bytes), size = bytes.length } = {}) {
  const name = assetNameFor(process.platform);
  fs.writeFileSync(path.join(dir, name), bytes);
  fs.writeFileSync(
    path.join(dir, feed.feedFileFor(process.platform, process.arch)),
    [
      `version: ${LATEST}`,
      "files:",
      `  - url: ${name}`,
      `    sha512: ${sha}`,
      `    size: ${size}`,
      `path: ${name}`,
      `sha512: ${sha}`,
      "",
    ].join("\n")
  );
  return name;
}

function loadUpdates(
  t,
  {
    stored,
    isPackaged = false,
    dictation = "recording",
    feedOpts,
    execImpl,
    spawnError,
    verifyMacSignature,
    realFeedGate = false,
    guard,
    shell = {},
  } = {}
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-updates-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, "userData");
  const temp = path.join(root, "temp");
  const appPath = path.join(root, "app");
  const feedDir = path.join(root, "feed");
  for (const dir of [userData, temp, appPath, feedDir]) fs.mkdirSync(dir);
  if (stored) fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify(stored));
  const assetName = writeFeed(feedDir, feedOpts);

  const calls = { spawn: [], spawnSync: [], exec: [], quit: 0, verify: [], notify: [] };
  const logs = { warn: [], error: [] };
  const feedUrl = pathToFileURL(feedDir).href;
  const stubs = {
    [resolveFrom("electron")]: {
      app: {
        getPath: (name) => (name === "userData" ? userData : name === "temp" ? temp : root),
        getVersion: () => "0.35.1",
        getAppPath: () => appPath,
        isPackaged,
        quit: () => calls.quit++,
      },
      Notification: class {
        static isSupported() {
          return true;
        }
        constructor(note) {
          this.note = note;
        }
        on() {}
        show() {
          calls.notify.push(this.note);
        }
      },
      shell,
    },
    [resolveFrom("./windows")]: {
      broadcast() {},
      sendToOverlay() {},
      setOverlayPinned() {},
      hideOverlay() {},
      showOverlay() {},
      openSettings() {},
    },
    [resolveFrom("./pipeline")]: { onStateChange() {}, getState: () => dictation },
    // The macOS install runs ditto and xattr through here, off the main
    // thread (#427 audit 01 L13); spawnSync is still recorded to prove it.
    [resolveFrom("./util/exec-file")]: {
      async execFileAsync(cmd, args, options) {
        calls.exec.push([cmd, args, options]);
        return execImpl ? execImpl(cmd, args, options) : "";
      },
    },
    [resolveFrom("./util/mac-signature")]: {
      async verifyMacSignature(bundle) {
        calls.verify.push(bundle);
        if (verifyMacSignature) return verifyMacSignature(bundle);
        return "verified";
      },
    },
    // A packaged build ignores EARHEART_UPDATE_FEED (see update-feed.test.js),
    // so these packaged-install tests hand the file:// feed in through the gate.
    [resolveFrom("./services/update-feed")]: realFeedGate
      ? feed
      : { ...feed, resolveFeedBase: () => ({ base: feedUrl, overridden: true, ignored: null }) },
    // The download guards with test-sized limits (idle interval, free space).
    ...(guard ? { [resolveFrom("./util/download-guard")]: guard } : {}),
    [resolveFrom("./engines/registry")]: {
      DEFAULT_STT_MODEL: "stt-default",
      DEFAULT_CLEANUP_MODEL: "cleanup-default",
    },
    [resolveFrom("./util/logger")]: {
      info() {},
      warn: (...args) => logs.warn.push(args.join(" ")),
      error: (...args) => logs.error.push(args.join(" ")),
    },
  };

  // updates.js destructures spawn/spawnSync at load, so the fakes stick.
  const { spawn, spawnSync } = childProcess;
  // A child that starts (or, with spawnError, fails to: a missing or
  // quarantined installer) on the next tick, as a real one reports it.
  childProcess.spawn = (...args) => {
    calls.spawn.push(args);
    const child = Object.assign(new EventEmitter(), { unref() {} });
    process.nextTick(() => (spawnError ? child.emit("error", spawnError) : child.emit("spawn")));
    return child;
  };
  childProcess.spawnSync = (...args) => {
    calls.spawnSync.push(args);
    return { status: 0 };
  };
  let updates;
  try {
    updates = withStubs(stubs, [updatesPath, settingsPath], () => {
      require(settingsPath);
      return require(updatesPath);
    });
  } finally {
    childProcess.spawn = spawn;
    childProcess.spawnSync = spawnSync;
  }
  preserveEnv(t, "EARHEART_UPDATE_FEED");
  process.env.EARHEART_UPDATE_FEED = feedUrl;
  t.after(() => updates.dispose());
  const stagingDir = path.join(userData, "updates");
  return {
    updates,
    root,
    feedDir,
    temp,
    stagingDir,
    staged: path.join(stagingDir, assetName),
    calls,
    logs,
  };
}

async function download(updates) {
  await updates.check({ manual: true });
  assert.strictEqual(updates.getState().status, "available");
  await updates.startUpdate();
}

async function waitFor(cond, what) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Linux AppImage install: APPIMAGE points at the user's (victim) AppImage.
function asAppImage(t) {
  overrideProcess(t, { platform: "linux" });
  preserveEnv(t, "APPIMAGE");
  return (root) => {
    const target = path.join(root, "Earheart.AppImage");
    fs.writeFileSync(target, "old app\n");
    process.env.APPIMAGE = target;
    return target;
  };
}

// A packaged macOS app running from a throwaway Earheart.app.
function asMacApp(t) {
  const bundle = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "earheart-mac-")), "Earheart.app");
  t.after(() => fs.rmSync(path.dirname(bundle), { recursive: true, force: true }));
  overrideProcess(t, {
    platform: "darwin",
    arch: "arm64",
    execPath: path.join(bundle, "Contents", "MacOS", "Earheart"),
  });
  return bundle;
}

// The tray and Settings fire startUpdate and forget it. Where the update can't
// be installed in place (a packaged .deb here), it opens the releases page; a
// browser that won't open is logged, never an unhandled rejection.
test("opening the releases page that fails is logged, not an unhandled rejection", async (t) => {
  overrideProcess(t, { platform: "linux" });
  preserveEnv(t, "APPIMAGE");
  delete process.env.APPIMAGE;
  const ctx = loadUpdates(t, {
    isPackaged: true,
    shell: {
      openExternal: async () => {
        throw new Error("no browser");
      },
    },
  });
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  ctx.updates.init();
  assert.strictEqual(ctx.updates.getState().method, "open-releases");
  ctx.updates.startUpdate();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepStrictEqual(unhandled, []);
  assert.ok(
    ctx.logs.warn.some((line) => line.includes("no browser")),
    "the failure is logged"
  );
});

// --- AC4: download and verify against a real file:// feed -----------------

// A host that sends more than the feed's size is cut off at that size, before
// it can fill the disk: never staged, even when the hash would match.
test("a download larger than the feed's size fails and leaves nothing staged", async (t) => {
  const ctx = loadUpdates(t, { feedOpts: { size: ASSET_BYTES.length - 1 } });
  ctx.updates.init({});

  await download(ctx.updates);

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.match(s.error, /larger than expected/);
  assert.deepStrictEqual(fs.readdirSync(ctx.stagingDir), []);
});

// #427 audit 05 L2: a half-open connection must not hold the banner at
// "Downloading 43%" (and block check()) for minutes: with no bytes for the idle
// interval the download fails as stalled, an error rather than a cancel.
test("an update download that stops sending bytes fails as stalled", { timeout: 10000 }, async (t) => {
  const realGuard = require("../main/util/download-guard");
  const ctx = loadUpdates(t, {
    realFeedGate: true,
    guard: { ...realGuard, DOWNLOAD_IDLE_MS: 150 },
  });
  const server = http.createServer((req, res) => {
    const file = path.join(ctx.feedDir, decodeURIComponent(req.url.slice(1)));
    if (!fs.existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const body = fs.readFileSync(file);
    res.setHeader("content-length", body.length);
    if (file.endsWith(".yml")) res.end(body);
    else res.write(body.subarray(0, 4)); // then silence, connection open
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  process.env.EARHEART_UPDATE_FEED = `http://127.0.0.1:${server.address().port}/`;
  ctx.updates.init({});

  const started = Date.now();
  await download(ctx.updates);

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error", "a stall is an error, not a silent return to available");
  assert.match(s.error, /stopped receiving data/);
  assert.ok(Date.now() - started < 5000);
  assert.deepStrictEqual(fs.readdirSync(ctx.stagingDir), []);
});

// L3: an update that cannot fit is refused up front in plain words, and a disk
// that fills mid-stream is reported the same way, never as raw ENOSPC text.
test("an update that cannot fit on the disk is refused before downloading", async (t) => {
  const realGuard = require("../main/util/download-guard");
  const asked = [];
  const ctx = loadUpdates(t, {
    guard: {
      ...realGuard,
      ensureFreeSpace: (dir, needed) => {
        asked.push(needed);
        return realGuard.ensureFreeSpace(dir, needed, { statfs: async () => ({ bavail: 0, bsize: 4096 }) });
      },
    },
  });
  ctx.updates.init({});

  await download(ctx.updates);

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.doesNotMatch(s.error, /ENOSPC/);
  assert.match(s.error, /space/i);
  assert.deepStrictEqual(asked, [ASSET_BYTES.length]);
  assert.deepStrictEqual(fs.readdirSync(ctx.stagingDir), []);
});

test("a disk that fills during an update download is reported in plain words", async (t) => {
  const ctx = loadUpdates(t);
  ctx.updates.init({});
  const { Writable } = require("node:stream");
  const { createWriteStream } = fs;
  fs.createWriteStream = (file, ...rest) =>
    String(file).endsWith(".part")
      ? new Writable({
          write(_chunk, _enc, cb) {
            cb(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
          },
        })
      : createWriteStream(file, ...rest);
  t.after(() => {
    fs.createWriteStream = createWriteStream;
  });

  await download(ctx.updates);

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.doesNotMatch(s.error, /ENOSPC|no space left on device/);
  assert.match(s.error, /disk filled up/);
});

test("a wrong sha512 fails with Checksum mismatch and leaves nothing staged", async (t) => {
  const ctx = loadUpdates(t, { feedOpts: { sha: sha512(Buffer.from("something else")) } });
  ctx.updates.init({});

  await download(ctx.updates);

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.match(s.error, /^Checksum mismatch.*try updating again/);
  assert.deepStrictEqual(fs.readdirSync(ctx.stagingDir), []);
});

test("the right sha512 stages the exact bytes and reaches ready", async (t) => {
  const ctx = loadUpdates(t);
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.deepStrictEqual(fs.readFileSync(ctx.staged), ASSET_BYTES);
  if (!POSIX.skip) assert.strictEqual(fs.statSync(ctx.staged).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(ctx.temp, "earheart-update")), "nothing staged in temp");
});

test("cancelling a download returns to available with nothing staged", async (t) => {
  const ctx = loadUpdates(t);
  ctx.updates.init({});
  await ctx.updates.check({ manual: true });

  const pending = ctx.updates.startUpdate();
  ctx.updates.cancel();
  await pending;

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "available");
  assert.strictEqual(s.progress, null);
  assert.deepStrictEqual(fs.readdirSync(ctx.stagingDir), []);

  await ctx.updates.startUpdate();
  assert.strictEqual(ctx.updates.getState().status, "ready");
});

test("a skipped version stays idle on an automatic check and shows on a manual one", async (t) => {
  const ctx = loadUpdates(t, { stored: { updates: { skippedVersion: LATEST } } });
  ctx.updates.init({});

  await ctx.updates.check();
  assert.strictEqual(ctx.updates.getState().status, "idle");
  assert.strictEqual(ctx.updates.getState().latest, null);

  await ctx.updates.check({ manual: true });
  assert.strictEqual(ctx.updates.getState().status, "available");
  assert.strictEqual(ctx.updates.getState().latest, LATEST);
});

// Electron 44+ builds won't open on macOS 12: a Mac below the minimum is told
// once instead of being handed an update it can't launch.
test("on macOS older than MIN_MACOS an update is never offered or downloaded", async (t) => {
  asMacApp(t);
  overrideProcess(t, { getSystemVersion: () => "12.7.4" });
  const ctx = loadUpdates(t, { isPackaged: true, dictation: "idle" });
  ctx.updates.init({});

  await ctx.updates.check();
  let s = ctx.updates.getState();
  assert.strictEqual(s.status, "idle");
  assert.strictEqual(s.latest, null);
  assert.strictEqual(ctx.calls.notify.length, 1);
  assert.match(ctx.calls.notify[0].body, /needs macOS 13 or later/);

  // A later poll stays quiet: the notice is said once.
  await ctx.updates.check();
  assert.strictEqual(ctx.calls.notify.length, 1);

  // Nothing to start: no download, nothing staged.
  await ctx.updates.startUpdate();
  assert.strictEqual(ctx.updates.getState().status, "idle");
  assert.ok(!fs.existsSync(ctx.staged));

  // A check the user asked for answers in Settings, not with a toast.
  await ctx.updates.check({ manual: true });
  s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.strictEqual(s.latest, null);
  assert.match(s.error, new RegExp(`${LATEST.replace(/\./g, "\\.")} needs macOS 13 or later`));
  assert.strictEqual(ctx.calls.notify.length, 1);
  await ctx.updates.startUpdate();
  assert.ok(!fs.existsSync(ctx.staged));
});

test("on macOS at MIN_MACOS the update is offered as usual", async (t) => {
  asMacApp(t);
  overrideProcess(t, { getSystemVersion: () => "13.0.1" });
  const ctx = loadUpdates(t, { isPackaged: true, dictation: "idle" });
  ctx.updates.init({});

  await ctx.updates.check({ manual: true });
  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "available");
  assert.strictEqual(s.latest, LATEST);
});

test("check() while ready is a no-op", async (t) => {
  const ctx = loadUpdates(t);
  ctx.updates.init({});
  await download(ctx.updates);
  const before = ctx.updates.getState();
  assert.strictEqual(before.status, "ready");

  await ctx.updates.check({ manual: true });

  assert.deepStrictEqual(ctx.updates.getState(), before);
});

// --- AC1: a private, per-user staging dir ---------------------------------

test("the staging dir is private even when it already exists world-writable", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  fs.mkdirSync(ctx.stagingDir);
  fs.chmodSync(ctx.stagingDir, 0o777);
  fs.writeFileSync(path.join(ctx.stagingDir, "planted"), "x");
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.strictEqual(fs.statSync(ctx.stagingDir).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(path.join(ctx.stagingDir, "planted")), "loose dir was replaced");
});

test("a symlink planted as the staging dir is replaced, not followed", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  const elsewhere = path.join(ctx.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, ctx.stagingDir);
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  const st = fs.lstatSync(ctx.stagingDir);
  assert.ok(st.isDirectory() && !st.isSymbolicLink());
  assert.strictEqual(st.mode & 0o777, 0o700);
  assert.deepStrictEqual(fs.readdirSync(elsewhere), []);
});

test("a file planted at the staging dir path is replaced", async (t) => {
  const ctx = loadUpdates(t);
  fs.writeFileSync(ctx.stagingDir, "not a dir");
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.ok(fs.lstatSync(ctx.stagingDir).isDirectory());
  assert.deepStrictEqual(fs.readFileSync(ctx.staged), ASSET_BYTES);
});

test("a dangling symlink planted as the staging dir is replaced", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  fs.symlinkSync(path.join(ctx.root, "nowhere"), ctx.stagingDir);
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  const st = fs.lstatSync(ctx.stagingDir);
  assert.ok(st.isDirectory() && !st.isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(ctx.root, "nowhere")), "link target not created");
});

test("a staging dir owned by another user is replaced", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  fs.mkdirSync(ctx.stagingDir, { mode: 0o700 });
  fs.writeFileSync(path.join(ctx.stagingDir, "theirs"), "x");
  ctx.updates.init({});
  await ctx.updates.check({ manual: true });

  const realLstat = fs.lstatSync;
  let faked = 0;
  fs.lstatSync = (p, ...rest) => {
    const st = realLstat(p, ...rest);
    if (p === ctx.stagingDir && !faked++) {
      return { isDirectory: () => true, uid: process.getuid() + 1, mode: st.mode };
    }
    return st;
  };
  try {
    await ctx.updates.startUpdate();
  } finally {
    fs.lstatSync = realLstat;
  }

  assert.strictEqual(faked, 1);
  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.ok(!fs.existsSync(path.join(ctx.stagingDir, "theirs")), "foreign dir was replaced");
});

// --- AC2: planted symlinks are never followed -----------------------------

test("a symlink planted at the .part path is not written through", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  const victim = path.join(ctx.root, "victim-bashrc");
  fs.writeFileSync(victim, "precious\n");
  fs.mkdirSync(ctx.stagingDir, { mode: 0o700 });
  fs.symlinkSync(victim, `${ctx.staged}.part`);
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.strictEqual(fs.readFileSync(victim, "utf8"), "precious\n");
  assert.deepStrictEqual(fs.readFileSync(ctx.staged), ASSET_BYTES);
  assert.ok(!fs.lstatSync(ctx.staged).isSymbolicLink());
});

test("installLinux replaces the AppImage without following planted symlinks", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  const target = appImage(ctx.root);
  const victim = path.join(ctx.root, "victim-bashrc");
  const victim2 = path.join(ctx.root, "victim-profile");
  fs.writeFileSync(victim, "precious\n");
  fs.writeFileSync(victim2, "precious too\n");
  fs.mkdirSync(ctx.stagingDir, { mode: 0o700 });
  fs.symlinkSync(victim, path.join(ctx.stagingDir, "relaunch.sh"));
  fs.symlinkSync(victim2, `${target}.update.part`);
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  assert.strictEqual(ctx.updates.getState().status, "installing");
  assert.strictEqual(fs.readFileSync(victim, "utf8"), "precious\n");
  assert.strictEqual(fs.readFileSync(victim2, "utf8"), "precious too\n");
  assert.deepStrictEqual(fs.readFileSync(target), ASSET_BYTES);
  assert.strictEqual(fs.statSync(target).mode & 0o777, 0o755);
  const script = path.join(ctx.stagingDir, "relaunch.sh");
  assert.ok(!fs.lstatSync(script).isSymbolicLink());
  assert.strictEqual(fs.statSync(script).mode & 0o777, 0o755);
  assert.match(fs.readFileSync(script, "utf8"), /earheart update relaunch/);
  assert.strictEqual(ctx.calls.spawn.length, 1);
  const [cmd, args, opts] = ctx.calls.spawn[0];
  assert.strictEqual(cmd, "/bin/sh");
  assert.deepStrictEqual(args, [script, String(process.pid), target]);
  assert.strictEqual(opts.detached, true);
  assert.strictEqual(ctx.calls.quit, 1);
});

test("a directory in the way of the AppImage copy fails with a readable error", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  const target = appImage(ctx.root);
  fs.mkdirSync(`${target}.update.part`);
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.match(s.error, /^Can't replace .*download the update manually/);
  assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n");
  assert.strictEqual(ctx.calls.quit, 0);
});

test("leftovers in the staging dir don't block a download or install", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  const target = appImage(ctx.root);
  fs.mkdirSync(ctx.stagingDir, { mode: 0o700 });
  const marker = path.join(ctx.stagingDir, "marker");
  fs.writeFileSync(marker, "");
  ctx.updates.init({});
  // Plant after the launch sweep, which would otherwise prune them first.
  await waitFor(() => !fs.existsSync(marker), "launch sweep");
  fs.writeFileSync(`${ctx.staged}.part`, "half a download from a crash");
  fs.mkdirSync(path.join(ctx.stagingDir, "relaunch.sh"));
  await download(ctx.updates);
  assert.strictEqual(ctx.updates.getState().status, "ready");

  await ctx.updates.installNow();

  assert.deepStrictEqual(fs.readFileSync(target), ASSET_BYTES);
  assert.ok(fs.statSync(path.join(ctx.stagingDir, "relaunch.sh")).isFile());
  assert.strictEqual(ctx.calls.quit, 1);
});

// --- the handoff from download to install ---------------------------------

test("a finished download installs straight away when no dictation is running", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true, dictation: "idle" });
  const target = appImage(ctx.root);
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "installing");
  assert.deepStrictEqual(fs.readFileSync(target), ASSET_BYTES);
  assert.strictEqual(ctx.calls.spawn.length, 1);
  assert.strictEqual(ctx.calls.quit, 1);
});

test("a finished download waits at ready while a dictation is running", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true, dictation: "recording" });
  const target = appImage(ctx.root);
  ctx.updates.init({});

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n");
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
});

test("two quick restart clicks install once", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  appImage(ctx.root);
  ctx.updates.init({});
  await download(ctx.updates);

  await Promise.all([ctx.updates.installNow(), ctx.updates.installNow()]);

  assert.strictEqual(ctx.calls.spawn.length, 1);
  assert.strictEqual(ctx.calls.quit, 1);
  assert.strictEqual(ctx.updates.getState().status, "installing");
});

// --- AC3: install re-verifies the staged file -----------------------------

test("installNow refuses a staged file tampered with after download", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  const target = appImage(ctx.root);
  ctx.updates.init({});
  await download(ctx.updates);
  assert.strictEqual(ctx.updates.getState().status, "ready");

  fs.writeFileSync(ctx.staged, "#!/bin/sh\necho ATTACKER PAYLOAD\n");
  await ctx.updates.installNow();

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.match(s.error, /checksum/i);
  assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n");
  assert.ok(!fs.existsSync(ctx.staged), "tampered file discarded");
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
  assert.strictEqual(ctx.logs.error.length, 1);

  // The offer survives: a retry downloads a fresh, verified copy.
  await ctx.updates.startUpdate();
  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.deepStrictEqual(fs.readFileSync(ctx.staged), ASSET_BYTES);
});

test("installNow refuses a staged file swapped for a symlink, even to the right bytes", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  const target = appImage(ctx.root);
  ctx.updates.init({});
  await download(ctx.updates);

  const lookalike = path.join(ctx.root, "lookalike");
  fs.writeFileSync(lookalike, ASSET_BYTES);
  fs.rmSync(ctx.staged);
  fs.symlinkSync(lookalike, ctx.staged);
  await ctx.updates.installNow();

  assert.strictEqual(ctx.updates.getState().status, "error");
  assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n");
  assert.deepStrictEqual(fs.readFileSync(lookalike), ASSET_BYTES);
  assert.strictEqual(ctx.calls.spawn.length, 0);
});

// --- AC5: macOS and Windows install flows are unchanged ----------------------

test("installWindows runs the verified setup silently and quits", async (t) => {
  overrideProcess(t, { platform: "win32" });
  preserveEnv(t, "PORTABLE_EXECUTABLE_FILE");
  delete process.env.PORTABLE_EXECUTABLE_FILE;
  const ctx = loadUpdates(t, { isPackaged: true });
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  assert.strictEqual(ctx.calls.spawn.length, 1);
  const [cmd, args, opts] = ctx.calls.spawn[0];
  assert.strictEqual(cmd, ctx.staged);
  assert.deepStrictEqual(args, ["/S", "--force-run"]);
  assert.deepStrictEqual(opts, { detached: true, stdio: "ignore" });
  assert.strictEqual(ctx.calls.quit, 1);
});

// An installer that can't start (AV quarantined it, the file vanished) used to
// surface as an uncaught 'error' after the app had already quit, un-updated.
test("an installer that fails to start reports an error and doesn't quit", async (t) => {
  overrideProcess(t, { platform: "win32" });
  preserveEnv(t, "PORTABLE_EXECUTABLE_FILE");
  delete process.env.PORTABLE_EXECUTABLE_FILE;
  const failed = Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" });
  const ctx = loadUpdates(t, { isPackaged: true, spawnError: failed });
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  assert.strictEqual(ctx.calls.spawn.length, 1);
  assert.strictEqual(ctx.calls.quit, 0);
  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.match(s.error, /spawn UNKNOWN/);
});

test("a relaunch script that fails to start reports an error and doesn't quit", POSIX, async (t) => {
  overrideProcess(t, { platform: "linux" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-appimage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "Earheart.AppImage");
  fs.writeFileSync(target, "old");
  preserveEnv(t, "APPIMAGE");
  process.env.APPIMAGE = target;
  const ctx = loadUpdates(t, { isPackaged: true, spawnError: new Error("spawn /bin/sh ENOENT") });
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  assert.strictEqual(ctx.calls.quit, 0);
  assert.strictEqual(ctx.updates.getState().status, "error");
  assert.match(ctx.updates.getState().error, /ENOENT/);
});

// Stand-in for ditto: "extract" a bundle reporting `version`, or fail the
// way execFileAsync does (its message is the tool's stderr).
function fakeDitto({ version = LATEST, status = 0 } = {}) {
  return async (cmd, args) => {
    if (cmd !== "/usr/bin/ditto") return "";
    if (status !== 0) throw new Error("boom");
    const contents = path.join(args[2], "Earheart.app", "Contents");
    fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
    fs.writeFileSync(
      path.join(contents, "Info.plist"),
      `<key>CFBundleShortVersionString</key>\n<string>${version}</string>`
    );
    return "";
  };
}

test("installMac swaps in the extracted bundle through the swap script", async (t) => {
  const bundle = asMacApp(t);
  const ctx = loadUpdates(t, { isPackaged: true, execImpl: fakeDitto() });
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  assert.strictEqual(ctx.updates.getState().error, null);
  assert.strictEqual(ctx.calls.exec[0][0], "/usr/bin/ditto");
  assert.deepStrictEqual(ctx.calls.exec[0][1], ["-xk", ctx.staged, path.join(ctx.stagingDir, "staging")]);
  // Minutes, not execFileAsync's 10 s default: a 200 MB bundle on a slow disk.
  assert.ok(ctx.calls.exec[0][2].timeout >= 60 * 1000);
  // Nothing blocks the main process while the archive is extracted.
  assert.deepStrictEqual(ctx.calls.spawnSync, []);
  assert.strictEqual(ctx.calls.spawn.length, 1);
  const [cmd, args] = ctx.calls.spawn[0];
  const script = path.join(ctx.stagingDir, "swap.sh");
  assert.strictEqual(cmd, "/bin/sh");
  assert.deepStrictEqual(args, [
    script,
    String(process.pid),
    bundle,
    path.join(ctx.stagingDir, "staging", "Earheart.app"),
  ]);
  assert.match(fs.readFileSync(script, "utf8"), /earheart update swap/);
  // process.platform is overridden here; POSIX was decided at load.
  if (!POSIX.skip) {
    assert.strictEqual(fs.statSync(path.join(ctx.stagingDir, "staging")).mode & 0o777, 0o700);
  }
  assert.strictEqual(ctx.calls.quit, 1);
});

for (const [name, ditto, error] of [
  ["a failed extraction", { status: 1 }, /^Could not extract the update: boom/],
  ["an archive of the wrong version", { version: "0.99.0" }, /expected 0\.36\.0/],
]) {
  test(`installMac stops without swapping on ${name}`, async (t) => {
    asMacApp(t);
    const ctx = loadUpdates(t, { isPackaged: true, execImpl: fakeDitto(ditto) });
    ctx.updates.init({});
    await download(ctx.updates);

    await ctx.updates.installNow();

    const s = ctx.updates.getState();
    assert.strictEqual(s.status, "error");
    assert.match(s.error, error);
    assert.strictEqual(ctx.calls.spawn.length, 0);
    assert.strictEqual(ctx.calls.quit, 0);
    assert.ok(!fs.existsSync(path.join(ctx.stagingDir, "swap.sh")));
  });
}

// A bundle that doesn't carry Earheart's Developer ID signature is never
// swapped in: the running app stays, the failure lands in state.error.
test("installMac aborts without swapping when the signature check fails", async (t) => {
  const bundle = asMacApp(t);
  const ctx = loadUpdates(t, {
    isPackaged: true,
    execImpl: fakeDitto(),
    verifyMacSignature: async () => {
      throw new Error("The downloaded update isn't signed by Earheart's developer, so it was not installed");
    },
  });
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.match(s.error, /isn't signed by Earheart's developer/);
  assert.deepStrictEqual(ctx.calls.verify, [path.join(ctx.stagingDir, "staging", "Earheart.app")]);
  // Only the extraction ran: no codesign --sign, no xattr, no swap, no quit.
  assert.deepStrictEqual(
    ctx.calls.exec.map(([cmd]) => cmd),
    ["/usr/bin/ditto"]
  );
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
  assert.ok(!fs.existsSync(path.join(ctx.stagingDir, "swap.sh")));
  assert.ok(ctx.logs.error.some((line) => /isn't signed/.test(line)));
  assert.ok(!fs.existsSync(`${bundle}.update-old`));
});

// The overlay shows a refused signature as a translated sentence; codesign's
// output (which names the staging bundle under userData) is only logged.
test("a refused macOS signature shows the coded sentence, and codesign's output only in the log", async (t) => {
  asMacApp(t);
  const { verifyMacSignature } = require("../main/util/mac-signature");
  const catalogs = require("../renderer/locales");
  const ctx = loadUpdates(t, {
    isPackaged: true,
    execImpl: fakeDitto(),
    verifyMacSignature: (bundle) =>
      verifyMacSignature(bundle, {
        run: async () => {
          throw new Error(`${bundle}: code object is not signed at all`);
        },
      }),
  });
  ctx.updates.init({});
  await download(ctx.updates);

  await ctx.updates.installNow();

  const s = ctx.updates.getState();
  assert.strictEqual(s.status, "error");
  assert.strictEqual(s.error, catalogs.en["error.updateSignatureRefused"]);
  assert.ok(!s.error.includes(ctx.stagingDir) && !s.error.includes("code object"), s.error);
  assert.ok(
    ctx.logs.error.some((line) => line.includes("code object is not signed at all") && line.includes("staging")),
    ctx.logs.error.join("\n")
  );
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
});

test("a packaged build ignores EARHEART_UPDATE_FEED and reads the release feed", async (t) => {
  overrideProcess(t, { platform: "linux" });
  const ctx = loadUpdates(t, { isPackaged: true, realFeedGate: true });
  const requested = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return { status: 404, ok: false, text: async () => "" };
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  await ctx.updates.check({ manual: true });

  assert.ok(process.env.EARHEART_UPDATE_FEED.startsWith("file://"));
  assert.ok(requested.length >= 1);
  for (const url of requested) assert.ok(url.startsWith(feed.DEFAULT_FEED_BASE), url);
  assert.ok(ctx.logs.warn.some((line) => /EARHEART_UPDATE_FEED is ignored in packaged builds/.test(line)));
});

// --- AC5: leftover sweep follows the staging dir --------------------------

test("init sweeps the extraction dir but keeps a verified download", async (t) => {
  const ctx = loadUpdates(t);
  fs.mkdirSync(ctx.stagingDir, { mode: 0o700 });
  fs.mkdirSync(path.join(ctx.stagingDir, "staging", "Earheart.app"), { recursive: true });
  fs.writeFileSync(ctx.staged, ASSET_BYTES);

  ctx.updates.init({});

  await waitFor(() => !fs.existsSync(path.join(ctx.stagingDir, "staging")), "staging sweep");
  assert.deepStrictEqual(fs.readFileSync(ctx.staged), ASSET_BYTES);
});

test("init prunes installers for versions no newer than the running one", async (t) => {
  const ctx = loadUpdates(t); // running 0.35.1
  fs.mkdirSync(ctx.stagingDir, { mode: 0o700 });
  const keep = "Earheart-0.36.0.AppImage";
  const gone = [
    "Earheart-0.35.0.AppImage",
    "Earheart-Setup-0.35.1.exe",
    "Earheart-0.35.1-arm64-mac.zip",
    "Earheart-0.37.0.AppImage.part",
    "relaunch.sh",
  ];
  for (const name of [keep, ...gone]) fs.writeFileSync(path.join(ctx.stagingDir, name), "x");

  ctx.updates.init({});

  await waitFor(() => fs.readdirSync(ctx.stagingDir).length === 1, "prune");
  assert.deepStrictEqual(fs.readdirSync(ctx.stagingDir), [keep]);
});

test("init does not sweep through a symlink at the staging dir path", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  const elsewhere = path.join(ctx.root, "elsewhere");
  fs.mkdirSync(path.join(elsewhere, "staging"), { recursive: true });
  fs.symlinkSync(elsewhere, ctx.stagingDir);
  // The legacy dir is swept after the staging dir: its removal marks the end.
  const legacy = path.join(ctx.temp, "earheart-update");
  fs.mkdirSync(legacy);

  ctx.updates.init({});

  await waitFor(() => !fs.existsSync(legacy), "sweep to finish");
  assert.ok(fs.existsSync(path.join(elsewhere, "staging")), "link target untouched");
});

test("init removes our old shared temp staging dir", async (t) => {
  const ctx = loadUpdates(t);
  const legacy = path.join(ctx.temp, "earheart-update");
  fs.mkdirSync(path.join(legacy, "staging"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "Earheart-0.35.0.AppImage"), "old");

  ctx.updates.init({});

  await waitFor(() => !fs.existsSync(legacy), "legacy sweep");
});

test("init removes our stray file at the old temp path without a warning", async (t) => {
  const ctx = loadUpdates(t);
  const legacy = path.join(ctx.temp, "earheart-update");
  fs.writeFileSync(legacy, "x");

  ctx.updates.init({});

  await waitFor(() => !fs.existsSync(legacy), "legacy file removal");
  assert.deepStrictEqual(ctx.logs.warn, []);
});

test("init removes a symlink at the old temp path without following it", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  const victimDir = path.join(ctx.root, "victim-dir");
  fs.mkdirSync(path.join(victimDir, "staging"), { recursive: true });
  fs.writeFileSync(path.join(victimDir, "keep"), "precious");
  const legacy = path.join(ctx.temp, "earheart-update");
  fs.symlinkSync(victimDir, legacy);

  ctx.updates.init({});

  await waitFor(() => !fs.existsSync(legacy), "legacy link removal");
  assert.strictEqual(fs.readFileSync(path.join(victimDir, "keep"), "utf8"), "precious");
  assert.ok(fs.existsSync(path.join(victimDir, "staging")));
});

test("init leaves another user's old temp staging dir alone", POSIX, async (t) => {
  const ctx = loadUpdates(t);
  const legacy = path.join(ctx.temp, "earheart-update");
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, "theirs"), "x");
  const realLstat = fsp.lstat;
  fsp.lstat = async (p, ...rest) => {
    const st = await realLstat(p, ...rest);
    if (p !== legacy) return st;
    return { isSymbolicLink: () => false, isDirectory: () => true, uid: process.getuid() + 1 };
  };
  t.after(() => {
    fsp.lstat = realLstat;
  });

  ctx.updates.init({});

  await waitFor(() => ctx.logs.warn.some((w) => /another user/.test(w)), "foreign-dir warning");
  assert.ok(fs.existsSync(path.join(legacy, "theirs")));
});

test("init clears a leftover .update-old bundle on macOS", async (t) => {
  const bundle = asMacApp(t);
  fs.mkdirSync(`${bundle}.update-old`, { recursive: true });
  const ctx = loadUpdates(t, { isPackaged: true });

  ctx.updates.init({});

  await waitFor(() => !fs.existsSync(`${bundle}.update-old`), ".update-old sweep");
});

// --- confirming before the installer starts --------------------------------
//
// A quit cancelled in before-quit (an uncopied correction draft) came after
// the installer was already spawned and the state was "installing", leaving
// the update stuck or the installer racing the live app. The confirmation now
// runs first, once, and a "no" leaves everything as it was.

test("a declined install confirmation starts nothing and keeps the update ready", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  const target = appImage(ctx.root);
  const seen = [];
  let answer = false;
  ctx.updates.init({
    confirmInstall: () => {
      seen.push({ status: ctx.updates.getState().status, spawned: ctx.calls.spawn.length });
      return answer;
    },
  });
  await download(ctx.updates);

  await ctx.updates.installNow();

  assert.deepStrictEqual(seen, [{ status: "ready", spawned: 0 }], "asked before any state change or spawn");
  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
  assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n");
  assert.deepStrictEqual(fs.readFileSync(ctx.staged), ASSET_BYTES, "the staged update is kept");

  // "Restart to update" still works once the user agrees.
  answer = true;
  await ctx.updates.installNow();
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(ctx.updates.getState().status, "installing");
  assert.deepStrictEqual(fs.readFileSync(target), ASSET_BYTES);
  assert.strictEqual(ctx.calls.spawn.length, 1);
  assert.strictEqual(ctx.calls.quit, 1);
});

test("two quick restart clicks ask for confirmation once", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  appImage(ctx.root);
  let asked = 0;
  ctx.updates.init({ confirmInstall: () => ++asked > 0 });
  await download(ctx.updates);

  await Promise.all([ctx.updates.installNow(), ctx.updates.installNow()]);

  assert.strictEqual(asked, 1);
  assert.strictEqual(ctx.calls.spawn.length, 1);
  assert.strictEqual(ctx.calls.quit, 1);
});

test("a confirmation that throws or answers non-true counts as no", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true });
  appImage(ctx.root);
  const answers = [
    () => {
      throw new Error("dialog failed");
    },
    () => undefined,
    () => "yes",
  ];
  ctx.updates.init({ confirmInstall: () => answers.shift()() });
  await download(ctx.updates);

  for (let i = 0; i < 3; i++) await ctx.updates.installNow();

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
  assert.ok(
    ctx.logs.warn.some((line) => line.includes("dialog failed")),
    ctx.logs.warn.join("\n")
  );
});

// Review C6: confirmInstall runs before the long re-verify (and on macOS the
// extraction and signature check). A correction edited in that time used to
// cancel the quit after the installer or swap script was already running,
// leaving macOS stuck at "installing". It is now asked about right before the
// hand-off (confirmHandoff); kept, nothing starts and the update is ready
// again. Once handed off, installHandedOff() tells before-quit that nothing
// may cancel the quit any more.
for (const kind of ["mac-app", "nsis", "appimage"]) {
  test(`${kind}: a draft kept at the hand-off starts nothing and leaves the update ready; agreed, the hand-off is final`, async (t) => {
    let target = null;
    let ctx;
    if (kind === "mac-app") {
      asMacApp(t);
      ctx = loadUpdates(t, { isPackaged: true, execImpl: fakeDitto() });
    } else if (kind === "nsis") {
      overrideProcess(t, { platform: "win32" });
      preserveEnv(t, "PORTABLE_EXECUTABLE_FILE");
      delete process.env.PORTABLE_EXECUTABLE_FILE;
      ctx = loadUpdates(t, { isPackaged: true });
    } else {
      if (process.platform === "win32") return t.skip("POSIX permissions and symlinks");
      const appImage = asAppImage(t);
      ctx = loadUpdates(t, { isPackaged: true });
      target = appImage(ctx.root);
    }
    const seen = [];
    let answer = false;
    ctx.updates.init({
      confirmInstall: () => true,
      confirmHandoff: () => {
        seen.push({ status: ctx.updates.getState().status, spawned: ctx.calls.spawn.length });
        return answer;
      },
    });
    await download(ctx.updates);

    await ctx.updates.installNow();

    assert.deepStrictEqual(seen, [{ status: "installing", spawned: 0 }], "asked after the verify, before any spawn");
    assert.strictEqual(ctx.updates.getState().status, "ready", "not stuck at installing");
    assert.strictEqual(ctx.calls.spawn.length, 0);
    assert.strictEqual(ctx.calls.quit, 0);
    assert.strictEqual(ctx.updates.installHandedOff(), false);
    if (target) assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n", "the AppImage is not replaced");

    answer = true;
    await ctx.updates.installNow();
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(ctx.calls.spawn.length, 1);
    assert.strictEqual(ctx.calls.quit, 1);
    assert.strictEqual(ctx.updates.installHandedOff(), true);
  });
}

test("an installer that fails to start is not a hand-off", async (t) => {
  overrideProcess(t, { platform: "win32" });
  preserveEnv(t, "PORTABLE_EXECUTABLE_FILE");
  delete process.env.PORTABLE_EXECUTABLE_FILE;
  const ctx = loadUpdates(t, { isPackaged: true, spawnError: new Error("spawn UNKNOWN") });
  ctx.updates.init({});
  await download(ctx.updates);
  await ctx.updates.installNow();
  assert.strictEqual(ctx.updates.getState().status, "error");
  assert.strictEqual(ctx.updates.installHandedOff(), false);
});

test("a download that finishes while idle asks before installing straight away", POSIX, async (t) => {
  const appImage = asAppImage(t);
  const ctx = loadUpdates(t, { isPackaged: true, dictation: "idle" });
  const target = appImage(ctx.root);
  ctx.updates.init({ confirmInstall: () => false });

  await download(ctx.updates);

  assert.strictEqual(ctx.updates.getState().status, "ready");
  assert.strictEqual(fs.readFileSync(target, "utf8"), "old app\n");
  assert.strictEqual(ctx.calls.spawn.length, 0);
  assert.strictEqual(ctx.calls.quit, 0);
});
